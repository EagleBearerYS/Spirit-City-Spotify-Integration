using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.Http.Json;
using static LaunchConfig;

var options = LauncherOptions.Parse(args);
var executableFolder = new DirectoryInfo(AppContext.BaseDirectory);
var besideBridge = executableFolder.Name.Equals("SpiritSync", StringComparison.OrdinalIgnoreCase);
var gameRoot = Path.GetFullPath(options.GameRoot ?? (besideBridge ? executableFolder.Parent!.FullName : executableFolder.FullName));
var bridgeRoot = Path.GetFullPath(options.BridgeRoot ?? Path.Combine(gameRoot, "SpiritSync"));
var proxy = Path.Combine(bridgeRoot, "CustomAudio", "Spotify");
var envPath = Path.Combine(gameRoot, "spirit-sync.env");
var shipping = Path.Combine(gameRoot, "SpiritCity", "Binaries", "Win64", "SpiritCity-Win64-Shipping.exe");
var runtime = Path.Combine(bridgeRoot, "SpiritCityRuntimePatch.exe");
var hasGame = GameIsRunning();
if (args.Contains("--spirit-sync-repair")) return Repair();
if (hasGame) return 0;

using var session = new CancellationTokenSource();
using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
{
    Timeout = TimeSpan.FromSeconds(10)
};
using var journal = SessionLog.Open(bridgeRoot);
Process? server = null;
Process? watcher = null;
var debugPort = 0;
string? bridgeUrl = null;
string? pendingBridge = null;
string? webUrl = null;
try
{
    // Only local readiness gates launch. Login, library updates and the optional web
    // player all run alongside the game. The game is started exactly once.
    try
    {
        StopOrphanedRuntimePatchers();
        var port = ReadPort(envPath);
        var endpoint = $"http://127.0.0.1:{port}";
        if (await StartBridgeAsync(endpoint, port)) bridgeUrl = endpoint;
        else
        {
            pendingBridge = endpoint;
            journal.Write("Bridge still starting. Retrying while the game loads.");
        }
        webUrl = ReadInGameUrl(envPath, endpoint);
        if (!options.NoCefWatch) debugPort = DebugPort(options.CefDebugPort);
        // Only seed a verified setup before launch. A late bridge must never
        // rewrite the game's Custom save while Spirit City may be using it.
        if (bridgeUrl != null && !options.NoRuntimePatch && File.Exists(runtime))
        {
            var save = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SpiritCity", "Saved", "SaveGames", "SCLS_CustomMusic.sav");
            if (!Directory.Exists(Path.Combine(bridgeRoot, "CustomAudio", ".spotify-previous")))
                Directory.CreateDirectory(proxy);
            journal.Write(CustomMusicSave.Seed(save, proxy)
                ? "Music > Custom is linked." : "Kept existing Custom settings. Use External or import the Spotify folder.");
        }
    }
    catch (Exception e) { journal.Write($"Setup unavailable ({e.GetType().Name}). Starting the game."); }

    if (bridgeUrl != null) _ = StartSessionAsync(bridgeUrl, session.Token);
    using var game = StartGame();
    journal.Write($"Game started (PID {game.Id}).");
    var gameExit = game.WaitForExitAsync();
    try
    {
        if (pendingBridge != null && await RetryBridgeAsync(pendingBridge, gameExit) && !game.HasExited)
        {
            bridgeUrl = pendingBridge;
            journal.Write("Bridge ready after game start.");
            _ = StartSessionAsync(bridgeUrl, session.Token);
        }
        if (bridgeUrl != null && webUrl != null && !game.HasExited)
        {
            var menu = new ExternalMenuRecovery(webUrl);
            if (!options.NoCefWatch && debugPort > 0)
                _ = ExternalMenu.RunAsync(http, webUrl, debugPort, menu, session.Token);
            if (!options.NoRuntimePatch && File.Exists(runtime) && File.Exists(shipping))
            {
                var info = Hidden(runtime);
                // Older patchers read only the duration. New ones follow this specific game until exit.
                foreach (var value in new[] { "watch", $"--pid={game.Id}", "--until-game-exit", "--duration-sec=43200",
                    $"--url={webUrl}", $"--bridge-url={bridgeUrl}", $"--spotify-proxy-folder={proxy}" })
                    info.ArgumentList.Add(value);
                watcher = journal.Start(info, "Native", line =>
                {
                    if (line.StartsWith("nativeSignal=", StringComparison.Ordinal))
                        menu.NativeSelection(Environment.TickCount64);
                });
            }
        }
    }
    catch (Exception e) { journal.Write($"Native integration unavailable ({e.GetType().Name})."); }
    await gameExit;
    journal.Write($"Game closed ({game.ExitCode}).");
    return game.ExitCode;
}
catch (Exception e)
{
    journal.Write($"Could not run Spirit City ({e.GetType().Name}).");
    return 1;
}
finally
{
    session.Cancel();
    StopOwned(watcher);
    StopOwned(server);
}

