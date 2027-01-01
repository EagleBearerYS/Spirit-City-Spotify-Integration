static class LaunchConfig
{
    internal static int ReadPort(string envPath)
    {
        return int.TryParse(ReadEnvValue(envPath, "PORT"), out var port) && port is > 0 and <= 65535
            ? port
            : 8012;
    }

    internal static string ReadInGameUrl(string envPath, string bridgeBaseUrl)
    {
        var value =
            ReadEnvValue(envPath, "SPIRIT_SYNC_EXTERNAL_URL")
            ?? ReadEnvValue(envPath, "SpiritSyncExternalUrl")
            ?? ReadEnvValue(envPath, "SPIRIT_SYNC_INGAME_URL")
            ?? ReadEnvValue(envPath, "SpiritSyncInGameUrl");

        if (string.IsNullOrWhiteSpace(value))
        {
            return $"{bridgeBaseUrl}/spirit-sync";
        }

        if (value.StartsWith("/", StringComparison.Ordinal))
        {
            return $"{bridgeBaseUrl}{value}";
        }

        return Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https"
            ? uri.ToString()
            : $"{bridgeBaseUrl}/spirit-sync";
    }

    static string? ReadEnvValue(string envPath, string name)
    {
        if (!File.Exists(envPath))
        {
            return null;
        }

        foreach (var line in File.ReadAllLines(envPath))
        {
            var trimmed = line.Trim();
            if (trimmed.StartsWith('#') || !trimmed.Contains('='))
            {
                continue;
            }

            var parts = trimmed.Split('=', 2);
            if (parts[0].Trim().Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return parts[1].Trim().Trim('"');
            }
        }

        return null;
    }

    internal static string? FindNode(string bridgeRoot)
    {
        var localNode = Path.Combine(bridgeRoot, "node.exe");
        if (File.Exists(localNode))
        {
            return localNode;
        }

        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var directory in path.Split(Path.PathSeparator))
        {
            if (string.IsNullOrWhiteSpace(directory))
            {
                continue;
            }

            var candidate = Path.Combine(directory.Trim(), "node.exe");
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }

        return null;
    }
}

// Unreal's explicit -UserDir is read-only. A malformed or ambiguous override
// must never select the default profile for either seeding or watching.
sealed record GameProfile(string Saved, bool Alternate)
{
    internal string CustomSave => Path.Combine(Saved, "SaveGames", CustomMusicSave.FileName);
    internal string MusicSave => Path.Combine(Saved, "SaveGames", "SCLS_MusicPlayer.sav");

    internal static GameProfile? Resolve(LauncherOptions options, bool runtimeInstalled)
    {
        string? alternate = null;
        foreach (var arg in options.GameArgs)
        {
            var option = arg.Trim().Trim('"').TrimStart('-', '/');
            var equals = option.IndexOf('=');
            var name = equals < 0 ? option : option[..equals];
            if (!name.Trim().Equals("UserDir", StringComparison.OrdinalIgnoreCase)) continue;
            if (alternate != null || equals < 0) return null;
            alternate = option[(equals + 1)..].Trim().Trim('"');
        }
        if (alternate != null)
        {
            if (!CustomMusicSave.IsLocalPath(alternate)) return null;
            return new(Path.Combine(Path.GetFullPath(alternate), "Saved"), Alternate: true);
        }
        if (!runtimeInstalled || options.NoRuntimePatch) return null;
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return string.IsNullOrEmpty(local) ? null : new(Path.Combine(local, "SpiritCity", "Saved"), Alternate: false);
    }

    internal bool CanWatch => CustomMusicSave.IsLocalPath(CustomSave) &&
        CustomMusicSave.IsLocalPath(MusicSave) && CustomMusicSave.IsLocalPath(Path.Combine(Saved, "Logs", "SpiritCity.log"));

    // The watcher derives Custom and Logs from the music save directory.
    internal static string? WatchArgument(GameProfile? profile) =>
        profile is not { CanWatch: true } ? "--menu-only" :
        profile.Alternate ? $"--music-save={profile.MusicSave}" : null;

    internal bool SeedDefault(string proxy)
    {
        // Validate existing ancestors before even creating a missing Spotify folder.
        if (Alternate || !CustomMusicSave.IsLocalPath(proxy)) return false;
        if (!Directory.Exists(Path.Combine(Path.GetDirectoryName(proxy)!, ".spotify-previous")))
            Directory.CreateDirectory(proxy);
        return CustomMusicSave.Seed(CustomSave, proxy);
    }

    internal static void ConfigureBridge(IDictionary<string, string?> environment, GameProfile? profile)
    {
        if (profile != null && CustomMusicSave.IsLocalPath(profile.CustomSave))
            environment[CustomMusicSave.StatusPathVariable] = profile.CustomSave;
        else environment.Remove(CustomMusicSave.StatusPathVariable);
    }
}

sealed record LauncherOptions(
    string? GameRoot,
    string? BridgeRoot,
    int CefDebugPort,
    bool NoCefWatch,
    bool NoRuntimePatch,
    bool SkipAuthWait,
    IReadOnlyList<string> GameArgs
)
{
    public static LauncherOptions Parse(string[] args)
    {
        string? gameRoot = null;
        string? bridgeRoot = null;
        var cefDebugPort = 0;
        var noCefWatch = false;
        var noRuntimePatch = false;
        var skipAuthWait = false;
        var gameArgs = new List<string>();

        var steam = false;
        foreach (var arg in args)
        {
            if (arg.Equals("--spirit-sync-steam", StringComparison.OrdinalIgnoreCase))
            {
                steam = true;
            }
            else if (steam && Path.GetFileName(arg).Equals("SpiritCity.exe", StringComparison.OrdinalIgnoreCase))
            {
                // Steam expands %command% to the bootstrapper. Start the shipping process directly
                // so the controller watches the game PID, independent of launcher replacement.
                steam = false;
            }
            else if (arg.StartsWith("--spirit-sync-game-root=", StringComparison.OrdinalIgnoreCase))
            {
                gameRoot = arg["--spirit-sync-game-root=".Length..];
            }
            else if (arg.StartsWith("--spirit-sync-bridge-root=", StringComparison.OrdinalIgnoreCase))
            {
                bridgeRoot = arg["--spirit-sync-bridge-root=".Length..];
            }
            else if (
                arg.StartsWith("--spirit-sync-cef-port=", StringComparison.OrdinalIgnoreCase)
                && int.TryParse(arg["--spirit-sync-cef-port=".Length..], out var parsedPort)
            )
            {
                cefDebugPort = parsedPort;
            }
            else if (arg.Equals("--spirit-sync-no-cef-watch", StringComparison.OrdinalIgnoreCase))
            {
                noCefWatch = true;
            }
            else if (arg.Equals("--spirit-sync-no-runtime-patch", StringComparison.OrdinalIgnoreCase))
            {
                noRuntimePatch = true;
            }
            else if (arg.Equals("--spirit-sync-skip-auth-wait", StringComparison.OrdinalIgnoreCase))
            {
                skipAuthWait = true;
            }
            else
            {
                gameArgs.Add(arg);
            }
        }

        return new LauncherOptions(
            gameRoot,
            bridgeRoot,
            cefDebugPort,
            noCefWatch,
            noRuntimePatch,
            skipAuthWait,
            gameArgs
        );
    }
}
