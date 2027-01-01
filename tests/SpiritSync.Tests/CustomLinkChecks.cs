using System.Text.Json;

static class CustomLinkChecks
{
    public static void Run(string work, byte[] empty, Action<bool, string> check)
    {
        const string key = CustomMusicSave.StatusPathVariable;
        var audio = Path.Combine(work, "日本語", "CustomAudio");
        var root = Directory.CreateDirectory(Path.Combine(audio, "Spotify")).FullName;
        var alternate = Path.Combine(work, "Alternate Profile");
        var option = $"-UserDir={alternate}";
        var profile = GameProfile.Resolve(LauncherOptions.Parse([option]), runtimeInstalled: true)!;
        var save = Path.Combine(alternate, "Saved", "SaveGames", "SCLS_CustomMusic.sav");
        check(profile is { Alternate: true, CanWatch: true } && profile.CustomSave == save &&
            profile.MusicSave == Path.Combine(alternate, "Saved", "SaveGames", "SCLS_MusicPlayer.sav"),
            "The alternate profile supplies both watcher saves and never enables seeding");
        var standard = profile with { Alternate = false };
        check(GameProfile.WatchArgument(standard) == null &&
            GameProfile.WatchArgument(profile) == $"--music-save={profile.MusicSave}" &&
            GameProfile.WatchArgument(null) == "--menu-only",
            "The default watcher, alternate watcher and menu-only fallback have distinct launch arguments");
        var isolated = LauncherOptions.Parse(["--spirit-sync-no-runtime-patch", $"-uSeRdIr=\"{alternate}\""]);
        check(GameProfile.Resolve(isolated, runtimeInstalled: false) == profile,
            "A quoted alternate profile permits a read-only status without the watcher");
        var env = new Dictionary<string, string?> { [key] = "inherited" };
        GameProfile.ConfigureBridge(env, profile);
        check(env[key] == save, "An inherited status hint cannot redirect the launcher");
        GameProfile.ConfigureBridge(env, GameProfile.Resolve(
            LauncherOptions.Parse(["--spirit-sync-no-runtime-patch"]), runtimeInstalled: true));
        check(!env.ContainsKey(key), "An isolated launch without a profile discards inherited hints");
        foreach (var (reason, invalid) in new (string, string[])[]
        {
            ("Incomplete", ["-UserDir"]), ("Empty", ["-UserDir="]), ("Relative", ["-UserDir=relative"]),
            ("UNC", [@"-UserDir=\\host\share"]), ("Device", [@"-UserDir=\\?\C:\Profile"]), ("Duplicate", [option, option])
        })
            check(GameProfile.Resolve(LauncherOptions.Parse(invalid), true) == null,
                $"{reason} profile arguments cannot fall back to the default save");

        var before = Environment.GetEnvironmentVariable(key);
        var result = new LibraryBuilder.Result(false, 1, 12, true);
        JsonElement Reply(bool clear = false) => JsonSerializer.SerializeToElement(
            LibraryBuilder.WriterReply(result, audio, clear), NativeLibrary.Json);
        bool Linked() => Reply().GetProperty("customFolderLinked").GetBoolean();
        try
        {
            Environment.SetEnvironmentVariable(key, null);
            check(!Reply().TryGetProperty("customFolderLinked", out _), "A standalone writer omits profile status");
            Environment.SetEnvironmentVariable(key, save);
            check(!Reply(clear: true).TryGetProperty("customFolderLinked", out _), "Sign-out omits profile status");
            check(!Linked() && !Directory.Exists(alternate), "A missing profile needs help without creating a save");
            Directory.CreateDirectory(Path.GetDirectoryName(save)!);
            File.WriteAllBytes(save, empty);
            bool Unchanged() => File.ReadAllBytes(save).SequenceEqual(empty) &&
                Directory.GetFiles(Path.GetDirectoryName(save)!).Length == 1;
            check(!profile.SeedDefault(root) && Unchanged(), "An alternate profile never accepts automatic seeding");
            var correct = CustomMusicSave.ReplaceAddress(empty, root)!;
            var broken = correct.ToArray();
            broken[0] = 0;
            foreach (var (reason, invalid) in new (string, byte[])[]
            {
                ("Empty", empty), ("Invalid header", broken), ("Truncated", correct[..^1]),
                ("Oversized", [..correct[..^9], ..new byte[1024 * 1024], ..correct[^9..]]),
                ("Personal", CustomMusicSave.ReplaceAddress(empty, Path.Combine(work, "Personal"))!),
                ("Single playlist", CustomMusicSave.ReplaceAddress(empty, Path.Combine(root, "Single playlist"))!)
            })
            {
                File.WriteAllBytes(save, invalid);
                check(!Linked() && File.ReadAllBytes(save).SequenceEqual(invalid),
                    $"{reason} Custom settings require help and remain untouched");
                if (reason is "Invalid header" or "Truncated" or "Oversized")
                    check(!CustomMusicSave.Seed(save, root) && !File.Exists(save + ".spirit-sync.bak")
                        && File.ReadAllBytes(save).SequenceEqual(invalid),
                        $"{reason} Custom settings cannot be seeded or backed up");
            }
            File.WriteAllBytes(save, correct);
            check(Linked() && Reply().EnumerateObject().All(p => p.Value.ValueKind != JsonValueKind.String)
                && File.ReadAllBytes(save).SequenceEqual(correct) && Directory.GetFiles(Path.GetDirectoryName(save)!).Length == 1,
                "A Unicode Custom root reports a boolean without sharing a path, writing a save or creating a backup");
            var other = Path.Combine(work, "unrelated.sav");
            File.WriteAllBytes(other, correct);
            Environment.SetEnvironmentVariable(key, other);
            check(!Linked(), "A status hint cannot target an unrelated file");
            var link = Path.Combine(work, "linked-profile");
            try { Directory.CreateSymbolicLink(link, alternate); }
            catch (UnauthorizedAccessException) { return; } // Windows can restrict symlink creation.
            catch (IOException ex) when (ex.HResult == unchecked((int)0x80070522)) { return; }
            try
            {
                var redirected = new GameProfile(Path.Combine(link, "Saved"), Alternate: false);
                Environment.SetEnvironmentVariable(key, redirected.CustomSave);
                check(!Linked(), "A linked profile cannot redirect a Custom save read");
                GameProfile.ConfigureBridge(env, redirected);
                check(!env.ContainsKey(key), "The bridge never watches metadata through a redirected profile");
                File.WriteAllBytes(save, empty);
                check(GameProfile.WatchArgument(redirected) == "--menu-only" &&
                    !CustomMusicSave.Seed(redirected.CustomSave, root) && Unchanged(),
                    "A link above the save keeps the menu and prevents seeding or creating a backup");
                var linkedRoot = Path.Combine(link, "CustomAudio", "Spotify");
                var realRoot = Path.Combine(alternate, "CustomAudio", "Spotify");
                check(!standard.SeedDefault(linkedRoot) && !Directory.Exists(realRoot) && Unchanged(),
                    "No Spotify folder is created through a linked parent");
                Directory.CreateDirectory(realRoot);
                check(!CustomMusicSave.Seed(save, linkedRoot) && Unchanged(),
                    "An existing Spotify folder under a linked parent cannot be seeded");
                var logs = Path.Combine(profile.Saved, "Logs");
                Directory.CreateSymbolicLink(logs, audio);
                try
                {
                    check(GameProfile.WatchArgument(standard) == "--menu-only" &&
                        GameProfile.WatchArgument(profile) == "--menu-only",
                        "Linked logs allow only the menu on both default and alternate profiles");
                }
                finally { Directory.Delete(logs); }
            }
            finally { Directory.Delete(link); }
            check(standard.SeedDefault(root) && CustomMusicSave.IsLinked(save, root) &&
                File.ReadAllBytes(save + ".spirit-sync.bak").SequenceEqual(empty),
                "A safe default profile still links and backs up the original save");
        }
        finally { Environment.SetEnvironmentVariable(key, before); }
    }
}
