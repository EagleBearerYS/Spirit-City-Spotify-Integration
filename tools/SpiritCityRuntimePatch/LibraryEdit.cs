using System.Text.Json;

// A small change to a large playlist shouldn't copy, link or inspect the audio
// of every other row. The old and new manifests form a local undo journal.
// The only commit point is the atomic replacement of Spotify/manifest.json.
static partial class LibraryBuilder
{
    private sealed record Payload(string Relative, int Length, NativeCover? Cover = null)
    {
        internal bool Same(Payload other) =>
            Relative == other.Relative && Length == other.Length && Cover?.Sha256 == other.Cover?.Sha256;

        internal bool Matches(string path) =>
            Cover?.Matches(path) ?? ProxyValidation.IsSilentWav(path, Length);
    }

    // A folder present in just one manifest can move as a single unit. An edit
    // inside a shared folder still moves only the individual changed payloads.
    private sealed record PlaylistMove(string Folder, List<Payload> Files);

    private sealed record Change(List<Payload> Removed, List<Payload> Added,
        List<PlaylistMove> RemovedFolders, List<PlaylistMove> AddedFolders)
    {
        internal IEnumerable<Payload> Displaced => Removed.Concat(RemovedFolders.SelectMany(p => p.Files));
        internal IEnumerable<Payload> Staged => Added.Concat(AddedFolders.SelectMany(p => p.Files));

        private static Dictionary<string, Payload> Inventory(NativeLibrary library)
        {
            var files = new Dictionary<string, Payload>(StringComparer.OrdinalIgnoreCase);
            foreach (var list in library.Playlists)
            {
                foreach (var track in list.Tracks)
                {
                    var name = Path.Combine(list.Folder, track.File);
                    files.Add(name, new(name, track.Bytes));
                }
                if (list.Cover is { } cover)
                {
                    var name = Path.Combine(list.Folder, cover.File);
                    files.Add(name, new(name, 0, cover));
                }
            }
            return files;
        }

        internal static Change? Between(NativeLibrary before, NativeLibrary after)
        {
            var prior = Inventory(before);
            if (prior.Count < 100) return null;
            var next = Inventory(after);
            static List<Payload> Except(Dictionary<string, Payload> from, Dictionary<string, Payload> to) =>
                from.Values.Where(f => !to.TryGetValue(f.Relative, out var other) || !f.Same(other)).ToList();
            var removed = Except(prior, next);
            var added = Except(next, prior);
            if (removed.Count + added.Count > Math.Min(512, prior.Count / 2)) return null;

            var oldNames = before.Playlists.Select(p => p.Folder).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var newNames = after.Playlists.Select(p => p.Folder).ToHashSet(StringComparer.OrdinalIgnoreCase);
            // A case-only rename can alias the existing directory on Windows.
            if (newNames.Any(name => oldNames.TryGetValue(name, out var original) && original != name))
                return null;
            static List<PlaylistMove> SeparateFolders(List<Payload> files, HashSet<string> sharedWith)
            {
                var folders = files.GroupBy(f => Path.GetDirectoryName(f.Relative)!)
                    .Where(group => !sharedWith.Contains(group.Key))
                    .Select(group => new PlaylistMove(group.Key, group.ToList())).ToList();
                if (folders.Count != 0)
                    files.RemoveAll(f => !sharedWith.Contains(Path.GetDirectoryName(f.Relative)!));
                return folders;
            }
            var removedFolders = SeparateFolders(removed, newNames);
            var addedFolders = SeparateFolders(added, oldNames);
            return new(removed, added, removedFolders, addedFolders);
        }
    }

    private static string Journal(string root) => Path.Combine(Path.GetDirectoryName(root)!, ".spotify-edit");
    private static string Index(string directory) => Path.Combine(directory, NativeLibrary.Manifest);

