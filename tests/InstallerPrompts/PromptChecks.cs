// Simulate the dedicated console, package files and script exit codes. This
// suite cannot invoke PowerShell, install files or discover a real Steam game.
var passed = 0;
const string remove = "-RemoveSpiritSyncFiles";
var game = Path.GetFullPath("Test library [A]");
var other = Path.GetFullPath("Test library [B]");

void Check(bool condition, string description)
{
    if (!condition) throw new InvalidOperationException("Failed: " + description);
    Console.WriteLine("PASS " + description);
    passed++;
}

static Result Simulate(string answer = "", bool uninstall = true, bool dedicated = true,
    string[]? flags = null, int[]? exits = null, bool missing = false, bool failStart = false)
{
    using var input = new TestInput(answer);
    using var output = new StringWriter();
    using var error = new StringWriter();
    var calls = new List<Call>();
    int Execute(string script, List<string> options)
    {
        calls.Add(new(Path.GetFileName(script), [.. options], input.Reads, output.ToString()));
        if (failStart) throw new InvalidOperationException("PowerShell did not start.");
        return exits == null ? 0 : exits[calls.Count - 1];
    }
    var app = new InstallerConsole(input, output, error, _ => !missing, Execute);
    var code = app.Run(flags ?? [], uninstall, dedicated);
    return new(code, input.Reads, calls, output.ToString(), error.ToString());
}

foreach (var (label, answer) in new[] {
    ("Enter", "\n"), ("whitespace", "  \t\n"), ("end of input", ""), ("cancel", "CaNcEl\n"),
    ("invalid input then Enter", "no\n\n"), ("an unrecognized number", "3\n"),
    ("multiple numbers", "1 2\n"), ("a switch", "--keep-files\n") })
{
    var cancelled = Simulate(answer);
    Check(cancelled.Exit == 0 && cancelled.Calls.Count == 0 && cancelled.Text.Contains("No changes") &&
        !cancelled.Text.Contains("Press Enter to close"), label + " does not run an uninstall script");
}

var keep = Simulate("1\n\n");
var prompt = keep.Calls.Single().TextAtStart;
Check(keep.Exit == 0 && keep.Reads == 2 && keep.Calls.Single().ReadsAtStart == 1 &&
    keep.Calls.Single().Script == "uninstall-spirit-sync-launcher.ps1" &&
    keep.Calls.Single().Options.Length == 0 && keep.Text.Contains("saved settings again"),
    "Option 1 restores only the launcher and waits at the end");
Check(new[] { "Restore the launcher only", "Remove Spirit Sync", "sign-in", "pins",
    "settings created by setup", "unrelated files", "Enter to cancel" }.All(prompt.Contains),
    "Consequences and cancellation are visible before the script starts");
var full = Simulate(" 2 \n\n");
Check(full.Exit == 0 && full.Calls.Single().Options.SequenceEqual([remove]) &&
    full.Calls.Single().ReadsAtStart == 1 && !full.Text.Contains("saved settings again"),
    "Only explicit option 2 requests complete removal");
var corrected = Simulate("12\n1\n\n");
Check(corrected.Text.Contains("not recognized") && corrected.Calls.Single().ReadsAtStart == 2 &&
    corrected.Calls.Single().Options.Length == 0, "Invalid choices can be corrected safely");

var setup = Simulate("\n", uninstall: false);
Check(setup.Exit == 0 && setup.Reads == 1 && setup.Calls.Single().ReadsAtStart == 0 &&
    setup.Calls.Single().Script == "install-spirit-sync-launcher.ps1" &&
    setup.Calls.Single().TextAtStart.Contains("Looking for Spirit City") &&
    setup.Text.Contains("Spotify Desktop") && setup.Text.Contains("External > Spirit Sync") &&
    setup.Text.Contains("Sign in with Spotify") && !setup.Text.Contains("Client ID") && setup.Text.Contains("Music > Custom"),
    "First install starts without a question and gives in-game next steps");
Check(new[] { setup, keep, full, corrected }.All(r => r.Text.Split('\n').All(line => line.TrimEnd('\r').Length < 80)),
    "Installer and uninstaller prompts fit an 80-column console");

var exe = Path.Combine(game, "SpiritCity.exe");
var retry = Simulate($"2\nrelative\n{game}\"\n\"{exe}\"\n{other}\n\n", exits: [2, 2, 0]);
Check(retry.Exit == 0 && retry.Calls.Count == 3 && retry.Text.Contains("Browse local files") &&
    retry.Text.Contains("full path from File Explorer") &&
    retry.Calls[0].Options.SequenceEqual([remove]) &&
    retry.Calls[1].Options.SequenceEqual([remove, "-GameRoot", game]) &&
    retry.Calls[2].Options.SequenceEqual([remove, "-GameRoot", other]),
    "Folder discovery accepts a quoted EXE and never accumulates old destinations");
