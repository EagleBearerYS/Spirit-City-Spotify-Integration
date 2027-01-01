static class NativeMusicSave
{
    // Spirit City can leave last launch's save untouched even as the UI switches to a
    // different (paused) playlist. Only this session's complete saves own any playback.
    public static SaveSnapshot? ReadCurrent(string path, DateTime startedUtc, SaveSnapshot? previous)
    {
        var writeTime = File.GetLastWriteTimeUtc(path);
        if (writeTime < startedUtc) return null;
        if (writeTime == previous?.LastWriteTimeUtc) return previous;
        var snapshot = Read(path);
        return snapshot?.LastWriteTimeUtc >= startedUtc ? snapshot : null;
    }

    public static SaveSnapshot? Read(string musicSavePath)
    {
        try
        {
            var written = File.GetLastWriteTimeUtc(musicSavePath);
            using var stream = File.Open(musicSavePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length is <= 0 or > 1024 * 1024) return null;
            var buffer = new byte[stream.Length];
            stream.ReadExactly(buffer);
            if (stream.Length != buffer.Length || written != File.GetLastWriteTimeUtc(musicSavePath)) return null;
            return Parse(buffer, written);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    internal static SaveSnapshot? Parse(ReadOnlySpan<byte> data, DateTime written)
    {
        // A truncated save, missing terminator or malformed tag must not look like a pause.
        if (!data.StartsWith("GVAS"u8) || !data.EndsWith("None\0\0\0\0\0"u8)
            || data.IndexOf("SAVE_Sessions_MusicPlayer_C\0"u8) < 0) return null;
        if (!TryField(data, "currentPlaylistID\0"u8, "IntProperty\0"u8, 4, out var playlist) ||
            !TryField(data, "currentVolume\0"u8, "DoubleProperty\0"u8, 8, out var volume)) return null;

        // BoolProperty is omitted when off. Presence of the property name is the play signal.
        return new SaveSnapshot(
            data.IndexOf("IsPlaying\0"u8) >= 0,
            data.Length,
            written,
            playlist.IsEmpty ? null : BitConverter.ToInt32(playlist),
            volume.IsEmpty ? null : BitConverter.ToDouble(volume),
            data.IndexOf("isShuffle\0"u8) >= 0,
            data.IndexOf("isLoop\0"u8) >= 0
        );
    }

    private static bool TryField(ReadOnlySpan<byte> data, ReadOnlySpan<byte> key, ReadOnlySpan<byte> tag,
        int size, out ReadOnlySpan<byte> value)
    {
        value = default;
        var index = data.IndexOf(key);
        if (index < 0) return true; // defaults may be omitted by Unreal
        if (index < 4 || BitConverter.ToInt32(data[(index - 4)..]) != key.Length) return false;
        var typeStart = index + key.Length + 4;
        var start = typeStart + tag.Length + 9;
        if (start + size > data.Length || BitConverter.ToInt32(data[(typeStart - 4)..]) != tag.Length
            || !data[typeStart..].StartsWith(tag) || BitConverter.ToInt32(data[(start - 5)..]) != size)
            return false;
        value = data.Slice(start, size);
        return true;
    }
}

sealed record SaveSnapshot(
    bool IsPlaying,
    long Length,
    DateTime LastWriteTimeUtc,
    int? CurrentPlaylistId,
    double? Volume,
    bool IsShuffle,
    bool IsLoop
)
{
    public int? VolumePercent
    {
        get
        {
            if (Volume is not (>= 0 and <= 1)) return null;
            var percent = (int)Math.Round(Volume.Value * 100, MidpointRounding.AwayFromZero);
            // The native slider bottoms out around 0.01, even at the leftmost stop.
            // Spotify requires an actual zero to mute the device.
            return percent <= 1 ? 0 : percent;
        }
    }
}
