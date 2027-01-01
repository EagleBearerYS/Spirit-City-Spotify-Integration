using System.Drawing;
using System.Text.Json;

static class LibraryChecks
{
    public static void Run(Action<bool, string> check)
    {
        var work = Directory.CreateTempSubdirectory("spirit-library-");
        try
        {
            var audio = work.FullName;
            var root = Path.Combine(audio, "Spotify");
            var previous = Path.Combine(audio, ".spotify-previous");
            var oldFolder = Directory.CreateDirectory(Path.Combine(root, "Legacy")).FullName;
            var oldTrack = new { file = "Song.wav", title = "Song", artist = "Artist", uri = "spotify:track:abc", durationMs = 123000 };
            File.WriteAllText(Path.Combine(oldFolder, NativeLibrary.Manifest), JsonSerializer.Serialize(
                new { version = 1, name = "Legacy", source = "spotify:playlist:old", tracks = new[] { oldTrack } }));
            SilentWav.Write(Path.Combine(oldFolder, oldTrack.file), oldTrack.durationMs * 8);
            var offline = LibraryBuilder.Publish(audio, []);
            var migrated = NativeLibrary.Load(root)!;
            check(offline.Changed && migrated.Rows().Single().Track.Uri == oldTrack.uri,
                "Legacy offline upgrade keeps real tracks instead of generating generic slots");

            var one = new ImportPlaylist("spotify:playlist:old", "Renamed",
                [new("Song", "Artist", oldTrack.uri, oldTrack.durationMs)]);
            var oldFile = Path.Combine(root, migrated.Rows().Single().RelativePath);
            var created = DateTime.UtcNow.AddDays(-1);
            File.SetLastWriteTimeUtc(oldFile, created);
            LibraryBuilder.Publish(audio, [one]);
            var newFile = Path.Combine(root, NativeLibrary.Load(root)!.Rows().Single().RelativePath);
            if (OperatingSystem.IsWindows() && new DriveInfo(Path.GetPathRoot(audio)!).DriveFormat == "NTFS")
                check(File.GetLastWriteTimeUtc(newFile) == created, "Renaming a playlist reuses unchanged NTFS files");
            File.Delete(newFile);
            check(NativeLibrary.Load(root) == null && LibraryBuilder.Publish(audio, [one]).Changed && File.Exists(newFile),
                "Missing known WAV is repaired");
            Directory.Move(root, previous);
            check(!LibraryBuilder.Publish(audio, [one]).Changed && File.Exists(newFile) && !Directory.Exists(previous),
                "Abort before moving staged library restores the last generated tree");

            Directory.Move(root, previous);
            var generated = Path.Combine(audio, "New");
            LibraryBuilder.Publish(generated, [one]);
            Directory.Move(Path.Combine(generated, "Spotify"), root);
            check(!LibraryBuilder.Publish(audio, [one]).Changed && !Directory.Exists(previous),
                "Abort after swapping the staged library cleans only a recognized old tree");
            var unknown = Path.Combine(Directory.CreateDirectory(previous).FullName, "unrelated.json");
            File.WriteAllText(unknown, "user");
            bool refused = false;
            try { LibraryBuilder.Publish(audio, [one]); } catch (InvalidDataException) { refused = true; }
            check(refused && File.ReadAllText(unknown) == "user" && File.Exists(newFile),
                "Unrecognized backup blocks cleanup without disturbing the working tree");
            File.Delete(unknown);
            Directory.Delete(previous);
            var damaged = Path.Combine(root, NativeLibrary.Manifest);
            File.WriteAllText(damaged, "{}");
            refused = false;
            try { LibraryBuilder.Publish(audio, [one]); } catch (InvalidDataException) { refused = true; }
            check(refused && File.ReadAllText(damaged) == "{}" && File.Exists(newFile),
                "Unknown manifest format is never silently deleted");

            var fallback = Path.Combine(audio, "First");
            check(LibraryBuilder.Publish(fallback, []).Generic && !LibraryBuilder.Publish(fallback, []).Changed
                && LibraryBuilder.Publish(fallback, [one]).Changed, "Offline-only first launch upgrades to a real library");
            check(!CustomMusicSave.CanSeed(Directory.CreateDirectory(Path.Combine(audio, "SpiritSync", "Personal")).FullName, root),
                "Folder name alone cannot transfer ownership of personal music");
            var duplicate = false;
            try { LibraryBuilder.Plan(root, [one, one], null); } catch (InvalidDataException) { duplicate = true; }
            check(duplicate, "Duplicate sources cannot produce ambiguous manifest entries");
            var same = new ImportPlaylist("spotify:liked", "Duplicate durations",
                Enumerable.Range(0, 5000).Select(n => new ImportTrack("Aa", "Bb", "spotify:track:" + n, 180000)).ToList());
            var plan = LibraryBuilder.Plan(root, [same], null);
            var sizes = plan.Rows().Select(row => row.Track.Bytes).ToArray();
            check(sizes.Distinct().Count() == 5000 && sizes.Max() - sizes.Min() < 16000,
                "5,000 identical durations remain distinguishable with under one second of padding");

            var samples = new ImportPlaylist("spotify:playlist:sample", "Mix",
                [new("Mr. Blue (feat. J.)", "A.B.C.", "spotify:track:11", 1000),
                 new("No / Slashes", "Studio", "spotify:track:22", 1000),
                 new("A" + new string('x', 88) + "🌙夜", "Test", "spotify:track:33", 1000)]);
            var pure = LibraryBuilder.Plan(root, [samples], null).Rows().ToArray();
            check(pure[0].Track.File[NativeOrder.Width..] == "Mr· Blue (feat· J·) - A·B·C·.wav"
                && pure.All(row => NativeOrder.Read(row.Track.File) >= 0 && row.Track.File.Count(c => c == '.') == 1),
                "The bottom bar gets each full label before the first period");
            check(pure[0].Track.Title == samples.Tracks[0].Title && pure[0].Track.Artist == samples.Tracks[0].Artist,
                "Filename punctuation never changes Spotify metadata");
            var fileNames = plan.Rows().Select(r => r.Track.File).ToArray();
            check(fileNames.Distinct().Count() == 5000 && fileNames.All(f => NativeOrder.Read(f) >= 0) &&
                fileNames.SequenceEqual(fileNames.Order(StringComparer.Ordinal)),
                "5,000 identical titles sort in playlist order without visible numbers");
            var hundred = new ImportPlaylist("spotify:playlist:order", "Order", Enumerable.Range(0, 99)
                .Select(i => new ImportTrack("Same", "Studio", "spotify:track:" + (i % 20), 167345, i)).ToList());
            var oldOrder = LibraryBuilder.Plan(root, [hundred], null);
            var inserted = hundred with { Tracks = [new("Newest", "Studio", "spotify:track:recent", 167345, 0),
                ..hundred.Tracks.Select(t => t with { ContextPosition = t.ContextPosition + 1 })] };
            var newOrder = LibraryBuilder.Plan(root, [inserted], oldOrder);
            check(newOrder.Rows().Skip(1).Select(r => r.Track.Bytes).SequenceEqual(oldOrder.Rows().Select(r => r.Track.Bytes))
                && newOrder.Rows().Skip(1).Select(r => r.Track.File).SequenceEqual(oldOrder.Rows().Select(r => r.Track.File))
                && newOrder.Rows().Last().Track.ContextPosition == 99
                && newOrder.Rows().First().Track.Bytes > oldOrder.Rows().Last().Track.Bytes,
                "Prepending a song keeps 99 filenames, duplicate offsets and new ordering");
            TestOrder(root, check);
            TestLabels(root, check);
            var over = false;
            try { LibraryBuilder.Plan(root, [same, one], null); } catch (InvalidDataException) { over = true; }
            check(over, "More than 5,000 tracks across multiple folders are rejected before staging");

            var migration = Path.Combine(audio, "Dot");
            var migratedRoot = Path.Combine(migration, "Spotify");
            Directory.CreateDirectory(Path.Combine(migratedRoot, "Mix"));
            var dot = new NativeTrack("01. Mr. Blue - Test.wav", "spotify:track:11", "Mr. Blue", "Test", 1000, 16044);
            SilentWav.Write(Path.Combine(migratedRoot, "Mix", dot.File), 8000);
            var before = new NativeLibrary(2, [new("spotify:playlist:sample", "Mix", "Mix", [dot])]);
            File.WriteAllBytes(Path.Combine(migratedRoot, NativeLibrary.Manifest),
                JsonSerializer.SerializeToUtf8Bytes(before, NativeLibrary.Json));
            check(LibraryBuilder.Publish(migration, []).Changed &&
                NativeLibrary.Load(migratedRoot)!.Rows().Single().Track is
                { Bytes: 16044, Uri: "spotify:track:11" } repaired &&
                repaired.File[NativeOrder.Width..] == "Mr· Blue - Test.wav",
                "An offline upgrade fixes old labels without requiring another Spotify login");
            check(!LibraryBuilder.Publish(migration, []).Changed, "The offline migration is idempotent");
            if (OperatingSystem.IsWindows()) TestCovers(audio, samples, check);
        }
        finally { work.Delete(recursive: true); }
    }

