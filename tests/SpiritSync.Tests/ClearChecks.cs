using System.Text.Json;

static class ClearChecks
{
    private static FileStream LockFixture(string path)
    {
        // Windows can briefly scan a newly written WAV. Retry only the fixture's
        // lock acquisition for ERROR_SHARING_VIOLATION, never the clear operation.
        for (var attempt = 0; ; attempt++)
        {
            try { return File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None); }
            catch (IOException e) when (e.HResult == unchecked((int)0x80070020) && attempt < 10)
            {
                Thread.Sleep(25);
            }
        }
    }

    public static void Run(Action<bool, string> check)
    {
        var work = Directory.CreateTempSubdirectory("spirit-clear-");
        try
        {
            var audio = Path.Combine(work.FullName, "CustomAudio");
            var root = Path.Combine(audio, "Spotify");
            var index = Path.Combine(root, NativeLibrary.Manifest);
            var previous = Path.Combine(audio, ".spotify-previous");
            var list = new ImportPlaylist("spotify:playlist:example", "Saved playlist",
                [new("Example track", "Artist", "spotify:track:one", 2000)]);
            LibraryBuilder.Result Clear() => LibraryBuilder.Publish(audio, [], clear: true);
            static bool Blocked(Func<LibraryBuilder.Result> action)
            {
                try { action(); return false; }
                catch (Exception e) when (e is InvalidDataException or IOException or UnauthorizedAccessException) { return true; }
            }

            check(!Clear().Changed && !Directory.Exists(audio),
                "Disconnect without a generated library creates no files");
            Directory.CreateDirectory(root);
            check(!Clear().Changed && !Directory.EnumerateFileSystemEntries(root).Any(),
                "Disconnect never seeds an empty folder");
            var personal = Path.Combine(audio, "My recording.wav");
            File.WriteAllText(personal, "personal");
            LibraryBuilder.Publish(audio, [list]);
            var row = NativeLibrary.Load(root)!.Rows().Single();
            var wav = Path.Combine(root, row.RelativePath);
            var manifest = File.ReadAllBytes(index);
            check(!LibraryBuilder.Publish(audio, []).Changed && File.Exists(wav),
                "An ordinary offline sync preserves generated metadata");
            check(Blocked(() => LibraryBuilder.Publish(audio, [list], clear: true)) && File.Exists(wav),
                "A sign-out command with a playlist payload is rejected");
            var unknown = Path.Combine(root, row.Playlist.Folder, "Personal.wav");
            File.WriteAllText(unknown, "recording");
            check(Blocked(Clear) && File.ReadAllText(unknown) == "recording" && File.ReadAllBytes(index).SequenceEqual(manifest),
                "An unfamiliar file blocks sign-out cleanup and leaves the entire mirror intact");
            File.Delete(unknown);
            var original = File.ReadAllBytes(wav);
            var recording = original.ToArray();
            recording[^1] = 8;
            File.WriteAllBytes(wav, recording);
            check(Blocked(Clear) && File.ReadAllBytes(wav).SequenceEqual(recording),
                "A same-size recording survives sign-out");
            File.Delete(wav);
            check(Blocked(Clear) && File.Exists(index), "Disconnect does not treat a partial library as verified");
            File.WriteAllBytes(wav, original);
            File.WriteAllText(index, "{}");
            check(Blocked(Clear) && File.ReadAllText(index) == "{}" && File.Exists(wav),
                "Damaged or unfamiliar manifests are preserved on disconnect");
            File.WriteAllBytes(index, manifest);
            if (row.Playlist.Cover is { } cover)
            {
                var picture = Path.Combine(root, row.Playlist.Folder, cover.File);
                var art = File.ReadAllBytes(picture);
                File.WriteAllText(picture, "personal");
                check(Blocked(Clear) && File.ReadAllText(picture) == "personal",
                    "A changed picture survives sign-out");
                File.WriteAllBytes(picture, art);
            }
            using (LockFixture(wav))
                check(Blocked(Clear) && File.Exists(wav), "Disconnect reports a locked recording for a later retry");
            check(Clear() is { Changed: true, Generic: true, Tracks: 12 } && !File.Exists(index) &&
                !Directory.Exists(previous) && !Directory.Exists(Path.Combine(root, row.Playlist.Folder)) &&
                Directory.GetFiles(root, "*", SearchOption.AllDirectories).Length == 12 && File.ReadAllText(personal) == "personal",
                "Sign-out removes only verified generated names and artwork and leaves twelve anonymous slots");
            check(Clear() is { Changed: false, Generic: true }, "Repeating sign-out leaves verified offline slots alone");
            var stale = Directory.CreateDirectory(Path.Combine(audio, ".sync-" + Guid.NewGuid().ToString("N")));
            var unrelated = Path.Combine(stale.FullName, "personal.txt");
            File.WriteAllText(unrelated, "preserve");
            check(Blocked(Clear) && File.ReadAllText(unrelated) == "preserve",
                "An interrupted staging folder is reported without deleting unverified files");
            File.Delete(unrelated);
            stale.Delete();
            var slot = Path.Combine(root, "Spotify", "Spotify 01.wav");
            using (var edit = File.OpenWrite(slot)) { edit.Position = 50; edit.WriteByte(1); }
            check(Blocked(Clear) && File.Exists(slot), "A modified generic recording triggers a cleanup warning");

            audio = Path.Combine(work.FullName, "LegacyAudio");
            var folder = Directory.CreateDirectory(Path.Combine(audio, "Spotify", "Old pin")).FullName;
            var legacy = new { file = "Old.wav", title = "Old", artist = "Artist", uri = "spotify:track:old", durationMs = 1000 };
            File.WriteAllText(Path.Combine(folder, NativeLibrary.Manifest), JsonSerializer.Serialize(
                new { version = 1, name = "Old pin", source = "spotify:playlist:old", tracks = new[] { legacy } }));
            check(Blocked(Clear) && Directory.Exists(folder), "A partial legacy mirror is preserved on disconnect");
            SilentWav.Write(Path.Combine(folder, legacy.file), 8000);
            check(Clear() is { Changed: true, Generic: true } && !Directory.Exists(folder),
                "A complete legacy mirror can be cleared on explicit disconnect");
        }
        finally { work.Delete(recursive: true); }
    }
}