var keepRetry = Simulate($"1\n\"{game}\"\n\n", exits: [2, 0]);
Check(keepRetry.Exit == 0 && keepRetry.Calls.Last().Options.SequenceEqual(["-GameRoot", game]),
    "Manual game location preserves the restore-only choice");
var stop = Simulate("2\n\n", exits: [2]);
Check(stop.Exit == 2 && stop.Reads == 2 && stop.Calls.Count == 1 && stop.Text.Contains("No changes"),
    "A failed discovery can be cancelled without retrying");
var failure = Simulate("\n", uninstall: false, exits: [1]);
Check(failure.Exit == 1 && failure.Reads == 1 && failure.Error.Contains("Troubleshooting") &&
    failure.Text.Contains("Press Enter to close") && !failure.Text.Contains("Next steps"),
    "Installation errors remain visible and never show success steps");
var missing = Simulate(missing: true);
Check(missing.Exit == 1 && missing.Calls.Count == 0 && missing.Error.Contains("Extract the entire") &&
    missing.Text.Contains("Press Enter to close"), "Missing package files explain how to extract the ZIP");
var start = Simulate("1\n\n", failStart: true);
Check(start.Exit == 1 && start.Error.Contains("PowerShell did not start") &&
    start.Error.Contains("before retrying"), "PowerShell start errors explain how to retry");

// A shared or redirected console never owns the user's keyboard. Supplying
// any arguments also keeps both executables in command-line mode.
var terminal = Simulate("1\n", dedicated: false);
Check(terminal.Reads == 0 && terminal.Calls.Single().Options.SequenceEqual([remove]),
    "Shared and redirected terminals retain the no-argument command-line behavior");
var unattended = Simulate("1\n", flags: ["--non-interactive"], exits: [2]);
Check(unattended.Exit == 2 && unattended.Reads == 0 && unattended.Calls.Single().Options.SequenceEqual([remove]) &&
    unattended.Error.Contains("--game-root"), "Unattended location errors return immediately with usage");
var cliKeep = Simulate("2\n", flags: ["--keep-files", "--game-root", game]);
Check(cliKeep.Exit == 0 && cliKeep.Reads == 0 && cliKeep.Calls.Single().Options.SequenceEqual(["-GameRoot", game]),
    "The keep-files argument suppresses removal and prompts");
var cliInstall = Simulate(uninstall: false, flags: ["--steam-root", game, "--no-exe-replace", "--non-interactive"]);
Check(cliInstall.Exit == 0 && cliInstall.Reads == 0 &&
    cliInstall.Calls.Single().Options.SequenceEqual(["-SteamRoot", game, "-NoExeReplace"]),
    "Explicit Steam roots and sidecar installation remain unattended");
var legacy = Simulate(uninstall: false, flags: ["-GameRoot", game, "-BridgeSource", other, "-SkipNodeModules", "-NoExeReplace"]);
Check(legacy.Exit == 0 && legacy.Reads == 0 && legacy.Calls.Single().Options.SequenceEqual(
    ["-GameRoot", game, "-BridgeSource", other, "-SkipNodeModules", "-NoExeReplace"]),
    "Existing PowerShell-style arguments retain their exact meaning");
var help = Simulate(flags: ["--help"]);
Check(help.Exit == 0 && help.Reads == 0 && help.Calls.Count == 0 && help.Text.Contains("--keep-files"),
    "Help is safe in an unattended session");
foreach (var flags in new string[][] { ["--unknown"], ["--game-root"], ["--no-exe-replace"] })
{
    var bad = Simulate(flags: flags);
    Check(bad.Exit == 1 && bad.Reads == 0 && bad.Calls.Count == 0, flags[0] + " cannot trigger unintended removal");
}
Console.WriteLine($"{passed} installer prompt checks passed.");

sealed record Call(string Script, string[] Options, int ReadsAtStart, string TextAtStart);
sealed record Result(int Exit, int Reads, List<Call> Calls, string Text, string Error);
sealed class TestInput(string text) : StringReader(text)
{
    public int Reads { get; private set; }
    public override string? ReadLine() =>
        ++Reads <= 10 ? base.ReadLine() : throw new InvalidOperationException("Unexpected input loop.");
}
