using System.Text;

// The import address is the only game setting Spirit Sync writes. Both processes use exactly
// the same FString decoder. A missing or malformed property is different from a valid empty one.
static class CustomMusicSave
{
    private static readonly Encoding Wide = new UnicodeEncoding(false, false, true);
    private readonly record struct Field(int SizeAt, int LengthAt, int Bytes, bool IsWide)
    {
        internal int DataAt => LengthAt + 4;
    }

    private static Field? Locate(ReadOnlySpan<byte> save)
    {
        ReadOnlySpan<byte> key = "ImportFolderAddress\0"u8;
        var start = save.IndexOf(key);
        if (start < 4 || BitConverter.ToInt32(save[(start - 4)..]) != key.Length) return null;
        var type = start + key.Length;
        ReadOnlySpan<byte> str = "StrProperty\0"u8;
        var sizeAt = type + 4 + str.Length + 4;
        var lengthAt = sizeAt + 5;
        if (lengthAt + 4 > save.Length || BitConverter.ToInt32(save[type..]) != str.Length
            || !save[(type + 4)..].StartsWith(str) || save[sizeAt + 4] != 0) return null;
        var length = BitConverter.ToInt32(save[lengthAt..]);
        if (length is < -8192 or > 8192) return null;
        var bytes = length < 0 ? -length * 2 : length;
        var end = lengthAt + 4 + bytes;
        if (end > save.Length || BitConverter.ToInt32(save[sizeAt..]) != 4 + bytes
            || (bytes > 0 && (save[end - 1] != 0 || (length < 0 && save[end - 2] != 0)))) return null;
        return new Field(sizeAt, lengthAt, bytes, length < 0);
    }

    internal static string? Read(byte[] buffer)
    {
        if (Locate(buffer) is not Field field) return null;
        try
        {
            var value = (field.IsWide ? Wide : Encoding.UTF8)
                .GetString(buffer, field.DataAt, field.Bytes).TrimEnd('\0');
            return value.Contains('\0') ? null : value;
        }
        catch (DecoderFallbackException) { return null; }
    }

    internal static byte[]? ReplaceAddress(byte[] buffer, string path)
    {
        if (Locate(buffer) is not Field field) return null;
        var value = path.Replace('\\', '/').TrimEnd('/') + "/\0";
        var wide = value.Any(c => c > 127);
        var data = (wide ? Wide : Encoding.ASCII).GetBytes(value);
        using var bytes = new MemoryStream();
        using var writer = new BinaryWriter(bytes);
        writer.Write(buffer, 0, field.SizeAt);
        writer.Write(data.Length + 4);
        writer.Write(buffer[field.SizeAt + 4]);
        writer.Write(wide ? -value.Length : value.Length);
        writer.Write(data);
        bytes.Write(buffer.AsSpan(field.DataAt + field.Bytes));
        return bytes.ToArray();
    }

    internal static string? Normalize(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return null;
        try { return Path.TrimEndingDirectorySeparator(Path.GetFullPath(path.Replace('/', Path.DirectorySeparatorChar))); }
        catch (Exception e) when (e is ArgumentException or IOException or NotSupportedException) { return null; }
    }

    internal static bool Same(string? left, string? right) =>
        Normalize(left) is string path && path.Equals(Normalize(right), StringComparison.OrdinalIgnoreCase);

    internal static bool CanSeed(string current, string managedRoot)
    {
        if (string.IsNullOrWhiteSpace(current)) return true;
        if (Normalize(current) is not string path || Normalize(managedRoot) is not string root) return false;
        if (Same(path, root) || path.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            return true;
        // A personal library may itself be named Spirit Sync. Recognize old generated
        // roots by their full relative path and never redirect a disconnected drive.
        var marker = $"{Path.DirectorySeparatorChar}SpiritSync{Path.DirectorySeparatorChar}CustomAudio{Path.DirectorySeparatorChar}Spotify";
        if ((path + Path.DirectorySeparatorChar).Contains(marker + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            return true;
        if (path.StartsWith(@"\\", StringComparison.Ordinal) || !Directory.Exists(Path.GetPathRoot(path))) return false;
        try { _ = File.GetAttributes(path); return false; }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    internal static bool Seed(string savePath, string root)
    {
        if (!Directory.Exists(root) || !File.Exists(savePath)) return false;
        if ((File.GetAttributes(savePath) & FileAttributes.ReparsePoint) != 0 ||
            (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) return false;
        var original = File.ReadAllBytes(savePath);
        var current = Read(original);
        if (current is null || !CanSeed(current, root)) return false;
        if (Same(current, root)) return true;
        var updated = ReplaceAddress(original, root);
        if (updated is null || !Same(Read(updated), root)) return false;
        var backup = savePath + ".spirit-sync.bak";
        if (!File.Exists(backup)) File.Copy(savePath, backup);
        var temp = savePath + $".spirit-sync-{Guid.NewGuid():N}.tmp";
        try
        {
            File.WriteAllBytes(temp, updated);
            if (!File.ReadAllBytes(savePath).AsSpan().SequenceEqual(original)) return false;
            File.Move(temp, savePath, overwrite: true);
            return true;
        }
        finally { File.Delete(temp); }
    }
}
