using System.Text.Json;
using System.Text.RegularExpressions;

// The bridge supplies only Spotify metadata over stdin. It cannot choose an output path.
// The writer runs briefly and never opens the game process.
static partial class LibraryBuilder
{
    private const string GenericName = "Spotify";
    private const int GenericSlots = 12;

    public static async Task<int> RunAsync(bool clear = false, bool checkOnly = false)
    {
        try
        {
            var lists = await JsonSerializer.DeserializeAsync<List<ImportPlaylist>>(
                Console.OpenStandardInput(), NativeLibrary.Json) ?? throw new InvalidDataException("Missing library.");
            var root = Path.Combine(AppContext.BaseDirectory, "CustomAudio");
            // A status check never opens the game, creates a directory or changes the library.
            var result = WriterReply(checkOnly ? new(false, 0, 0, Folders: 0) : Publish(root, lists, clear), root, clear);
            Console.WriteLine(JsonSerializer.Serialize(result, NativeLibrary.Json));
            return 0;
        }
        catch (PathTooLongException)
        {
            // Let the player explain the fix without returning the user's path.
            Console.Error.WriteLine("The game folder path is too long for Custom audio.");
            return 206; // Windows ERROR_FILENAME_EXCED_RANGE
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Could not prepare the native library. {ex.Message}");
            return 1;
        }
    }

    internal sealed record Result(bool Changed, int Playlists, int Tracks, bool Generic = false, int Folders = 1)
    {
        [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
        public bool? CustomFolderLinked { get; init; }
    }

    internal static Result WriterReply(Result result, string audioRoot, bool clear)
    {
        if (clear || Environment.GetEnvironmentVariable(CustomMusicSave.StatusPathVariable) is not { Length: > 0 } path)
            return result;
        return result with { CustomFolderLinked = CustomMusicSave.IsLinked(path, Path.Combine(audioRoot, "Spotify")) };
    }

