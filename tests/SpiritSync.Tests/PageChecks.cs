using System.Text.Json;

static class PageChecks
{
    public static void Run(string work, Action<bool, string> check)
    {
        var audio = Path.Combine(work, "Pages");
        var root = Directory.CreateDirectory(Path.Combine(audio, "Spotify")).FullName;
        var manifest = Path.Combine(root, NativeLibrary.Manifest);
        var tracks = Enumerable.Range(0, 5000).Select(i => new ImportTrack(
            "Track " + i, "Artist", "spotify:track:a" + i, 1000, i + 4)).ToList();
        var list = new ImportPlaylist("spotify:playlist:mix", "Mix", tracks[..201], SyncKey: new string('a', 64));
        list.Tracks[200] = list.Tracks[0] with { ContextPosition = 204 };
        var plan = LibraryBuilder.Plan(root, [list], null);
        var rows = plan.Rows().ToArray();
        static JsonElement Body(NativeRow r) => JsonSerializer.SerializeToElement(r.PlayBody(true));
        check(rows[^1].Index == 0 && rows[^1].CollectionIndex == 200 &&
            Body(rows[^1]).GetProperty("offsetPosition").GetInt32() == 204 &&
            Body(rows[0]).GetProperty("offsetPosition").GetInt32() == 4 &&
            Body(rows[100]).GetProperty("offsetUri").GetString() == tracks[100].Uri,
            "Duplicate tracks on separate tiles keep their original context positions");
        var liked = list with { Source = "spotify:liked", Name = "Liked Songs", Tracks = tracks[..201] };
        var likedRows = LibraryBuilder.Plan(root, [liked], null).Rows().ToArray();
        var boundary = Body(likedRows[99]).GetProperty("uris");
        var last = Body(likedRows[200]).GetProperty("uris");
        check(boundary.GetArrayLength() == 100 && boundary[0].GetString() == tracks[99].Uri &&
            boundary[1].GetString() == tracks[100].Uri && boundary[99].GetString() == tracks[198].Uri &&
            last[0].GetString() == tracks[200].Uri && last[1].GetString() == tracks[0].Uri,
            "Liked Songs tails span tiles and the final single song has a playable successor");
        bool Valid(params NativePlaylist[] pages)
        {
            File.WriteAllBytes(manifest, JsonSerializer.SerializeToUtf8Bytes(new NativeLibrary(2, [.. pages]), NativeLibrary.Json));
            return NativeLibrary.Load(root, validateFiles: false) != null;
        }
        var first = plan.Playlists[0];
        var middle = plan.Playlists[1];
        var end = plan.Playlists[2];
        check(Valid(first, middle, end) && !Valid(first, end) && !Valid(middle, first, end) &&
            !Valid(first) && !Valid(first, middle with { Name = "Other" }, end) &&
            !Valid(first, middle with { SyncKey = "changed" }, end) &&
            !Valid(first with { PartStart = null }, middle, end) &&
            !Valid(first, middle with { PartStart = null }, end) &&
            !Valid(first with { Tracks = first.Tracks[..99] }, middle, end),
            "Missing, out-of-sequence, mismatched and unnumbered duplicate source pages are invalid");
        var many = Enumerable.Range(0, 31).Select(n => new ImportPlaylist("spotify:playlist:other" + n,
            n == 0 ? "Mix 02" : $"Single {n}", [tracks[n]])).ToList();
        var full = LibraryBuilder.Plan(root, [.. many, list with { Tracks = tracks[31..] }], null);
        check(full.Playlists.Count == 81 && Valid([.. full.Playlists]) && full.Playlists[^1].PartStart == 4900 &&
            full.Playlists[^1].Folder == "Mix (2) 50" && full.Playlists[31].Folder == "Mix (2) 01" &&
            full.Rows().Select(r => r.Track.Uri).SequenceEqual(tracks.Select(t => t.Uri)),
            "5,000 rows over 32 sources stay inside the 99 Custom IDs even with colliding tile names");
        var excess = full.Playlists.Take(31).ToList();
        excess.Add(first with { PartStart = null });
        excess.Add(middle with { Source = "spotify:playlist:extra", PartStart = null });
        check(!Valid([.. excess]), "An extra source cannot use the additional slots reserved for numbered tiles");

        // A previous build may already have generated a perfectly valid but very slow single tile.
        var single = first with { PartStart = null, Tracks = rows.Select(r => r.Track).ToList(), Folder = "Mix" };
        Directory.CreateDirectory(Path.Combine(root, single.Folder));
        foreach (var track in single.Tracks)
            SilentWav.Write(Path.Combine(root, single.Folder, track.File), (track.Bytes - 44) / 2);
        check(Valid(single) && NativeLibrary.Load(root) != null &&
            LibraryBuilder.Publish(audio, []) is { Changed: true, Tracks: 201, Playlists: 1, Folders: 3 },
            "A previously generated oversized folder automatically splits even offline");
        var upgraded = NativeLibrary.Load(root)!;
        check(upgraded.Playlists.All(p => p.SyncKey == list.SyncKey) &&
            upgraded.Rows().Select(r => r.Track).SequenceEqual(single.Tracks) &&
            LibraryBuilder.Publish(audio, []) is { Changed: false, Playlists: 1, Folders: 3 } &&
            LibraryBuilder.Publish(audio, [list]) is { Changed: false, Playlists: 1, Folders: 3 },
            "Migration preserves playback IDs, offsets, names and the logical cache key across restarts");
        if (OperatingSystem.IsWindows())
        {
            var covers = upgraded.Playlists.Select(p => p.Cover!.Sha256).ToArray();
            var grew = list with { Tracks = [..list.Tracks, tracks[201]] };
            LibraryBuilder.Publish(audio, [grew]);
            var nextCovers = NativeLibrary.Load(root)!.Playlists.Select(p => p.Cover!.Sha256).ToArray();
            check(covers.Distinct().Count() == 3 && covers[..2].SequenceEqual(nextCovers[..2]) &&
                covers[2] != nextCovers[2], "Only the tile whose displayed range changes needs new artwork");
            // An earlier single-folder installation may have its own verified
            // tile but no access to the CDN when an upgrade splits the folder.
            var original = PlaylistTile.Draw(list).Png;
            var supplied = list with { CoverData = original };
            var oldCover = NativeCover.Prepare(supplied, null, root, single)!;
            var old = single with { Cover = oldCover };
            var legacyRoot = Path.Combine(work, "old-art");
            Directory.CreateDirectory(Path.Combine(legacyRoot, old.Folder));
            File.WriteAllBytes(Path.Combine(legacyRoot, old.Folder, oldCover.File), oldCover.Data!);
            var rendered = upgraded.Playlists.Select(page =>
                NativeCover.Prepare(list with { KeepCover = true }, old, legacyRoot, page)).ToArray();
            check(rendered.All(c => c is { FromSpotify: true } && c.Sha256 != oldCover.Sha256) &&
                rendered.Select(c => c!.Sha256).Distinct().Count() == 3,
                "An offline split numbers each verified original tile without a new download");
        }
    }
}