    private static bool TryApplyEdit(string root, NativeLibrary current, NativeLibrary next)
    {
        var delta = Change.Between(current, next);
        if (delta == null) return false;
        CheckManagedTree(root, changing: delta.Displaced.Select(f => f.Relative).ToHashSet(StringComparer.OrdinalIgnoreCase));
        var pending = Journal(root);
        var staging = pending + "-" + Guid.NewGuid().ToString("N");
        var before = Path.Combine(staging, "before");
        var after = Path.Combine(staging, "after");
        try
        {
            Directory.CreateDirectory(before);
            Directory.CreateDirectory(after);
            File.Copy(Index(root), Index(before));
            var snapshot = NativeLibrary.Load(before, validateFiles: false);
            if (snapshot == null || JsonSerializer.Serialize(snapshot, NativeLibrary.Json) !=
                JsonSerializer.Serialize(current, NativeLibrary.Json))
                throw new IOException("Custom changed while preparing an update.");
            File.WriteAllBytes(Index(after), JsonSerializer.SerializeToUtf8Bytes(next, NativeLibrary.Json));
            foreach (var file in delta.Staged)
            {
                var dest = Path.Combine(after, file.Relative);
                Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
                if (file.Cover?.Data is { } bytes) File.WriteAllBytes(dest, bytes);
                else SilentWav.Write(dest, (file.Length - 44) / 2);
            }
            CheckManagedTree(after);
            if (!IndexMatches(root, before)) throw new IOException("Custom changed while preparing an update.");
            // No live files have changed until the complete journal is discoverable.
            MoveFolder(staging, pending);
            before = Path.Combine(pending, "before");
            after = Path.Combine(pending, "after");
            try
            {
                foreach (var folder in delta.RemovedFolders) MovePlaylist(folder, root, before);
                foreach (var file in delta.Removed) MovePayload(file, root, before);
                foreach (var file in delta.Added) MovePayload(file, after, root);
                foreach (var folder in delta.AddedFolders) MovePlaylist(folder, after, root);
                if (!IndexMatches(root, before)) throw new IOException("Custom changed during an update.");
                var commit = Path.Combine(pending, "commit.json");
                File.Copy(Index(after), commit);
                File.Move(commit, Index(root), overwrite: true);
            }
            finally { RecoverEdit(root); }
            return true;
        }
        finally
        {
            if (Directory.Exists(staging)) ClearEdit(staging);
        }
    }

    private static void MovePlaylist(PlaylistMove folder, string source, string target,
        bool restoringOriginal = false)
    {
        // The two manifests prove the expected inventory, not ownership of
        // whatever happens to be in the directory when an interrupted edit resumes.
        void Verify(string path)
        {
            RejectLink(path);
            var expected = folder.Files.ToDictionary(f => Path.GetFileName(f.Relative), StringComparer.OrdinalIgnoreCase);
            foreach (var entry in new DirectoryInfo(path).EnumerateFileSystemInfos())
            {
                if (entry is not FileInfo file || (file.Attributes & FileAttributes.ReparsePoint) != 0 ||
                    !expected.Remove(file.Name, out var payload) || !payload.Matches(file.FullName))
                    throw new InvalidDataException("The playlist contains changed or unrecognized files.");
            }
            // Rollback can reconstruct a missing silent WAV from the old manifest
            // after restoring the folder. Never commit an incomplete new playlist.
            if (!restoringOriginal && expected.Count != 0)
                throw new IOException("A playlist file disappeared during an update.");
        }
        RejectLink(source);
        RejectLink(target);
        var from = Path.Combine(source, folder.Folder);
        var to = Path.Combine(target, folder.Folder);
        Verify(from);
        MoveFolder(from, to); // Never merge with or overwrite a newly created user folder.
        Verify(to);
    }

    private static void MovePayload(Payload file, string source, string target)
    {
        var from = Path.Combine(source, file.Relative);
        var to = Path.Combine(target, file.Relative);
        RejectLink(source);
        RejectLink(target);
        RejectLink(Path.GetDirectoryName(from)!);
        RejectLink(from);
        if (!file.Matches(from)) throw new InvalidDataException("A track or its artwork changed during an update.");
        Directory.CreateDirectory(Path.GetDirectoryName(to)!);
        RejectLink(Path.GetDirectoryName(to)!);
        File.Move(from, to); // Never overwrite a file created by another program.
    }

    private static bool IndexMatches(string root, string expected)
    {
        RejectLink(root);
        RejectLink(Index(root));
        return new FileInfo(Index(root)).Length <= 16 * 1024 * 1024 &&
            File.ReadAllBytes(Index(root)).AsSpan().SequenceEqual(File.ReadAllBytes(Index(expected)));
    }

