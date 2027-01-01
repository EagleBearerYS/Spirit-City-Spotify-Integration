using System.Text.Json;

static class EditChecks
{
    public static void Run(Action<bool, string> check)
    {
        if (!OperatingSystem.IsWindows()) return;
        var work = Directory.CreateTempSubdirectory("spirit-edit-");
        try
        {
            Exercise(work.FullName, check);
            ExerciseFolders(Path.Combine(work.FullName, "folders"), check);
        }
        finally { work.Delete(recursive: true); }
    }

    private static bool Blocked(Action operation)
    {
        try { operation(); }
        catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException)
        { return true; }
        return false;
    }

    private static void ExerciseFolders(string audio, Action<bool, string> check)
    {
        var root = Path.Combine(audio, "Spotify");
        var pending = Path.Combine(audio, ".spotify-edit");
        var before = Path.Combine(pending, "before");
        var after = Path.Combine(pending, "after");
        static string Index(string directory) => Path.Combine(directory, NativeLibrary.Manifest);
        bool Clean() => Directory.EnumerateDirectories(audio).SequenceEqual([root]);
        void Recover() => LibraryBuilder.RecoverEdit(root);
        var main = new ImportPlaylist("spotify:playlist:main", "Main",
            Enumerable.Range(0, 105).Select(i => new ImportTrack("Same", "Artist",
                $"spotify:track:r{i}", 1000, i)).ToList(), SyncKey: "revision1");
        var extra = new ImportPlaylist("spotify:playlist:extra", "Extra",
            [new("New", "Artist", "spotify:track:extra", 1000)]);
        var folder = Path.Combine(root, extra.Name);
        LibraryBuilder.Publish(audio, [main]);
        var original = NativeLibrary.Load(root)!;
        var track = Path.Combine(root, original.Rows().First().RelativePath);
        var onlyMain = File.ReadAllBytes(Index(root));
        using (File.Open(track, FileMode.Open, FileAccess.Read, FileShare.None))
            check(LibraryBuilder.Publish(audio, [main, extra]).Changed && Directory.Exists(folder) &&
                NativeLibrary.Load(root)!.Playlists[0].SyncKey == main.SyncKey && Clean(),
                "Adding a playlist does not reopen the unrelated library or lose its sync key");
        var both = File.ReadAllBytes(Index(root));
        var saved = Directory.EnumerateFiles(folder).ToDictionary(f => Path.GetFileName(f), File.ReadAllBytes);
        bool Intact() => File.ReadAllBytes(Index(root)).SequenceEqual(both) && saved.All(f =>
            File.ReadAllBytes(Path.Combine(folder, f.Key)).SequenceEqual(f.Value)) && Clean();
        bool Removed() => File.ReadAllBytes(Index(root)).SequenceEqual(onlyMain) && !Directory.Exists(folder) && Clean();
        var personal = Path.Combine(folder, "my-photo.jpg");
        File.WriteAllText(personal, "keep");
        check(Blocked(() => LibraryBuilder.Publish(audio, [main])) && File.ReadAllText(personal) == "keep" && Intact(),
            "An unlisted photo blocks removing a playlist");
        File.Delete(personal);
        foreach (var (name, contents) in saved)
        {
            var path = Path.Combine(folder, name);
            var changed = contents.ToArray();
            changed[^1] ^= 1;
            File.WriteAllBytes(path, changed);
            check(Blocked(() => LibraryBuilder.Publish(audio, [main])) && Clean() &&
                File.ReadAllBytes(path).SequenceEqual(changed) && File.ReadAllBytes(Index(root)).SequenceEqual(both),
                $"A changed {Path.GetExtension(path)} blocks playlist removal");
            File.WriteAllBytes(path, contents);
        }
        var replacement = extra with { Source = "spotify:playlist:replacement", Name = "Other" };
        var revised = main with { Tracks = [.. main.Tracks] };
        revised.Tracks[0] = revised.Tracks[0] with { Title = "New label" };
        using (File.OpenRead(Index(root)))
            check(Blocked(() => LibraryBuilder.Publish(audio, [revised, replacement])) &&
                !Directory.Exists(Path.Combine(root, replacement.Name)) && File.Exists(track) && Intact(),
                "A locked manifest rolls back simultaneous playlist and individual track changes");

        // A directory move is indivisible. Model both sides of each move and
        // commit point without depending on the timing of a process kill.
        void Stage(bool adding)
        {
            Directory.CreateDirectory(before);
            Directory.CreateDirectory(after);
            File.WriteAllBytes(Index(before), adding ? onlyMain : both);
            File.WriteAllBytes(Index(after), adding ? both : onlyMain);
            if (!adding) Directory.Move(folder, Path.Combine(before, extra.Name));
            else
            {
                var staged = Directory.CreateDirectory(Path.Combine(after, extra.Name)).FullName;
                foreach (var (name, bytes) in saved) File.WriteAllBytes(Path.Combine(staged, name), bytes);
            }
        }
        void Commit()
        {
            var copy = Path.Combine(pending, "commit.json");
            File.Copy(Index(after), copy);
            File.Move(copy, Index(root), overwrite: true);
        }
        Stage(adding: false);
        Directory.CreateDirectory(folder);
        File.WriteAllText(personal, "new");
        check(Blocked(Recover) && File.ReadAllText(personal) == "new" &&
            Directory.Exists(Path.Combine(before, extra.Name)), "Rollback does not merge a newly created user folder");
        File.Delete(personal);
        Directory.Delete(folder);
        Recover();
        check(Intact(), "An interrupted removal restores the original playlist and artwork");
        Stage(adding: false);
        File.Delete(Path.Combine(before, extra.Name, saved.Keys.Single(s => s.EndsWith(".wav"))));
        Recover();
        check(Intact(), "Rollback reconstructs missing silent audio in a displaced playlist");
        Stage(adding: false);
        Commit();
        Recover();
        check(Removed(), "Recovery finishes a committed playlist removal");
        Stage(adding: true);
        Recover();
        check(Removed(), "An unstarted playlist addition stays out of the live library");
        Stage(adding: true);
        Directory.Move(Path.Combine(after, extra.Name), folder);
        File.WriteAllText(personal, "new");
        check(Blocked(Recover) && File.ReadAllText(personal) == "new" && Directory.Exists(pending),
            "An unexpected file in a newly added playlist prevents destructive rollback");
        File.Delete(personal);
        Recover();
        check(Removed(), "Recovery resumes after the unlisted file is moved aside");
        Stage(adding: true);
        Directory.Move(Path.Combine(after, extra.Name), folder);
        Commit();
        Recover();
        check(Intact(), "Recovery retains the complete committed playlist and artwork");
        using (File.Open(track, FileMode.Open, FileAccess.Read, FileShare.None))
            check(LibraryBuilder.Publish(audio, [main]).Changed && Removed(),
                "Removing a playlist leaves unrelated locked audio in place");

        // Force a pre-order-key migration from valid files with older labels.
        var row = original.Rows().First();
        File.Move(track, Path.Combine(root, row.Playlist.Folder, "old.wav"));
        row.Playlist.Tracks[0] = row.Track with { File = "old.wav" };
        File.WriteAllBytes(Index(root), JsonSerializer.SerializeToUtf8Bytes(original, NativeLibrary.Json));
        check(LibraryBuilder.Publish(audio, []).Changed &&
            NativeLibrary.Load(root)?.Playlists is { Count: 2 } upgraded &&
            NativeOrder.Read(upgraded[0].Tracks[0].File) >= 0 && upgraded.All(p => p.SyncKey == main.SyncKey)
            && upgraded.Sum(p => p.Tracks.Count) == main.Tracks.Count && Clean(),
            "An offline label migration preserves the source sync key");
    }

    private static void Exercise(string audio, Action<bool, string> check)
    {
        var root = Path.Combine(audio, "Spotify");
        var pending = Path.Combine(audio, ".spotify-edit");
        var before = Path.Combine(pending, "before");
        var after = Path.Combine(pending, "after");
        var commit = Path.Combine(pending, "commit.json");
        static string Index(string directory) => Path.Combine(directory, NativeLibrary.Manifest);
        static string Track(string directory, NativeRow row) => Path.Combine(directory, row.RelativePath);
        bool Clean() => !Directory.EnumerateDirectories(audio, ".spotify-edit*").Any();
        // Reach the incremental path with two kinds of changes. One WAV keeps its
        // name but changes identity. Another changes its name but keeps its identity.
        const int same = 2, rename = 9, untouched = 88;
        var original = new ImportPlaylist("spotify:playlist:edit", "Example",
            Enumerable.Range(0, 105).Select(i => new ImportTrack($"Track {i}", "Artist",
                $"spotify:track:s{i}", 1000 + i, i)).ToList());
        var update = original with { Tracks = [.. original.Tracks] };
        update.Tracks[same] = original.Tracks[same] with { Uri = "spotify:track:replacement" };
        update.Tracks[rename] = original.Tracks[rename] with { Title = "New label" };
        LibraryBuilder.Publish(audio, [original]);
        var old = NativeLibrary.Load(root)!;
        var next = LibraryBuilder.Plan(root, [update], old);
        for (var i = 0; i < next.Playlists.Count; i++)
            next.Playlists[i] = next.Playlists[i] with { Cover = old.Playlists[i].Cover };
        var first = old.Rows().ToArray();
        var last = next.Rows().ToArray();
        var oldIndex = File.ReadAllBytes(Index(root));
        var newIndex = JsonSerializer.SerializeToUtf8Bytes(next, NativeLibrary.Json);
        bool Complete(bool committed = false)
        {
            var rows = committed ? last : first;
            return NativeLibrary.Load(root) != null &&
                File.ReadAllBytes(Index(root)).SequenceEqual(committed ? newIndex : oldIndex) &&
                !File.Exists(Track(root, (committed ? first : last)[rename])) &&
                new[] { same, rename }.All(i => ProxyValidation.IsSilentWav(Track(root, rows[i]), rows[i].Track.Bytes));
        }
        check(first[same].RelativePath == last[same].RelativePath && first[same].Track.Bytes != last[same].Track.Bytes &&
            first[rename].RelativePath != last[rename].RelativePath && first[rename].Track.Bytes == last[rename].Track.Bytes,
            "Incremental edits distinguish same-name replacement from simple renaming");

        // Test the real publisher with sharing violations both between file moves
        // and at the very last step, when it attempts to replace the live index.
        void Publish() => LibraryBuilder.Publish(audio, [update]);
        File.WriteAllText(pending, "keep");
        check(Blocked(Publish) && File.ReadAllText(pending) == "keep" && Complete() && Clean(),
            "Failed journal publication cleans its private staging area and preserves the colliding file");
        File.Delete(pending);
        using (var reader = File.OpenRead(Track(root, first[rename])))
            check(Blocked(Publish) && Complete() && Clean(), "A locked second row rolls back the first staged move");
        using (var reader = File.OpenRead(Index(root)))
            check(Blocked(Publish) && Complete() && Clean(), "A locked manifest rolls back every staged edit");
        var personal = Path.Combine(root, first[0].Playlist.Folder, "personal.txt");
        File.WriteAllText(personal, "keep");
        check(Blocked(Publish) && File.ReadAllText(personal) == "keep" && Complete() && Clean(),
            "Unlisted files block an incremental edit without being touched");
        File.Delete(personal);
        var target = Track(root, first[same]);
        var silence = File.ReadAllBytes(target);
        var recording = silence.ToArray();
        recording[^1] = 1;
        File.WriteAllBytes(target, recording);
        check(Blocked(Publish) && File.ReadAllBytes(target).SequenceEqual(recording) &&
            File.ReadAllBytes(Index(root)).SequenceEqual(oldIndex) && Clean(),
            "A recording of the expected size cannot be replaced by a same-name edit");
        File.WriteAllBytes(target, silence);

        // Recreate exact interruption points on disk. No timer or process kill
        // needs to race the publisher in order to exercise startup recovery.
        void Stage()
        {
            Directory.CreateDirectory(Path.Combine(before, first[0].Playlist.Folder));
            Directory.CreateDirectory(Path.Combine(after, last[0].Playlist.Folder));
            File.WriteAllBytes(Index(before), oldIndex);
            File.WriteAllBytes(Index(after), newIndex);
            foreach (var i in new[] { same, rename })
                SilentWav.Write(Track(after, last[i]), (last[i].Track.Bytes - 44) / 2);
        }
        void Remove(int i) => File.Move(Track(root, first[i]), Track(before, first[i]));
        void Add(int i) => File.Move(Track(after, last[i]), Track(root, last[i]));
        void PrepareCommit()
        {
            Stage();
            Remove(same);
            Remove(rename);
            Add(same);
            Add(rename);
            File.Copy(Index(after), commit);
        }
        void Recover() => LibraryBuilder.RecoverEdit(root);

        Stage();
        Remove(same);
        Recover();
        check(Complete() && Clean(), "An interrupted partial removal restores only the displaced WAV");

        Stage();
        File.Delete(Track(after, last[same]));
        Recover();
        check(Complete() && Clean(), "A missing staged same-name WAV cannot displace an untouched original");

        Stage();
        Remove(same);
        Remove(rename);
        Add(same);
        File.Delete(Track(after, last[rename]));
        Recover();
        check(Complete() && Clean(), "A lost staged addition cannot prevent restoration of displaced WAVs");

        Stage();
        Remove(same);
        File.WriteAllBytes(target, recording);
        check(Blocked(Recover) && File.ReadAllBytes(target).SequenceEqual(recording) &&
            File.ReadAllBytes(Track(before, first[same])).SequenceEqual(silence),
            "Rollback never overwrites a recording created in the gap between moves");
        File.Delete(target);
        Recover();
        check(Complete() && Clean(), "Recovery resumes after the colliding recording has been moved aside");

        PrepareCommit();
        byte[] external = [.. oldIndex, (byte)' '];
        File.WriteAllBytes(Index(root), external);
        check(Blocked(Recover) && File.ReadAllBytes(Index(root)).SequenceEqual(external) &&
            File.ReadAllBytes(Index(before)).SequenceEqual(oldIndex) &&
            File.ReadAllBytes(Index(after)).SequenceEqual(newIndex),
            "A third manifest version stops recovery and keeps all three copies");
        File.WriteAllBytes(Index(root), oldIndex);
        Recover();

        PrepareCommit();
        using (var reader = File.OpenRead(Track(root, last[rename])))
            check(Blocked(Recover) && Directory.Exists(pending) && File.Exists(Track(before, first[same])),
                "A lock during recovery leaves the old WAV and undo journal recoverable");
        LibraryBuilder.Publish(audio, []);
        check(Complete() && Clean(), "Startup retries a partially completed rollback after the lock is released");

        PrepareCommit();
        var live = File.ReadAllBytes(target);
        live[^1] = 1;
        File.WriteAllBytes(target, live);
        check(Blocked(Recover) && File.ReadAllBytes(target).SequenceEqual(live) &&
            File.ReadAllBytes(Track(before, first[same])).SequenceEqual(silence),
            "Recovery preserves a recording created during the edit and the displaced original");
        live[^1] = 0;
        File.WriteAllBytes(target, live);
        Recover();
        check(Complete() && Clean(), "Recovery before manifest replacement restores the complete old library");

        PrepareCommit();
        File.Move(commit, Index(root), overwrite: true);
        LibraryBuilder.Publish(audio, []);
        check(Complete(committed: true) && Clean(), "Recovery after manifest replacement retains the complete new library");

        LibraryBuilder.Publish(audio, [original]);
        PrepareCommit();
        File.Move(commit, Index(root), overwrite: true);
        File.Delete(Track(root, last[same]));
        LibraryBuilder.Publish(audio, []);
        check(Complete(committed: true) && Clean(),
            "A missing WAV after commit is repaired without rolling back the new manifest");

        // A full rebuild would attempt to open this unrelated WAV. A delta
        // update must leave it alone, even when another application owns it.
        using (var exclusive = File.Open(Track(root, last[untouched]), FileMode.Open, FileAccess.Read, FileShare.None))
            check(LibraryBuilder.Publish(audio, [original]).Changed && Complete() && Clean(),
                "An untouched exclusive WAV cannot stall an incremental edit");

        var metadata = original with { Tracks = [.. original.Tracks] };
        metadata.Tracks[untouched] = metadata.Tracks[untouched] with { ContextPosition = 900 };
        using (var exclusive = File.Open(Track(root, first[untouched]), FileMode.Open, FileAccess.Read, FileShare.None))
            check(LibraryBuilder.Publish(audio, [metadata]).Changed &&
                NativeLibrary.Load(root)!.Rows().ElementAt(untouched).Track.ContextPosition == 900 && Clean(),
                "A context-position-only edit commits without reopening its WAV");

        // Recovery reads manifests before the WAVs exist. Test the limit without
        // ever asking the file writer to allocate an oversized payload.
        var bounds = Directory.CreateDirectory(Path.Combine(audio, "bounds")).FullName;
        bool CanRecoverLength(int bytes)
        {
            var track = first[0].Track with { DurationMs = 3_600_000, Bytes = bytes };
            var inventory = new NativeLibrary(2, [first[0].Playlist with { Tracks = [track], Cover = null, PartStart = null }]);
            File.WriteAllBytes(Index(bounds), JsonSerializer.SerializeToUtf8Bytes(inventory, NativeLibrary.Json));
            return NativeLibrary.Load(bounds, validateFiles: false) != null;
        }
        const int maximum = 57_600_044 + 4 * NativeLibrary.MaxRows;
        check(CanRecoverLength(maximum) && !CanRecoverLength(maximum + 2) && !CanRecoverLength(int.MaxValue - 1),
            "Recovery accepts one hour plus collision padding and rejects oversized WAV allocations");
    }
}