    private static void TestLabels(string root, Action<bool, string> check)
    {
        var original = new ImportPlaylist("spotify:playlist:mix", "ليل",
            [new("Été ليل 夜", "Artist", "spotify:track:01", 1000)]);
        var value = Environment.GetEnvironmentVariable("SPIRIT_SYNC_NATIVE_ARABIC");
        try
        {
            Environment.SetEnvironmentVariable("SPIRIT_SYNC_NATIVE_ARABIC", "original");
            var preserved = LibraryBuilder.Plan(root, [original], null).Playlists[0];
            check(preserved.Folder == original.Name && preserved.Tracks[0].File.Contains("Été ليل 夜"),
                "Original script is available on systems with Arabic font support");
            Environment.SetEnvironmentVariable("SPIRIT_SYNC_NATIVE_ARABIC", null);
            var mixed = LibraryBuilder.Plan(root, [original], null).Playlists[0];
            check(mixed.Name == original.Name && mixed.Tracks[0].Title == "Été ليل 夜" &&
                mixed.Tracks[0].File.Contains("Été " + mixed.Folder + " 夜"),
                "Only the affected native glyphs receive a display fallback");
            if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041))
                check(mixed.Folder.All(char.IsAsciiLetter), "Windows transliterates missing glyphs without a network request");
        }
        finally { Environment.SetEnvironmentVariable("SPIRIT_SYNC_NATIVE_ARABIC", value); }
    }

    private static void TestOrder(string root, Action<bool, string> check)
    {
        var original = new ImportPlaylist("spotify:playlist:labels", "Titles",
            [new("ZZ First", "A", "spotify:track:01", 1000),
             new("Ya Tabtab Wa Dalaa", "Nancy Ajram", "spotify:track:02", 1000),
             new("AA Third", "C", "spotify:track:03", 1000),
             new("\u200C\u200BTitle\u202E", "D", "spotify:track:04", 1000)]);
        var current = LibraryBuilder.Plan(root, [original], null);
        var rows = current.Playlists[0].Tracks;
        check(rows[1].File[NativeOrder.Width..].Split('.')[0] == "Ya Tabtab Wa Dalaa - Nancy Ajram" &&
            rows[3].File[NativeOrder.Width..] == "Title - D.wav",
            "The title leads the native bar and external direction controls cannot alter the order key");
        var random = new Random(3357);
        var inputs = original.Tracks;
        for (var i = 0; i < 350; i++)
        {
            var index = i < 120 ? 1 : random.Next(inputs.Count + 1);
            inputs.Insert(index, new("Same", "Artist", "spotify:track:m" + i, 31234));
            if (i % 17 == 0 && i >= 120) inputs.Reverse(random.Next(0, 40), 23);
            if (i % 11 == 0 && i >= 120) inputs.RemoveAt(random.Next(inputs.Count));
            current = LibraryBuilder.Plan(root, [original], current);
            var files = current.Rows().Select(t => t.Track.File).ToArray();
            if (files.Any(f => NativeOrder.Read(f) < 0) || files.Distinct().Count() != files.Length ||
                !files.SequenceEqual(files.Order(StringComparer.Ordinal)) ||
                !current.Rows().Select(t => t.Track.Uri).SequenceEqual(inputs.Select(t => t.Uri)))
                throw new Exception($"Unstable playlist order at edit {i}");
        }
        check(true, "350 repeated insertions, deletions and reorders retain strict ordinal order and distinct files");
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    private static void TestCovers(string audio, ImportPlaylist source, Action<bool, string> check)
    {
        var work = Path.Combine(audio, "Covers");
        var root = Path.Combine(work, "Spotify");
        LibraryBuilder.Publish(work, [source]);
        NativeCover Read() => NativeLibrary.Load(root)!.Playlists.Single().Cover!;
        TestTileLayout(work, source, NativeLibrary.Load(root)!.Playlists.Single(), check);
        var cover = Read();
        var file = Path.Combine(root, "Mix", NativeCover.Name);
        check(cover is { FromSpotify: false } && cover.Matches(file),
            "A playlist without an image gets an owned native thumbnail");
        var data = File.ReadAllBytes(file);
        check(PlaylistTile.HasBoundedDimensions(data) && data.Length <= NativeCover.Limit,
            "The generated cover is a bounded PNG");
        foreach (var fallback in new[] { source, source with { Source = "spotify:liked", Name = "Liked Songs" } })
        {
            using var input = new MemoryStream(PlaylistTile.Draw(fallback).Png);
            using var tile = new System.Drawing.Bitmap(input);
            bool LightMark(int top, int bottom) => Enumerable.Range(top, bottom - top)
                .Any(y => Enumerable.Range(390, 220).Any(x => tile.GetPixel(x, y).GetBrightness() > .92));
            check(LightMark(40, 130) && !LightMark(140, 275),
                "The fallback icon stays above the game's two-line playlist label for " + fallback.Name);
        }
        var wide = data.ToArray();
        wide[16] = 1;
        check(!PlaylistTile.HasBoundedDimensions(wide) && !PlaylistTile.HasBoundedDimensions([1, 2, 3]),
            "Oversize and malformed artwork are rejected before decoding");
        var picture = source with { CoverData = data };
        check(LibraryBuilder.Publish(work, [picture]).Changed && Read().FromSpotify,
            "A provided cover replaces the fallback");
        check(!LibraryBuilder.Publish(work, [picture]).Changed &&
            !LibraryBuilder.Publish(work, [source with { KeepCover = true }]).Changed &&
            !LibraryBuilder.Publish(work, [source with { CoverData = wide }]).Changed,
            "Identical, unreachable and malformed thumbnail data all keep the working tile");
        File.Delete(file);
        check(LibraryBuilder.Publish(work, [picture]).Changed && Read().Matches(file),
            "A missing managed cover can be repaired");
        var changed = File.ReadAllBytes(file);
        changed[^1] ^= 1;
        File.WriteAllBytes(file, changed);
        bool protectedFile = false;
        try { LibraryBuilder.Publish(work, [source]); } catch (InvalidDataException) { protectedFile = true; }
        check(protectedFile && File.ReadAllBytes(file).SequenceEqual(changed),
            "A same-size edit to the cover is preserved on playlist rebuild");
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    private static void TestTileLayout(string work, ImportPlaylist source, NativePlaylist page, Action<bool, string> check)
    {
        // The four colors make clipping, distortion and overlays visible after
        // scaling to the size of a Custom tile in the 1382 × 778 game capture.
        static byte[] Artwork(int w, int h)
        {
            using var b = new Bitmap(w, h);
            using (var g = Graphics.FromImage(b))
            {
                g.FillRectangle(Brushes.Red, 0, 0, w / 2, h / 2);
                g.FillRectangle(Brushes.Lime, w / 2, 0, w / 2, h / 2);
                g.FillRectangle(Brushes.Blue, 0, h / 2, w / 2, h / 2);
                g.FillRectangle(Brushes.Yellow, w / 2, h / 2, w / 2, h / 2);
            }
            using var png = new MemoryStream();
            b.Save(png, System.Drawing.Imaging.ImageFormat.Png);
            return png.ToArray();
        }
        static Bitmap Tile(byte[] png)
        {
            using var input = new MemoryStream(png);
            using var image = new Bitmap(input);
            return new Bitmap(image, 166, 101);
        }
        static Rectangle Bounds(Bitmap tile, Rectangle area, Func<Color, bool> match)
        {
            var bounds = Rectangle.Empty;
            for (int y = area.Top; y < area.Bottom; y++)
                for (int x = area.Left; x < area.Right; x++)
                    if (match(tile.GetPixel(x, y)))
                    {
                        var pixel = new Rectangle(x, y, 1, 1);
                        bounds = bounds.IsEmpty ? pixel : Rectangle.Union(bounds, pixel);
                    }
            return bounds;
        }
        static Rectangle Art(Bitmap tile) => Bounds(tile, new Rectangle(90, 0, 76, 101),
            c => Math.Max(c.R, Math.Max(c.G, c.B)) > 240 && Math.Min(c.R, Math.Min(c.G, c.B)) < 15);
        var original = source with { CoverData = Artwork(256, 256) };
        var root = Path.Combine(work, "Layout");
        var single = page with { Folder = "Harbor at Dusk" };
        var cover = NativeCover.Prepare(original, null, root, single)!;
        using var tile = Tile(cover.Data!);
        var art = Art(tile);
        check(art.Width is >= 34 and <= 37 && Math.Abs(art.Width - art.Height) <= 1 &&
              art.Top >= 2 && art.Bottom <= 40 && art.Right <= 160,
            "A square cover stays above the one-line game title and clear of the play button");
        check(tile.GetPixel(art.Left + 2, art.Top + 2).R > 245 && tile.GetPixel(art.Right - 3, art.Top + 2).G > 245 &&
              tile.GetPixel(art.Left + 2, art.Bottom - 3).B > 245 && tile.GetPixel(art.Right - 3, art.Bottom - 3).R > 245,
            "All four corners retain the supplied colors");

        Directory.CreateDirectory(Path.Combine(root, single.Folder));
        File.WriteAllBytes(Path.Combine(root, single.Folder, cover.File), cover.Data!);
        var wrapped = single with { Folder = "A longer playlist name that wraps" };
        var resized = NativeCover.Prepare(original, single with { Cover = cover }, root, wrapped)!;
        using var multi = Tile(resized.Data!);
        var smaller = Art(multi);
        check(resized.InputHash != cover.InputHash && smaller.Width >= 25 && smaller.Bottom <= 31,
            "Renaming a folder for a wrapped title invalidates the cached layout");
        foreach (var (w, h, range) in new[] { (256, 128, "1–100"), (128, 256, "4901–5000") })
        {
            using var numbered = Tile(PlaylistTile.Draw(source with { CoverData = Artwork(w, h) }, range).Png);
            var image = Art(numbered);
            var icon = Bounds(numbered, new Rectangle(12, 5, 34, 31), c => c.GetBrightness() > .85);
            var label = Bounds(numbered, new Rectangle(0, 68, 166, 33), c => c.GetBrightness() > .70);
            check(Math.Abs(image.Width * h - image.Height * w) <= 2 * Math.Max(w, h) &&
                  image.Bottom <= 40 && icon.Width >= 19 && label.Width >= (range.Length > 5 ? 55 : 27) &&
                  label.Left >= 10 && label.Right < 117 && label.Bottom < 97,
                $"The full {w} × {h} cover, attribution and {range} range fit outside the controls");
        }
    }
}