    internal static void RecoverEdit(string root)
    {
        var pending = Journal(root);
        if (!Directory.Exists(pending)) return;
        RejectLink(pending);
        var before = Path.Combine(pending, "before");
        var after = Path.Combine(pending, "after");
        var old = NativeLibrary.Load(before, validateFiles: false);
        var next = NativeLibrary.Load(after, validateFiles: false);
        if (old == null || next == null || Change.Between(old, next) is not { } delta)
            throw new InvalidDataException("An interrupted playlist update could not be verified.");
        if (IndexMatches(root, before))
        {
            CheckManagedTree(before);
            CheckManagedTree(after);
            // A whole playlist is always either in its journal or in the live
            // tree. Replaying a partial rollback never merges two directories.
            foreach (var folder in delta.AddedFolders)
                if (!Directory.Exists(Path.Combine(after, folder.Folder)) &&
                    Directory.Exists(Path.Combine(root, folder.Folder)))
                    MovePlaylist(folder, root, after);
            // Staging can lose a file before it moves. A same-name original
            // still in place is never an addition, even if the stage is gone.
            var removed = delta.Removed.Select(f => f.Relative).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var file in delta.Added)
                if (!File.Exists(Path.Combine(after, file.Relative)) &&
                    File.Exists(Path.Combine(root, file.Relative)) &&
                    (!removed.Contains(file.Relative) || File.Exists(Path.Combine(before, file.Relative))))
                    MovePayload(file, root, after);
            foreach (var file in delta.Removed)
                if (File.Exists(Path.Combine(before, file.Relative)))
                    MovePayload(file, before, root);
            foreach (var folder in delta.RemovedFolders)
                if (Directory.Exists(Path.Combine(before, folder.Folder)))
                    MovePlaylist(folder, before, root, restoringOriginal: true);
        }
        else if (!IndexMatches(root, after))
            throw new InvalidDataException("Custom was edited during recovery. Both versions have been kept.");
        if (NativeLibrary.Load(root) == null)
        {
            // Recreate only missing, inventoried silence. CreateNew leaves
            // existing recordings alone if a path becomes occupied mid-repair.
            var live = NativeLibrary.Load(root, validateFiles: false);
            if (live == null || (!IndexMatches(root, before) && !IndexMatches(root, after)))
                throw new IOException("The updated library could not be validated.");
            CheckManagedTree(root);
            foreach (var list in live.Playlists)
            {
                var folder = Path.Combine(root, list.Folder);
                RejectLink(root);
                Directory.CreateDirectory(folder);
                RejectLink(folder);
                foreach (var track in list.Tracks)
                {
                    var path = Path.Combine(folder, track.File);
                    if (!File.Exists(path)) SilentWav.Write(path, (track.Bytes - 44) / 2);
                }
            }
            if (NativeLibrary.Load(root) == null)
                throw new IOException("The updated library could not be validated.");
        }
        // Move the complete journal out of the recovery path before disposing
        // of it, so a second crash during cleanup cannot corrupt a live library.
        var retired = pending + "-" + Guid.NewGuid().ToString("N");
        MoveFolder(pending, retired);
        ClearEdit(retired);
    }

    private static void ClearEdit(string directory)
    {
        try
        {
            RejectLink(directory);
            var commit = Path.Combine(directory, "commit.json");
            if (File.Exists(commit))
            {
                RejectLink(commit);
                var after = Path.Combine(directory, "after");
                if (NativeLibrary.Load(after, validateFiles: false) == null ||
                    new FileInfo(commit).Length > 16 * 1024 * 1024 ||
                    !File.ReadAllBytes(commit).AsSpan().SequenceEqual(File.ReadAllBytes(Index(after)))) return;
                File.Delete(commit);
            }
            foreach (var name in new[] { "before", "after" })
            {
                var tree = Path.Combine(directory, name);
                if (!Directory.Exists(tree)) continue;
                TryClean(tree, CheckManagedTree(tree));
            }
            Directory.Delete(directory, recursive: false);
        }
        catch (Exception error) when (error is InvalidDataException or UnauthorizedAccessException or IOException)
        { /* Retain changed files outside the active tree. */ }
    }
}