    internal static Result Publish(string audioRoot, List<ImportPlaylist> lists, bool clear = false)
    {
        var root = Path.Combine(audioRoot, "Spotify");
        var previous = Path.Combine(audioRoot, ".spotify-previous");
        if (clear)
        {
            if (lists.Count != 0) throw new InvalidDataException("A sign-out cannot import playlists.");
            if (!Directory.Exists(audioRoot)) return new(false, 0, 0, Folders: 0);
        }
        Directory.CreateDirectory(audioRoot);
        RejectLink(audioRoot);
        var lockPath = Path.Combine(audioRoot, ".sync.lock");
        if (File.Exists(lockPath)) RejectLink(lockPath);
        using var writerLock = File.Open(lockPath, FileMode.OpenOrCreate,
            FileAccess.ReadWrite, FileShare.None);
        Result Finished(Result result)
        {
            // A prior crash may have left an uncommitted staging directory.
            // Its name alone doesn't prove ownership. Report it, never delete it.
            if (clear && Directory.EnumerateDirectories(audioRoot).Any(path =>
                Regex.IsMatch(Path.GetFileName(path), @"^\.(sync|spotify-edit)-[0-9a-f]{32}$")))
                throw new IOException("An interrupted update left files behind.");
            return result;
        }
        if (Directory.Exists(root)) RejectLink(root);
        RecoverEdit(root);
        if (Directory.Exists(previous))
        {
            // A stopped writer can leave either half of the swap on disk. Only discard
            // the earlier tree once both its ownership and the newer tree are verified.
            if (Directory.Exists(root) && !Directory.EnumerateFileSystemEntries(root).Any())
                Directory.Delete(root);
            if (!Directory.Exists(root))
            {
                CheckManagedTree(previous);
                MoveFolder(previous, root);
            }
            else if (NativeLibrary.Load(root) != null || IsGeneric(root))
            {
                var leftovers = CheckManagedTree(previous, cleaningPrevious: true);
                TryClean(previous, leftovers);
                if (Directory.Exists(previous)) throw new IOException("The previous folder is still in use.");
            }
            else throw new IOException("A prior update needs recovery. The previous folder is still present.");
        }
        var current = NativeLibrary.Load(root);
        // Only explicit sign-out replaces an existing mirror with anonymous slots.
        // An empty ordinary sync means offline recovery and keeps the real library.
        if (clear)
        {
            if (File.Exists(root)) throw new InvalidDataException("Unexpected file in the audio folder.");
            if (!Directory.Exists(root) || !Directory.EnumerateFileSystemEntries(root).Any())
                return Finished(new(false, 0, 0, Folders: 0));
            if (current == null && IsGeneric(root))
            {
                var generic = CheckManagedTree(root, complete: true);
                if (generic.Folders.Count != 1 || generic.Manifests.Count != 0)
                    throw new InvalidDataException("Mixed library formats. Leaving the folder intact.");
                return Finished(new(false, 1, GenericSlots, true));
            }
        }
        else if (lists.Count == 0)
        {
            if (current is not null)
            {
                var sources = current.Playlists.GroupBy(p => p.Source).ToList();
                if (current.Playlists.All(p => p.Tracks.Count <= NativeLibrary.PageSize) &&
                    current.Rows().All(r => NativeOrder.Read(r.Track.File) >= 0 &&
                    !Path.GetFileNameWithoutExtension(r.Track.File).Contains('.')))
                    return new(false, sources.Count, current.Rows().Count(), Folders: current.Playlists.Count);
                lists = sources.Select(group => new ImportPlaylist(group.Key, group.First().Name,
                    group.SelectMany(p => p.Tracks).Select(t =>
                        new ImportTrack(t.Title, t.Artist, t.Uri, t.DurationMs, t.ContextPosition)).ToList(),
                    KeepCover: true, SyncKey: group.First().SyncKey)).ToList();
            }
            else lists = ReadLegacy(root);
            if (lists.Count == 0 && IsGeneric(root)) return new(false, 1, GenericSlots, true);
            if (lists.Count == 0 && Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any())
                throw new InvalidDataException("The existing Spotify folder could not be verified. Leaving it intact.");
        }

        var library = Plan(root, lists, current ?? NativeLibrary.Load(root, validateFiles: false));
        var isGeneric = lists.Count == 0;
        var inputs = lists.ToDictionary(list => list.Source);
        for (var i = 0; i < library.Playlists.Count; i++)
        {
            var page = library.Playlists[i];
            var prior = current?.Playlists.Find(p => p.Source == page.Source && p.PartStart == page.PartStart)
                ?? current?.Playlists.Find(p => p.Source == page.Source && p.PartStart == null);
            library.Playlists[i] = page with { Cover = NativeCover.Prepare(inputs[page.Source], prior, root, page) };
        }
        if (!clear && current is not null && current.Playlists.All(p => p.Cover == null ||
                p.Cover.Matches(Path.Combine(root, p.Folder, p.Cover.File))))
        {
            if (JsonSerializer.Serialize(current, NativeLibrary.Json)
                == JsonSerializer.Serialize(library, NativeLibrary.Json))
                return new(false, lists.Count, current.Rows().Count(), Folders: current.Playlists.Count);
            if (TryApplyEdit(root, current, library))
                return new(true, lists.Count, library.Rows().Count(), Folders: library.Playlists.Count);
        }

        // Keep the swap on the same volume. Only generated WAVs and manifests are disposable.
        if (Directory.Exists(root)) CheckManagedTree(root, complete: clear);
        var staging = Path.Combine(audioRoot, ".sync-" + Guid.NewGuid().ToString("N"));
        var count = isGeneric ? GenericSlots : library.Rows().Count();
        try
        {
            Directory.CreateDirectory(staging);
            if (isGeneric) WriteGeneric(staging);
            else WriteLibrary(staging, library, root, current);
            if (!isGeneric && NativeLibrary.Load(staging) is null)
                throw new InvalidDataException("Staged WAV files failed validation.");

            if (Directory.Exists(root)) MoveFolder(root, previous);
            CleanPlan? cleanup = null;
            try
            {
                // Verify again after moving the old folder. This catches files added
                // by another app while the staging directory was being populated.
                if (Directory.Exists(previous)) cleanup = CheckManagedTree(previous, complete: clear);
                MoveFolder(staging, root);
            }
            catch
            {
                if (!Directory.Exists(root) && Directory.Exists(previous)) MoveFolder(previous, root);
                throw;
            }
            if (cleanup != null) TryClean(previous, cleanup);
            if (clear && Directory.Exists(previous)) throw new IOException("The previous folder is still in use.");
            return Finished(new(true, isGeneric ? 1 : lists.Count, count, isGeneric, isGeneric ? 1 : library.Playlists.Count));
        }
        finally
        {
            if (Directory.Exists(staging))
            {
                try { TryClean(staging, CheckManagedTree(staging)); }
                catch (Exception e) when (e is InvalidDataException or IOException or UnauthorizedAccessException)
                { /* Retain anything we couldn't prove the writer created. */ }
            }
        }
    }

