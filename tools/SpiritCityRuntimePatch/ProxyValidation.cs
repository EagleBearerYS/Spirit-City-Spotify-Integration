using System.Buffers;
using System.Buffers.Binary;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Names and lengths identify a row, but a user could have replaced the WAV in place.
// Accept only SilentWav's exact PCM header and silence throughout the entire payload.
static class ProxyValidation
{
    private const int HeaderSize = 44;
    private const uint QueryAllocatedRanges = 0x000940CF;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileRange
    {
        public long Offset;
        public long Length;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileRanges
    {
        public FileRange First;
        public FileRange Second;
    }

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeviceIoControl(SafeFileHandle file, uint operation,
        in FileRange query, int inputBytes, out FileRanges ranges, int outputBytes,
        out int returned, IntPtr overlapped);

    public static bool IsSilentWav(string path, int? expectedBytes = null)
    {
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return false;
            // Refuse to validate a file being written, renamed or deleted.
            using var file = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            var length = RandomAccess.GetLength(file);
            if (length is <= HeaderSize or > int.MaxValue || length % 2 != 0 ||
                expectedBytes.HasValue && length != expectedBytes.Value) return false;

            var end = ScanLength(file, attributes, length);
            var buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
            try
            {
                long offset = 0;
                while (offset < end)
                {
                    var data = buffer.AsSpan(0, (int)Math.Min(buffer.Length, end - offset));
                    var count = RandomAccess.Read(file, data, offset);
                    if (count == 0) return false;
                    data = data[..count];
                    if (offset == 0)
                    {
                        if (!ValidHeader(data, length)) return false;
                        data = data[HeaderSize..];
                    }
                    if (data.ContainsAnyExcept((byte)0)) return false;
                    offset += count;
                }
                return RandomAccess.GetLength(file) == length;
            }
            finally { ArrayPool<byte>.Shared.Return(buffer, clearArray: true); }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }

    // Generated sparse WAVs have one allocated extent containing the header. Reserve
    // room for another range so a full output buffer never qualifies for this shortcut.
    // A second extent, partial result or unsupported query forces a full scan.
    internal static long ScanLength(SafeFileHandle file, FileAttributes attributes, long length)
    {
        var query = new FileRange { Length = length };
        if (OperatingSystem.IsWindows() && (attributes & FileAttributes.SparseFile) != 0 &&
            DeviceIoControl(file, QueryAllocatedRanges, in query, 16, out var ranges, 32, out var returned, IntPtr.Zero) &&
            returned == 16 && ranges.First.Offset == 0 && ranges.First.Length >= HeaderSize)
            return Math.Min(length, ranges.First.Length);
        return length;
    }

    private static bool ValidHeader(ReadOnlySpan<byte> data, long length) =>
        data.Length >= HeaderSize && data[..4].SequenceEqual("RIFF"u8) &&
        BinaryPrimitives.ReadInt32LittleEndian(data[4..]) == length - 8 &&
        data[8..16].SequenceEqual("WAVEfmt "u8) && BinaryPrimitives.ReadInt32LittleEndian(data[16..]) == 16 &&
        BinaryPrimitives.ReadInt16LittleEndian(data[20..]) == 1 && // PCM
        BinaryPrimitives.ReadInt16LittleEndian(data[22..]) == 1 && // mono
        BinaryPrimitives.ReadInt32LittleEndian(data[24..]) == 8000 &&
        BinaryPrimitives.ReadInt32LittleEndian(data[28..]) == 16000 &&
        BinaryPrimitives.ReadInt16LittleEndian(data[32..]) == 2 &&
        BinaryPrimitives.ReadInt16LittleEndian(data[34..]) == 16 &&
        data[36..40].SequenceEqual("data"u8) && BinaryPrimitives.ReadInt32LittleEndian(data[40..]) == length - HeaderSize;
}