ProcessStartInfo Hidden(string exe) => new()
{
    FileName = exe, WorkingDirectory = bridgeRoot, UseShellExecute = false, CreateNoWindow = true
};

async Task<bool> StartBridgeAsync(string endpoint, int port)
{
    // A failed loopback connect on Windows can take seconds. First check whether the
    // port is even listening and only reuse a compatible Spirit Sync service.
    if (System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties()
        .GetActiveTcpListeners().Any(ep => ep.Port == port))
    {
        if (await HealthyAsync(endpoint))
        {
            journal.Write("Reusing a compatible bridge.");
            return true;
        }
        throw new IOException("Port is in use.");
    }
    var node = FindNode(bridgeRoot) ?? throw new FileNotFoundException("Install Node.js 22 or newer.");
    var js = Path.Combine(bridgeRoot, "dist", "server.js");
    if (!File.Exists(js)) throw new FileNotFoundException("Missing Spirit Sync bridge.");
    var info = Hidden(node);
    info.ArgumentList.Add(js);
    info.Environment["SPIRIT_CITY_INSTALL_DIR"] = gameRoot;
    info.Environment["SPIRIT_SYNC_ENV_PATH"] = envPath;
    info.Environment["TOKEN_STORE_PATH"] = Path.Combine(bridgeRoot, ".spotify-tokens.json");
    info.Environment["SPIRIT_SYNC_NATIVE_EXPORT_PATH"] = Path.Combine(bridgeRoot, ".spirit-sync-native-export.json");
    info.Environment["SPIRIT_SYNC_OWNER_PID"] = Environment.ProcessId.ToString();
    info.Environment["PORT"] = port.ToString();
    server = journal.Start(info, "Bridge");
    var watch = Stopwatch.StartNew();
    while (!server.HasExited && watch.ElapsedMilliseconds < 4000)
    {
        await Task.Delay(80);
        if (await HealthyAsync(endpoint)) return true;
    }
    if (server.HasExited) throw new IOException("Bridge stopped during startup.");
    return false;
}

async Task<bool> RetryBridgeAsync(string endpoint, Task gameExit)
{
    // This path is only for the child we just started. Never adopt an
    // unverified process that happens to acquire its port during startup.
    if (server == null) return false;
    var watch = Stopwatch.StartNew();
    while (!server.HasExited && watch.Elapsed < TimeSpan.FromSeconds(20))
    {
        if (await Task.WhenAny(gameExit, Task.Delay(250)) == gameExit || server.HasExited) return false;
        if (await HealthyAsync(endpoint)) return !gameExit.IsCompleted;
    }
    journal.Write("Bridge unavailable. Continuing without integration.");
    return false;
}

async Task<bool> HealthyAsync(string endpoint)
{
    using var timeout = new CancellationTokenSource(300);
    try
    {
        var health = await http.GetFromJsonAsync<BridgeHealth>($"{endpoint}/api/health", timeout.Token);
        return health is { Service: "spirit-sync", Protocol: 2 }
            && (server is null || (!server.HasExited && health.Pid == server.Id))
            && (health.Native || options.NoRuntimePatch || !File.Exists(runtime));
    }
    catch { return false; }
}