    internal static NativeLibrary Plan(string root, List<ImportPlaylist> lists, NativeLibrary? previous)
    {
        if (lists.Count > NativeLibrary.MaxSources || lists.Sum(p => p.Tracks.Count) > NativeLibrary.MaxRows
            || lists.Select(p => p.Source).Distinct().Count() != lists.Count)
            throw new InvalidDataException("Too many tracks or playlists for this library.");
        var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { NativeLibrary.Manifest };
        var output = new List<NativePlaylist>();
        using var labels = new NativeLabels();
        // Reuse existing identities. Do not assign removed rows' sizes to new songs on a live refresh.
        var oldRows = previous?.Rows().ToArray() ?? [];
        var lengths = oldRows.Select(r => r.Track.Bytes).ToHashSet();
        var oldKeys = oldRows.ToDictionary(r => r.Track.Bytes, r => NativeOrder.Read(r.Track.File));
        // A new first Liked Song shifts every index. Keep each existing file's
        // identity tied to its track, including separate occurrences of duplicates.
        var known = oldRows.GroupBy(r => (r.Playlist.Source, r.Track.Uri, r.Track.DurationMs))
            .ToDictionary(g => g.Key, g => new Queue<int>(g.Select(row => row.Track.Bytes)));
        var nextFree = new Dictionary<int, int>();
        foreach (var list in lists)
        {
            if (!NativeLibrary.IsSource(list.Source) || list.Tracks.Count == 0 || string.IsNullOrWhiteSpace(list.Name))
                throw new InvalidDataException("Invalid playlist.");
            if (list.Tracks.Count < 2 && list.Source is "spotify:liked" or "spotify:queue")
                throw new InvalidDataException("A queue needs at least two songs.");
            var names = AllocateFolders(list, labels, root, folders);
            // Use a common budget so a song keeps its filename when it moves to another page.
            var labelBudget = Math.Min(110, 240 - names.Max(name => Path.Combine(root, name).Length) - NativeOrder.Width - 5);
            if (labelBudget < 12) throw new PathTooLongException();
            var tracks = new List<NativeTrack>(list.Tracks.Count);
            foreach (var track in list.Tracks)
            {
                if (!NativeLibrary.IsTrack(track.Uri) || string.IsNullOrWhiteSpace(track.Title))
                    throw new InvalidDataException("Invalid Spotify track.");
                var label = string.IsNullOrWhiteSpace(track.Artist) || track.Artist == "Unknown artist"
                    ? track.Title : $"{track.Title} - {track.Artist}";
                // Custom sorts by filename and splits the bottom title at the FIRST period.
                // Keep just one ASCII period, before the extension, even for names like "Mr. Blue".
                var name = Clean(labels.Display(label).Replace('.', '·'), labelBudget, "Spotify") + ".wav";
                if (!known.TryGetValue((list.Source, track.Uri, track.DurationMs), out var matches)
                    || !matches.TryDequeue(out var length))
                {
                    // RuntimeAudioImporter reports the encoded WAV byte count on every load.
                    // A sample frame is 125 microseconds. Resolve identical durations a frame at a time.
                    var frames = checked((int)Math.Clamp(track.DurationMs, 1000L, 3600000L) * 8);
                    var nominal = 44 + 2 * frames;
                    length = nextFree.GetValueOrDefault(nominal, nominal);
                    while (!lengths.Add(length)) length += 2;
                    nextFree[nominal] = length + 2;
                }
                tracks.Add(new(name, track.Uri, track.Title, track.Artist, track.DurationMs, length, track.ContextPosition));
            }
            NativeOrder.Apply(tracks, oldKeys);
            if (names.Length == 1)
                output.Add(new(list.Source, list.Name, names[0], tracks, SyncKey: list.SyncKey));
            else
                for (int page = 0, start = 0; page < names.Length; page++, start += NativeLibrary.PageSize)
                    output.Add(new(list.Source, list.Name, names[page],
                        tracks.GetRange(start, Math.Min(NativeLibrary.PageSize, tracks.Count - start)),
                        SyncKey: list.SyncKey, PartStart: start));
        }
        return new(2, output);
    }

