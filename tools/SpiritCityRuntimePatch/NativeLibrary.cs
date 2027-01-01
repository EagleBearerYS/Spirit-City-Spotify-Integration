using System.Text.Json;
using System.Text.RegularExpressions;

sealed record ImportTrack(string Title, string Artist, string Uri, long DurationMs, int? ContextPosition = null);

sealed record ImportPlaylist(string Source, string Name, List<ImportTrack> Tracks,
    byte[]? CoverData = null, bool KeepCover = false, string? SyncKey = null);

sealed record NativeTrack(string File, string Uri, string Title, string Artist, long DurationMs, int Bytes, int? ContextPosition = null);

sealed record NativePlaylist(string Source, string Name, string Folder, List<NativeTrack> Tracks,
    NativeCover? Cover = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    string? SyncKey = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    int? PartStart = null)
{
    public bool HasContext => Source.StartsWith("spotify:playlist:", StringComparison.Ordinal)
        || Source.StartsWith("spotify:album:", StringComparison.Ordinal);
}

sealed record NativeRow(NativePlaylist Playlist, int Index, IReadOnlyList<NativeTrack>? Collection = null)
{
    public NativeTrack Track => Playlist.Tracks[Index];
    public int CollectionIndex => (Playlist.PartStart ?? 0) + Index;
    public string RelativePath => Path.Combine(Playlist.Folder, Track.File);

    public object? PlayBody(bool shuffle)
    {
        // A tile is a window on a collection. Keep duplicates, offsets and queue
        // continuation correct even when the next row lives in another tile.
        var tracks = Collection ?? Playlist.Tracks;
        if (Playlist.HasContext)
        {
            // Offset by position only when the same URI appears twice in a context. Position
            // counts unavailable items too, which the importer keeps out of the visible rows.
            if (Track.ContextPosition is int position && tracks.Count(t => t.Uri == Track.Uri) > 1)
                return new { contextUri = Playlist.Source, offsetPosition = position, positionMs = 0, shuffle };
            return new { contextUri = Playlist.Source, offsetUri = Track.Uri, positionMs = 0, shuffle };
        }

        // A queue isn't a Spotify context. Keep the ordered tail, even under shuffle. At the
        // end of a nontrivial list include the beginning so the last row still has a successor.
        if (tracks.Count < 2) return null;
        var tail = tracks.Skip(CollectionIndex).Take(100).Select(t => t.Uri).ToList();
        if (tail.Count == 1) tail.AddRange(tracks.Take(Math.Min(CollectionIndex, 99)).Select(t => t.Uri));
        return new { uris = tail, positionMs = 0, shuffle };
    }
}

sealed record NativeLibrary(int Version, List<NativePlaylist> Playlists)
{
    public const string Manifest = "manifest.json";
    public const int MaxRows = 5000;
    public const int MaxSources = 32;
    // The game's Custom widget silently drops songs after row 1,000 and
    // rebuilds large lists on selection. Keep tile sizes small and predictable.
    public const int PageSize = 100;
    private const int MaxFolders = MaxSources + (MaxRows - MaxSources) / PageSize;
    // At 8 kHz mono PCM16, one hour is 57,600,044 bytes including the header.
    // A full refresh reserves up to two libraries' worth of two-byte sample IDs.
    private const int MaxTrackBytes = 57_600_044 + 4 * MaxRows;
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public IEnumerable<NativeRow> Rows()
    {
        foreach (var group in Playlists.GroupBy(p => p.Source))
        {
            var tracks = group.First().PartStart.HasValue ? group.SelectMany(p => p.Tracks).ToArray() : null;
            foreach (var page in group)
                for (var i = 0; i < page.Tracks.Count; i++)
                    yield return new NativeRow(page, i, tracks);
        }
    }

    // Accept older single-folder manifests so an offline upgrade can split them.
    // Repeated sources are only valid as a contiguous, explicitly numbered set.
    private bool ValidPages()
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        NativePlaylist? previous = null;
        foreach (var page in Playlists)
        {
            if (page is null || page.Tracks is not { Count: > 0 } || !IsSource(page.Source)) return false;
            if (page.PartStart.HasValue && page.Tracks.Count > PageSize) return false;
            if (page.Source == previous?.Source)
            {
                if (!previous.PartStart.HasValue || previous.Tracks.Count != PageSize ||
                    page.PartStart != previous.PartStart + PageSize ||
                    page.Name != previous.Name || page.SyncKey != previous.SyncKey) return false;
            }
            else if (previous?.PartStart == 0 || page.PartStart is not (null or 0) ||
                !seen.Add(page.Source) || seen.Count > MaxSources) return false;
            previous = page;
        }
        return previous?.PartStart != 0;
    }
    public static bool IsTrack(string? uri) => uri is not null && Regex.IsMatch(uri, @"^spotify:track:[a-zA-Z0-9]+$");
    public static bool IsSource(string? source) => source is not null &&
        Regex.IsMatch(source, @"^spotify:(liked|queue|(album|playlist):[a-zA-Z0-9]+)$");

    internal static bool SafeName(string? value) => !string.IsNullOrWhiteSpace(value) && value == value.TrimEnd(' ', '.')
        && value.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 && value == Path.GetFileName(value);

    public static NativeLibrary? Load(string root, bool validateFiles = true)
    {
        try
        {
            var path = Path.Combine(root, Manifest);
            if (!File.Exists(path) || Linked(root) || Linked(path) || new FileInfo(path).Length > 16 * 1024 * 1024)
                return null;
            var library = JsonSerializer.Deserialize<NativeLibrary>(File.ReadAllBytes(path), Json);
            if (library is not { Version: 2, Playlists.Count: > 0 and <= MaxFolders } || !library.ValidPages()) return null;
            var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var lengths = new HashSet<int>();
            var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { Manifest };
            foreach (var list in library.Playlists)
            {
                if (!SafeName(list.Folder) || string.IsNullOrWhiteSpace(list.Name) || !folders.Add(list.Folder)) return null;
                if (list.Cover is { } cover && !cover.HasValidMetadata) return null;
                var directory = new DirectoryInfo(Path.Combine(root, list.Folder));
                Dictionary<string, FileInfo>? onDisk = null;
                if (validateFiles)
                {
                    if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0) return null;
                    // NTFS supplies length and attributes with a directory listing. One
                    // enumeration avoids up to 5,000 synchronous file-stat round trips.
                    onDisk = new(StringComparer.OrdinalIgnoreCase);
                    foreach (var file in directory.EnumerateFiles("*.wav"))
                        if (!onDisk.TryAdd(file.Name, file)) return null;
                }
                foreach (var track in list.Tracks)
                {
                    if (track is null || !SafeName(track.File) || !track.File.EndsWith(".wav", StringComparison.OrdinalIgnoreCase)
                        || !IsTrack(track.Uri) || track.Bytes is <= 44 or > MaxTrackBytes
                        || track.Bytes % 2 != 0 || track.ContextPosition < 0
                        || !lengths.Add(track.Bytes) || lengths.Count > MaxRows)
                        return null;
                    if (!files.Add(Path.Combine(list.Folder, track.File))) return null;
                    if (onDisk != null && (!onDisk.TryGetValue(track.File, out var wav) ||
                        wav.Length != track.Bytes || (wav.Attributes & FileAttributes.ReparsePoint) != 0)) return null;
                }
            }
            return library;
        }
        catch (Exception ex) when (ex is IOException or JsonException or ArgumentException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static bool Linked(string path) => (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
}
