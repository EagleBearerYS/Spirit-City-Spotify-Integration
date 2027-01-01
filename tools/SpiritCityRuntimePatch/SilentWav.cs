using System.Text;
using System.Runtime.InteropServices;

static class SilentWav
{
    public static void Write(string path, int frameCount)
    {
        const int sampleRate = 8000;
        const short channels = 1;
        const short bitsPerSample = 16;
        var bytesPerSample = bitsPerSample / 8;
        var blockAlign = (short)(channels * bytesPerSample);
        var byteRate = sampleRate * blockAlign;
        var dataBytes = checked(frameCount * blockAlign);

        using var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        var sparse = NativeFs.TryMarkSparse(stream);
        using var writer = new BinaryWriter(stream, Encoding.ASCII);
        writer.Write(Encoding.ASCII.GetBytes("RIFF"));
        writer.Write(36 + dataBytes);
        writer.Write(Encoding.ASCII.GetBytes("WAVE"));
        writer.Write(Encoding.ASCII.GetBytes("fmt "));
        writer.Write(16);
        writer.Write((short)1);
        writer.Write(channels);
        writer.Write(sampleRate);
        writer.Write(byteRate);
        writer.Write(blockAlign);
        writer.Write(bitsPerSample);
        writer.Write(Encoding.ASCII.GetBytes("data"));
        writer.Write(dataBytes);

        if (sparse)
        {
            // On NTFS the unwritten sparse range reads as zeroes, which is exactly PCM silence. The
            // logical WAV keeps the real Spotify duration while consuming only its header on disk.
            writer.Flush();
            stream.SetLength(44L + dataBytes);
            return;
        }

        // Filesystems without sparse-file support retain the portable fully-written fallback.
        if (new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))!).AvailableFreeSpace < dataBytes + 128L * 1024 * 1024)
            throw new IOException("Not enough free disk space for the native library.");
        var buffer = new byte[Math.Min(64 * 1024, dataBytes)];
        var remaining = dataBytes;
        while (remaining > 0)
        {
            var count = Math.Min(buffer.Length, remaining);
            writer.Write(buffer, 0, count);
            remaining -= count;
        }
    }
}

static class NativeFs
{
    private const uint FsctlSetSparse = 0x000900C4;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CreateHardLinkW(
        string lpFileName,
        string lpExistingFileName,
        IntPtr lpSecurityAttributes
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeviceIoControl(
        Microsoft.Win32.SafeHandles.SafeFileHandle hDevice,
        uint dwIoControlCode,
        IntPtr lpInBuffer,
        uint nInBufferSize,
        IntPtr lpOutBuffer,
        uint nOutBufferSize,
        out uint lpBytesReturned,
        IntPtr lpOverlapped
    );

    public static bool TryMarkSparse(FileStream stream)
    {
        try
        {
            return DeviceIoControl(
                stream.SafeFileHandle,
                FsctlSetSparse,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                0,
                out _,
                IntPtr.Zero
            );
        }
        catch
        {
            return false;
        }
    }
}