    private static string[] AllocateFolders(ImportPlaylist list, NativeLabels labels, string root, HashSet<string> used)
    {
        var count = (list.Tracks.Count + NativeLibrary.PageSize - 1) / NativeLibrary.PageSize;
        var name = Clean(labels.Display(list.Name), Math.Clamp(200 - root.Length, 8, count > 1 ? 24 : 60), "Spotify");
        if (name.Equals("Liked Songs", StringComparison.OrdinalIgnoreCase))
            name = count > 1 ? "Liked" : "Spotify - Liked Songs";
        for (var n = 1; ; n++)
        {
            // Reserve the whole series at once. A playlist named "Focus 02"
            // must not cause just the second tile of "Focus" to move elsewhere.
            var prefix = n == 1 ? name : $"{name} ({n})";
            string[] names = count == 1 ? [prefix] :
                Enumerable.Range(1, count).Select(i => $"{prefix} {i:D2}").ToArray();
            if (names.Any(used.Contains)) continue;
            used.UnionWith(names);
            return names;
        }
    }

    private static string Clean(string input, int maxLength, string fallback)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var clean = Regex.Replace(input, @"[\p{Cf}]", "");
        var result = Regex.Replace(new string(clean.Select(c => invalid.Contains(c) ? ' ' : c).ToArray()), @"\s+", " ").Trim();
        if (result.Length > maxLength)
            result = result[..(char.IsHighSurrogate(result[maxLength - 1]) ? maxLength - 1 : maxLength)];
        result = result.TrimEnd(' ', '.');
        if (result.Length == 0) return fallback;
        if (Regex.IsMatch(result, @"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)", RegexOptions.IgnoreCase))
            result = "_" + result;
        return result;
    }

    private static void WriteLibrary(string staging, NativeLibrary library, string root, NativeLibrary? current)
    {
        // An unchanged sparse WAV is immutable. Link it into the next tree instead of
        // rewriting an entire music collection for a single playlist change.
        // Write the staged inventory first so a partial build can be cleaned safely.
        File.WriteAllBytes(Path.Combine(staging, NativeLibrary.Manifest),
            JsonSerializer.SerializeToUtf8Bytes(library, NativeLibrary.Json));
        var existing = current?.Rows().ToDictionary(row => row.Track.Bytes, row => Path.Combine(root, row.RelativePath));
        foreach (var playlist in library.Playlists)
        {
            var folder = Directory.CreateDirectory(Path.Combine(staging, playlist.Folder)).FullName;
            if (playlist.Cover is { Data: not null } cover)
                File.WriteAllBytes(Path.Combine(folder, cover.File), cover.Data);
            foreach (var track in playlist.Tracks)
            {
                var file = Path.Combine(folder, track.File);
                if (existing?.TryGetValue(track.Bytes, out var original) == true &&
                    NativeFs.CreateHardLinkW(file, original, IntPtr.Zero)) continue;
                SilentWav.Write(file, (track.Bytes - 44) / 2);
            }
        }
    }

    private static void WriteGeneric(string staging)
    {
        var folder = Directory.CreateDirectory(Path.Combine(staging, GenericName)).FullName;
        var first = Path.Combine(folder, "Spotify 01.wav");
        SilentWav.Write(first, 8000 * 3600);
        for (var i = 2; i <= GenericSlots; i++)
        {
            var file = Path.Combine(folder, $"Spotify {i:D2}.wav");
            if (!NativeFs.CreateHardLinkW(file, first, IntPtr.Zero)) File.Copy(first, file);
        }
    }

    private static bool IsGeneric(string root) =>
        Enumerable.Range(1, GenericSlots).All(i => File.Exists(Path.Combine(root, GenericName, $"Spotify {i:D2}.wav")));

