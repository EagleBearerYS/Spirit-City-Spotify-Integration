using System.Diagnostics;
using System.Runtime.InteropServices;

internal sealed class InstallerConsole(
    TextReader input, TextWriter output, TextWriter error,
    Func<string, bool> fileExists, Func<string, List<string>, int> execute)
{
    [DllImport("kernel32.dll")]
    private static extern uint GetConsoleProcessList([Out] uint[] processes, uint size);

    // Only an interactive, dedicated console opened without arguments should wait for input.
    // Existing terminals, redirected calls and unattended tests return immediately.
    private static bool OwnConsole(string[] args) =>
        args.Length == 0 && OperatingSystem.IsWindows() && Environment.UserInteractive &&
        !Console.IsInputRedirected && !Console.IsOutputRedirected && !Console.IsErrorRedirected &&
        GetConsoleProcessList(new uint[2], 2) == 1;

    public static int Run(string[] args, bool uninstall) =>
        new InstallerConsole(Console.In, Console.Out, Console.Error, File.Exists, RunScript)
            .Run(args, uninstall, OwnConsole(args));

    internal int Run(string[] args, bool uninstall, bool dedicatedConsole)
    {
        var interactive = dedicatedConsole && args.Length == 0;
        var pause = interactive;
        var tool = uninstall ? "SpiritSyncUninstaller.exe" : "SpiritSyncInstaller.exe";
        var script = uninstall ? "uninstall-spirit-sync-launcher.ps1" : "install-spirit-sync-launcher.ps1";
        var operation = uninstall ? "uninstall" : "install";
        var usage = $"{tool} [--game-root <folder> | --steam-root <folder>] " +
            (uninstall ? "[--keep-files]" : "[--no-exe-replace]") + " [--non-interactive]";

        try
        {
            var options = new List<string>();
            // Preserve the existing command-line default. A double-click must
            // explicitly opt in before the removal switch can reach PowerShell.
            var remove = uninstall && !interactive;
            for (var i = 0; i < args.Length; i++)
            {
                switch (args[i].ToLowerInvariant())
                {
                    case "--help" or "-?":
                        output.WriteLine(usage);
                        return 0;
                    case "--non-interactive": break;
                    case "--game-root" or "-gameroot":
                        options.Add("-GameRoot");
                        options.Add(Folder(args, ++i));
                        break;
                    case "--steam-root" or "-steamroot":
                        options.Add("-SteamRoot");
                        options.Add(Folder(args, ++i));
                        break;
                    case "--keep-files" when uninstall: remove = false; break;
                    case "--no-exe-replace" or "-noexereplace" when !uninstall: options.Add("-NoExeReplace"); break;
                    case "-skipnodemodules" when !uninstall: options.Add("-SkipNodeModules"); break;
                    case "-bridgesource" when !uninstall:
                        options.Add("-BridgeSource");
                        options.Add(Folder(args, ++i));
                        break;
                    default: throw new ArgumentException("Unknown option: " + args[i]);
                }
            }
            var path = Path.Combine(AppContext.BaseDirectory, "scripts", script);
            if (!fileExists(path) || !fileExists(Path.Combine(AppContext.BaseDirectory, "scripts", "spirit-sync-install-common.ps1")))
            {
                if (interactive)
                {
                    error.WriteLine("Setup files are missing. Extract the entire Spirit Sync ZIP.");
                    error.WriteLine($"Run {tool} from the extracted folder.");
                }
                else error.WriteLine($"Extract the entire Spirit Sync ZIP, then run {tool} from the extracted folder.");
                return 1;
            }

            output.WriteLine(uninstall ? "Spirit Sync uninstaller" : "Spirit Sync installer");
            if (interactive)
            {
                output.WriteLine();
                if (uninstall)
                {
                    var choice = AskUninstall();
                    if (choice == Choice.Cancel)
                    {
                        pause = false;
                        output.WriteLine("Cancelled. No changes were made.");
                        return 0;
                    }
                    remove = choice == Choice.Remove;
                    output.WriteLine(remove
                        ? "Restoring the Steam launcher and checking files for removal..."
                        : "Restoring the Steam launcher and keeping Spirit Sync files...");
                }
                else
                {
                    output.WriteLine("Updates keep your sign-in, settings and pinned playlists.");
                    output.WriteLine("Keep this window open while setup checks and copies files.");
                    output.WriteLine("Looking for Spirit City in your Steam libraries...");
                }
            }
            if (remove) options.Add("-RemoveSpiritSyncFiles");

            var code = execute(path, options);
            // Code 2 means game discovery stopped before any changes. Retry
            // with exactly one explicit location and the original choice.
            while (code == 2 && interactive)
            {
                var folder = AskGameFolder();
                if (folder == null)
                {
                    pause = false;
                    output.WriteLine("Cancelled. No changes were made.");
                    return 2;
                }
                code = execute(path, [.. options, "-GameRoot", folder]);
            }
            if (code != 0)
            {
                error.WriteLine($"Spirit Sync could not {operation}. See the message above.");
                if (interactive) RetryAdvice();
                else if (code == 2) error.WriteLine(usage);
            }
            else if (interactive) NextSteps(uninstall, remove);
            return code;
        }
        catch (Exception ex)
        {
            error.WriteLine($"Spirit Sync could not {operation}. {ex.Message}");
            if (interactive) RetryAdvice();
            else if (ex is ArgumentException) error.WriteLine(usage);
            return 1;
        }
        finally
        {
            if (pause)
            {
                output.WriteLine();
                output.Write("Press Enter to close.");
                ReadLine();
            }
        }
    }

    private enum Choice { Cancel, Keep, Remove }

    private string? ReadLine()
    {
        try { return input.ReadLine(); }
        catch (IOException) { return null; } // Treat a closed console like an end of input.
    }

    private string? ReadAnswer()
    {
        output.Write("> ");
        var value = ReadLine()?.Trim();
        if (string.IsNullOrEmpty(value) || value.Equals("c", StringComparison.OrdinalIgnoreCase) ||
            value.Equals("cancel", StringComparison.OrdinalIgnoreCase)) return null;
        return value;
    }

    private Choice AskUninstall()
    {
        output.WriteLine("Close Spirit City before choosing an option.");
        output.WriteLine("Both options restore Spirit City's Steam launcher.");
        output.WriteLine("Your own music, unrelated files and Spotify library stay in place.");
        output.WriteLine();
        output.WriteLine("  1  Restore the launcher only");
        output.WriteLine("     Keep Spirit Sync files, sign-in, pinned playlists and settings.");
        output.WriteLine();
        output.WriteLine("  2  Remove Spirit Sync");
        output.WriteLine("     Delete the app, generated files, local sign-in and playlist pins.");
        output.WriteLine("     Delete only the settings created by setup.");
        output.WriteLine();
        while (true)
        {
            output.WriteLine("Type 1 or 2, or press Enter to cancel without changes.");
            switch (ReadAnswer())
            {
                case null: return Choice.Cancel;
                case "1": return Choice.Keep;
                case "2": return Choice.Remove;
                default: output.WriteLine("That choice was not recognized."); break;
            }
        }
    }

    private string? AskGameFolder()
    {
        output.WriteLine();
        output.WriteLine("In Steam, right-click Spirit City and choose Manage > Browse local files.");
        output.WriteLine("Paste the folder path or the full path to SpiritCity.exe.");
        output.WriteLine("Press Enter to cancel without changes.");
        while (ReadAnswer() is { } answer)
        {
            var path = answer.Length >= 2 && answer[0] == '"' && answer[^1] == '"' ? answer[1..^1] : answer;
            if (string.IsNullOrWhiteSpace(path)) return null;
            if (!Path.IsPathFullyQualified(path) || path.Contains('"') || path.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
            {
                output.WriteLine("Paste a full path from File Explorer or press Enter to cancel.");
                continue;
            }
            path = Path.GetFullPath(path);
            if (Path.GetFileName(path).Equals("SpiritCity.exe", StringComparison.OrdinalIgnoreCase) && fileExists(path))
                return Path.GetDirectoryName(path);
            return path;
        }
        return null;
    }

    private void RetryAdvice()
    {
        error.WriteLine("Close Spirit City and let Steam finish any updates before retrying.");
        error.WriteLine("See Troubleshooting in README.md if the problem continues.");
    }

    private void NextSteps(bool uninstall, bool remove)
    {
        output.WriteLine();
        if (uninstall)
        {
            output.WriteLine("Steam launch options are under Spirit City > Properties > General.");
            if (!remove) output.WriteLine("Run SpiritSyncInstaller.exe to use your saved settings again.");
            return;
        }
        output.WriteLine("Next steps");
        output.WriteLine("  1. Open Spotify Desktop and start Spirit City from Steam.");
        output.WriteLine("  2. Open Music > Web Music Player > External > Spirit Sync.");
        output.WriteLine("     Sign in with Spotify in your browser. See README.md for connection help.");
        output.WriteLine("  3. Use Music > Custom for playlists and the game's music controls.");
    }

    private static string Folder(string[] args, int index)
    {
        if (index >= args.Length || string.IsNullOrWhiteSpace(args[index]) || args[index].StartsWith('-'))
            throw new ArgumentException("Supply a folder after " + args[index - 1] + ".");
        return Path.GetFullPath(args[index]);
    }

    private static int RunScript(string script, List<string> options)
    {
        var shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0");
        var info = new ProcessStartInfo
        {
            FileName = Path.Combine(shell, "powershell.exe"),
            WorkingDirectory = AppContext.BaseDirectory,
            UseShellExecute = false
        };
        // A PowerShell 7 parent can otherwise make Windows PowerShell load incompatible modules.
        info.Environment["PSModulePath"] = Path.Combine(shell, "Modules");
        foreach (var option in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-FromConsole" })
            info.ArgumentList.Add(option);
        foreach (var option in options) info.ArgumentList.Add(option);
        using var process = Process.Start(info) ?? throw new InvalidOperationException("Could not start Windows PowerShell.");
        process.WaitForExit();
        return process.ExitCode;
    }
}
