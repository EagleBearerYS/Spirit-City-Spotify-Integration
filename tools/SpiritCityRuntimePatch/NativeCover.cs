using System.Security.Cryptography;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

// Spirit City imports the first JPG/PNG beside a playlist's songs. Only a file
// created by this writer, with its original content, may move with the proxies.
sealed record NativeCover(string File, string Sha256, bool FromSpotify, string? InputHash = null)
{
    internal const int Limit = 1_048_576;
    internal const string Name = "cover.png";

    [JsonIgnore] public byte[]? Data { get; init; }
    [JsonIgnore] public bool HasValidMetadata => File == Name && Sha256 is { Length: 64 } &&
        Regex.IsMatch(Sha256, "^[a-f0-9]{64}$");

    public bool Matches(string path) => ReadVerified(path) != null;

    private static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private byte[]? ReadVerified(string path)
    {
        var file = new FileInfo(path);
        if (!HasValidMetadata || !file.Exists || (file.Attributes & FileAttributes.ReparsePoint) != 0
            || file.Length is <= 0 or > Limit) return null;
        var bytes = System.IO.File.ReadAllBytes(path);
        return Digest(bytes) == Sha256 ? bytes : null;
    }

    private static string? Range(NativePlaylist? page) => page?.PartStart is int start
        ? $"{start + 1}–{start + page.Tracks.Count}" : null;

    public static NativeCover? Prepare(ImportPlaylist list, NativePlaylist? previous, string root, NativePlaylist page)
    {
        if (!OperatingSystem.IsWindows()) return null;
        var range = Range(page);
        NativeCover? Reuse(bool requireOriginal = true)
        {
            if (previous?.Cover is not { } prior || (requireOriginal && !prior.FromSpotify)) return null;
            if (previous.PartStart.HasValue && Range(previous) != range) return null;
            var path = Path.Combine(root, previous.Folder, prior.File);
            if (prior.ReadVerified(path) is not { } bytes) return null;
            if (range != null && previous.PartStart == null && OperatingSystem.IsWindows())
            {
                var numbered = PlaylistTile.NumberExisting(bytes, range);
                return numbered is { Length: > 0 and <= Limit }
                    ? new(Name, Digest(numbered), prior.FromSpotify) { Data = numbered } : null;
            }
            return prior with { Data = bytes };
        }

        try
        {
            // Only original artwork changed layout. Keep existing fallback tiles
            // and invalidate art if the displayed name changes the title height.
            var layout = list.CoverData == null || list.Source == "spotify:liked" ? "tile-4|" : $"tile-5|{page.Folder}|";
            if (range != null) layout += range + "|";
            var input = Digest(System.Text.Encoding.UTF8.GetBytes(layout + list.Source + "|" +
                (list.CoverData is { } data ? Digest(data) : "local")));
            if (previous?.Cover?.InputHash == input && Reuse(false) is { } unchanged) return unchanged;
            if (list.KeepCover && Reuse() is { } cached) return cached;
            var (png, original) = PlaylistTile.Draw(list, range, page.Folder);
            if (!original && list.CoverData != null && Reuse() is { } existing) return existing;
            if (png.Length > Limit) return Reuse();
            return new(Name, Digest(png), original, input) { Data = png };
        }
        catch (Exception e) when (e is ArgumentException or IOException or InvalidOperationException
            or System.Runtime.InteropServices.ExternalException or TypeInitializationException)
        {
            // Artwork is optional. A failed render must not block track selection.
            return previous?.PartStart == page.PartStart ? Reuse() : null;
        }
    }
}