    private sealed record LegacyPlaylist(int Version, string Name, string Source, List<LegacyTrack> Tracks);
    private sealed record LegacyTrack(string File, string Title, string Artist, string Uri, int DurationMs);

    private static LegacyPlaylist ReadLegacyFile(string path)
    {
        RejectLink(path);
        if (new FileInfo(path).Length > 16 * 1024 * 1024) throw new InvalidDataException("Invalid old manifest.");
        var list = JsonSerializer.Deserialize<LegacyPlaylist>(File.ReadAllBytes(path), NativeLibrary.Json);
        if (list is not { Version: 1, Tracks.Count: > 0 and <= NativeLibrary.MaxRows }
            || !NativeLibrary.IsSource(list.Source) || string.IsNullOrWhiteSpace(list.Name)
            || list.Tracks.Any(row => row is null || !NativeLibrary.IsTrack(row.Uri)
                || !NativeLibrary.SafeName(row.File) || !row.File.EndsWith(".wav", StringComparison.OrdinalIgnoreCase)))
            throw new InvalidDataException("Invalid old manifest.");
        return list;
    }

    private static List<ImportPlaylist> ReadLegacy(string root)
    {
        var result = new List<ImportPlaylist>();
        if (!Directory.Exists(root)) return result;
        foreach (var directory in Directory.EnumerateDirectories(root))
        {
            RejectLink(directory);
            var manifest = Path.Combine(directory, NativeLibrary.Manifest);
            if (!File.Exists(manifest)) continue;
            var list = ReadLegacyFile(manifest);
            result.Add(new(list.Source, list.Name,
                list.Tracks.Select(t => new ImportTrack(t.Title, t.Artist, t.Uri, t.DurationMs)).ToList()));
        }
        return result;
    }

    private static void RejectLink(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("A link was found in the managed audio tree.");
    }

    private sealed class CleanPlan
    {
        public readonly List<FileInfo> Files = [];
        public readonly List<DirectoryInfo> Folders = [];
        public readonly List<FileInfo> Manifests = [];
    }