async Task StartSessionAsync(string endpoint, CancellationToken token)
{
    try
    {
        using var reply = await http.PostAsJsonAsync(endpoint + "/api/session/start", new { }, token);
        var invalidGrant = reply.StatusCode == HttpStatusCode.Unauthorized;
        if (!reply.IsSuccessStatusCode && !invalidGrant)
        {
            journal.Write($"Spotify unavailable ({(int)reply.StatusCode}). Using the existing library.");
            return;
        }
        var auth = invalidGrant ? null : await reply.Content.ReadFromJsonAsync<BridgeSession>(cancellationToken: token);
        if (auth?.AuthorizationReady == true)
        {
            journal.Write("Spotify connected. Updating Custom in the background.");
            return;
        }
        if (token.IsCancellationRequested || options.SkipAuthWait) return;
        if (auth?.HasClientId == false)
        {
            journal.Write("Open External > Spirit Sync to connect Spotify.");
            return;
        }
        Process.Start(new ProcessStartInfo { FileName = endpoint + "/login?from=game", UseShellExecute = true });
    }
    catch (Exception e) { journal.Write($"Spotify setup deferred ({e.GetType().Name})."); }
}

Process StartGame()
{
    foreach (var exe in new[] { shipping, Path.Combine(gameRoot, "SpiritCitySteamBackup.exe"),
        Path.Combine(gameRoot, "SpiritCityBackup.exe") }.Where(File.Exists))
    {
        var game = new ProcessStartInfo { FileName = exe, WorkingDirectory = gameRoot, UseShellExecute = false, CreateNoWindow = true };
        if (exe == shipping) game.ArgumentList.Add("SpiritCity");
        foreach (var arg in options.GameArgs) game.ArgumentList.Add(arg);
        if (debugPort > 0 && !options.GameArgs.Any(a => a.StartsWith("cefdebug=", StringComparison.OrdinalIgnoreCase)))
            game.ArgumentList.Add($"cefdebug={debugPort}");
        try
        {
            if (Process.Start(game) is { } process) return process;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            journal.Write("Could not start this executable. Trying the next stock launcher.");
        }
    }
    throw new InvalidOperationException("Spirit City did not start.");
}

bool GameIsRunning()
{
    foreach (var game in Process.GetProcessesByName("SpiritCity-Win64-Shipping"))
    {
        using (game)
        {
            try
            {
                if (!game.HasExited && game.MainModule?.FileName.Equals(shipping, StringComparison.OrdinalIgnoreCase) == true)
                    return true;
            }
            catch (InvalidOperationException) { /* Exited while being inspected. */ }
            catch (System.ComponentModel.Win32Exception) { return true; }
        }
    }
    return false;
}

void StopOrphanedRuntimePatchers()
{
    // An unrelated installation or a diagnostic tool with a similar name is not ours.
    foreach (var stale in Process.GetProcessesByName("SpiritCityRuntimePatch"))
    {
        using (stale)
        {
            try
            {
                if (stale.MainModule?.FileName.Equals(runtime, StringComparison.OrdinalIgnoreCase) == true
                    && !GameIsRunning())
                    stale.Kill();
            }
            catch { /* The stale process may already have exited. */ }
        }
    }
}

static int DebugPort(int preferred)
{
    using var listener = new TcpListener(IPAddress.Loopback, preferred is > 0 and <= 65535 ? preferred : 0);
    listener.Start();
    return ((IPEndPoint)listener.LocalEndpoint).Port;
}

static void StopOwned(Process? process)
{
    if (process == null) return;
    try
    {
        if (!process.HasExited) process.Kill(entireProcessTree: true);
        process.WaitForExit(1500);
    }
    catch { /* Never restart the game on a cleanup error. */ }
    finally { process.Dispose(); }
}

int Repair()
{
    var script = Path.Combine(bridgeRoot, "scripts", "repair-spirit-sync-launcher.ps1");
    if (!File.Exists(script) || hasGame) return 1;
    var info = Hidden(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"));
    info.Environment["PSModulePath"] = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "Modules");
    foreach (var value in new[] { "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-GameRoot", gameRoot })
        info.ArgumentList.Add(value);
    using var repair = Process.Start(info);
    repair?.WaitForExit();
    return repair?.ExitCode ?? 1;
}

sealed record BridgeHealth(string Service, int Protocol, int Pid, bool Native);
sealed record BridgeSession(bool HasClientId, bool AuthorizationReady);
