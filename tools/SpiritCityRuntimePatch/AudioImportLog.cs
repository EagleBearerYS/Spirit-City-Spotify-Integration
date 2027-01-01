using System.Globalization;
using System.Text;

// Spirit City's importer logs a WAV's exact encoded length, even on manual skips and
// repeated selections of the same song. Pause/resume does not decode a new sound.
// Retain only an incomplete line and the file position, never a copy of the game log.
sealed class AudioImportLog(string path, DateTime sessionStartUtc)
{
    private long offset;
    private DateTime creation, lastWrite;
    private int anchorLength, anchorHash;
    private string rest = "";
    private int? decoding;
    private bool watching;
    private readonly byte[] buffer = new byte[32 * 1024];
    public DateTime? LastDecodeUtc { get; private set; }

    public int? ReadLatest(bool checkOpenLength = true)
    {
        try
        {
            var file = new FileInfo(path);
            if (!file.Exists || file.LastWriteTimeUtc < sessionStartUtc) return null;
            var unchanged = creation == file.CreationTimeUtc && lastWrite == file.LastWriteTimeUtc;
            // A quiet poll can usually avoid an open entirely. Notifications and periodic
            // checks still verify the handle length for buffered writers on Windows.
            if (!checkOpenLength && unchanged && file.Length == offset) return null;
            using var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var allowUndated = watching;
            watching = true;
            var end = stream.Length;
            if (unchanged && end == offset) return null;
            // A replacement can retain its creation time on NTFS, or be larger than the
            // old file before the next tick. Verify continuity across the read boundary.
            if (creation != file.CreationTimeUtc || end < offset || !IsContinuation(stream))
            {
                creation = file.CreationTimeUtc;
                offset = 0;
                anchorLength = 0;
                rest = "";
                decoding = null;
            }
            lastWrite = file.LastWriteTimeUtc;
            if (end == offset) return null;
            // Bound catch-up on a busy game or a mid-session watcher restart.
            if (end - offset > 1024 * 1024)
            {
                offset = end - 1024 * 1024;
                rest = "";
                decoding = null;
            }
            stream.Position = offset;
            int? latest = null;
            while (offset < end)
            {
                var read = stream.Read(buffer, 0, (int)Math.Min(buffer.Length, end - offset));
                if (read == 0) break;
                offset += read;
                anchorLength = Math.Min(512, read);
                anchorHash = Fingerprint(buffer.AsSpan(read - anchorLength, anchorLength));
                latest = Consume(Encoding.ASCII.GetString(buffer, 0, read), allowUndated) ?? latest;
            }
            return latest;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    private bool IsContinuation(FileStream stream)
    {
        if (anchorLength == 0) return true;
        stream.Position = offset - anchorLength;
        stream.ReadExactly(buffer, 0, anchorLength);
        return Fingerprint(buffer.AsSpan(0, anchorLength)) == anchorHash;
    }

    private static int Fingerprint(ReadOnlySpan<byte> bytes)
    {
        var hash = new HashCode();
        hash.AddBytes(bytes);
        return hash.ToHashCode();
    }

    internal int? Consume(string chunk, bool allowUndated = true)
    {
        int? latest = null;
        var text = rest + chunk;
        var start = 0;
        while (text.IndexOf('\n', start) is var end && end >= 0)
        {
            var line = text.AsSpan(start, end - start).TrimEnd();
            start = end + 1;
            if (line.StartsWith("Encoded audio info:"))
            {
                decoding = null;
                const string marker = "audio data size: ";
                var at = line.IndexOf(marker);
                if (at < 0 || line.IndexOf("Invalid") >= 0 ||
                    !line.EndsWith("audio format: ERuntimeAudioFormat::Wav")) continue;
                var size = line[(at + marker.Length)..];
                var comma = size.IndexOf(',');
                if (comma > 0 && int.TryParse(size[..comma], out var bytes) && bytes > 44)
                    decoding = bytes;
            }
            else if (line.EndsWith("LogRuntimeAudioImporter: The audio data was successfully imported"))
            {
                // Some builds append to a previous launch's log. Ignore those old WAVs
                // even when the file itself has just been touched by the running game.
                var stampEnd = line.IndexOf(']');
                var time = default(DateTime);
                var dated = stampEnd > 1 && line[0] == '[' && DateTime.TryParseExact(
                    line[1..stampEnd], "yyyy.MM.dd-HH.mm.ss:fff", CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out time);
                if (decoding.HasValue && (dated ? time >= sessionStartUtc && time <= DateTime.UtcNow : allowUndated))
                {
                    latest = decoding;
                    // Only a real importer timestamp may supersede an explicit External command.
                    LastDecodeUtc = dated ? time : null;
                }
                decoding = null;
            }
        }
        rest = text.Length - start <= 4096 ? text[start..] : "";
        return latest;
    }
}