    private static CleanPlan CheckManagedTree(string root, bool cleaningPrevious = false,
        HashSet<string>? changing = null, bool complete = false)
    {
        RejectLink(root);
        var plan = new CleanPlan();
        var recordings = new List<(string Path, int? Bytes)>();
        // A missing generated WAV is repairable. A damaged index or an unlisted file
        // has ambiguous ownership, so leave the entire directory alone in that case.
        var index = NativeLibrary.Load(root, validateFiles: complete);
        var managed = index?.Playlists.ToDictionary(p => p.Folder, StringComparer.OrdinalIgnoreCase);
        foreach (var info in new DirectoryInfo(root).EnumerateFileSystemInfos())
        {
            var entry = info.FullName;
            RejectLink(entry);
            if (index != null && info is FileInfo manifest && info.Name == NativeLibrary.Manifest)
            {
                plan.Manifests.Add(manifest);
                continue;
            }
            if (info is not DirectoryInfo directory) throw new InvalidDataException("Unexpected file in the Spotify folder.");
            plan.Folders.Add(directory);
            var legacy = Path.Combine(entry, NativeLibrary.Manifest);
            Dictionary<string, int?>? files = null;
            NativeCover? cover = null;
            if (managed != null)
            {
                if (!managed.TryGetValue(Path.GetFileName(entry), out var playlist))
                    throw new InvalidDataException("Unrecognized folder in the Spotify library.");
                files = playlist.Tracks.ToDictionary(t => t.File, t => (int?)t.Bytes, StringComparer.OrdinalIgnoreCase);
                cover = playlist.Cover;
            }
            else if (File.Exists(legacy))
            {
                files = ReadLegacyFile(legacy).Tracks.ToDictionary(t => t.File, _ => (int?)null, StringComparer.OrdinalIgnoreCase);
            }
            // Only a previously staged generic backup may be partially gone. This
            // happens if Windows held one slot while the other eleven were cleaned.
            else if (directory.Name != GenericName || (!cleaningPrevious &&
                !Enumerable.Range(1, GenericSlots).All(i => File.Exists(Path.Combine(entry, $"Spotify {i:D2}.wav")))))
                throw new InvalidDataException("Unrecognized folder in the Spotify library.");

            var start = plan.Files.Count;
            foreach (var item in directory.EnumerateFileSystemInfos())
            {
                if (item is not FileInfo proxy)
                    throw new InvalidDataException("Unexpected subfolder in the Spotify library.");
                var file = proxy.FullName;
                // Directory enumeration already supplies attributes. An edit never
                // opens unchanged WAVs, so avoid another NTFS query for each one.
                // Touched payloads check the live attributes again before reading.
                if ((proxy.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("A link was found in the managed audio tree.");
                if (changing == null) RejectLink(file);
                if (file == legacy && index is null && files != null)
                {
                    plan.Manifests.Add(proxy);
                    continue;
                }
                plan.Files.Add(proxy);
                var name = Path.GetFileName(file);
                if (cover != null && name == cover.File && cover.Matches(file)) continue;
                int? expected = 57_600_044;
                var owned = files != null ? files.TryGetValue(name, out expected) :
                    Regex.IsMatch(name, @"^Spotify (0[1-9]|1[0-2])\.wav$");
                if (!owned || !file.EndsWith(".wav", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Unrecognized files in the Spotify folder. Move them before syncing.");
                // A small edit never opens, renames or deletes untouched audio.
                if (changing == null || changing.Contains(Path.Combine(directory.Name, name)))
                    recordings.Add((file, expected));
            }
            if (complete && plan.Files.Count - start != (files?.Count ?? GenericSlots) + (cover == null ? 0 : 1))
                throw new InvalidDataException("Incomplete playlist. Leaving the folder intact.");
        }
        if (complete && managed != null && plan.Folders.Count != managed.Count)
            throw new InvalidDataException("Incomplete library. Leaving the folder intact.");
        // First identify everything in the tree, then check payloads. Overlap
        // a few disk reads without monopolizing the PC while the game is open.
        var options = new ParallelOptions { MaxDegreeOfParallelism = recordings.Count < 32 ? 1 : 4 };
        var verified = Parallel.ForEach(recordings, options, (candidate, state) =>
        {
            if (!state.IsStopped && !ProxyValidation.IsSilentWav(candidate.Path, candidate.Bytes)) state.Stop();
        });
        if (!verified.IsCompleted)
            throw new InvalidDataException("A recording was changed or is in use. The library was left intact.");
        return plan;
    }

    // Windows can briefly hold a handle while it indexes a freshly written directory.
    private static void MoveFolder(string source, string target)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                Directory.Move(source, target);
                return;
            }
            catch (Exception ex) when (attempt < 6 && ex is IOException or UnauthorizedAccessException
                && (ex.HResult & 0xffff) is 5 or 32 or 33)
            {
                Thread.Sleep(25 << attempt);
            }
        }
    }

    private static void TryClean(string path, CleanPlan plan)
    {
        // Never recursively remove a directory after checking it. A new file may
        // have appeared, or a reader may still hold a WAV. Keep the index until
        // all listed payload files are gone so an interrupted cleanup can resume.
        static void RemoveVerified(FileInfo original)
        {
            RejectLink(original.DirectoryName!);
            var now = new FileInfo(original.FullName);
            if (!now.Exists) return;
            if ((now.Attributes & FileAttributes.ReparsePoint) != 0 || now.Length != original.Length
                || now.LastWriteTimeUtc != original.LastWriteTimeUtc || now.CreationTimeUtc != original.CreationTimeUtc)
                throw new IOException("A generated file changed during cleanup.");
            now.Delete();
        }
        try
        {
            RejectLink(path);
            foreach (var file in plan.Files) RemoveVerified(file);
            foreach (var folder in plan.Folders)
            {
                RejectLink(folder.FullName);
                if (folder.EnumerateFileSystemInfos().Any(item => !plan.Manifests.Exists(m => m.FullName == item.FullName)))
                    return;
            }
            foreach (var manifest in plan.Manifests.Where(m => m.DirectoryName != path)) RemoveVerified(manifest);
            foreach (var folder in plan.Folders) folder.Delete(recursive: false);
            foreach (var manifest in plan.Manifests.Where(m => m.DirectoryName == path)) RemoveVerified(manifest);
            Directory.Delete(path, recursive: false);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (InvalidDataException) { }
    }
}
