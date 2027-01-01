using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

var mode = args.FirstOrDefault() ?? "scan";
if (mode is "protect-sign-in" or "open-sign-in")
{
    Environment.ExitCode = WindowsSignIn.Run(mode == "protect-sign-in");
    return;
}
if (mode is "sync-library" or "clear-library" or "check-folder")
{
    Environment.ExitCode = await LibraryBuilder.RunAsync(clear: mode == "clear-library", checkOnly: mode == "check-folder");
    return;
}
const string processName = "SpiritCity-Win64-Shipping";
var quiet = args.Any(arg => arg.Equals("--quiet", StringComparison.OrdinalIgnoreCase));
var replacementUrl = GetArg(args, "--url") ?? "http://127.0.0.1:8012/spirit-sync";
var bridgeBaseUrl = (GetArg(args, "--bridge-url") ?? "http://127.0.0.1:8012").TrimEnd('/');
using var process = GetArg(args, "--pid") is string gameId
    ? Process.GetProcessById(int.Parse(gameId))
    : Process.GetProcessesByName(processName).FirstOrDefault()
        ?? throw new InvalidOperationException($"Process not found: {processName}");
if (!process.ProcessName.Equals(processName, StringComparison.OrdinalIgnoreCase))
    throw new InvalidOperationException("Spirit Sync only attaches to the Spirit City game.");

if (mode.Equals("watch", StringComparison.OrdinalIgnoreCase))
{
    if (!Uri.TryCreate(bridgeBaseUrl, UriKind.Absolute, out var bridge) ||
        bridge.Scheme != "http" || bridge.Host != "127.0.0.1")
        throw new ArgumentException("Use a loopback Spirit Sync bridge.");

    var interval = int.TryParse(GetArg(args, "--interval-ms"), out var milliseconds)
        ? Math.Clamp(milliseconds, 500, 60000) : 1500;
    var duration = NativeSession.WatchDuration(GetArg(args, "--duration-sec"),
        GetArg(args, "--pid") != null && args.Contains("--until-game-exit"));
    using var session = new CancellationTokenSource(duration);
    process.EnableRaisingEvents = true;
    process.Exited += (_, _) => session.Cancel();
    if (process.HasExited) return;

    var menu = args.Contains("--no-menu-patch") ? Task.CompletedTask :
        Task.Run(() => WatchMenuAsync(process, replacementUrl, interval, quiet, session.Token));
    try
    {
        // A rejected profile still has External. Follow the same PID and timeout,
        // without resolving a default save, opening logs or starting playback.
        if (args.Contains("--menu-only", StringComparer.OrdinalIgnoreCase))
        {
            await Task.Delay(Timeout.Infinite, session.Token);
            return;
        }
        var musicSavePath = GetArg(args, "--music-save") ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "SpiritCity", "Saved", "SaveGames", "SCLS_MusicPlayer.sav");
        var saves = Path.GetDirectoryName(musicSavePath) ?? "";
        var customMusicSavePath = GetArg(args, "--custom-music-save") ?? Path.Combine(saves, CustomMusicSave.FileName);
        var gameLog = GetArg(args, "--game-log") ?? Path.Combine(saves, "..", "Logs", "SpiritCity.log");
        var music = new NativeSession(process, musicSavePath, customMusicSavePath, gameLog,
            GetArg(args, "--spotify-proxy-folder"), bridge,
            !args.Contains("--no-native-spotify-pause", StringComparer.OrdinalIgnoreCase),
            !args.Contains("--no-native-track-skip", StringComparer.OrdinalIgnoreCase), quiet);
        await music.RunAsync(session.Token);
    }
    catch (OperationCanceledException) when (session.IsCancellationRequested) { }
    finally
    {
        session.Cancel();
        await Task.WhenAny(menu, Task.Delay(500));
    }
    return;
}

var access = ProcessAccess.QueryInformation | ProcessAccess.VirtualMemoryRead;
if (mode.Equals("patch", StringComparison.OrdinalIgnoreCase))
{
    access |= ProcessAccess.VirtualMemoryWrite | ProcessAccess.VirtualMemoryOperation;
}

using var handle = OpenProcess(access, false, process.Id);
if (handle.IsInvalid)
{
    throw new Win32Exception(Marshal.GetLastWin32Error());
}

// The game's main-module (SpiritCity-Win64-Shipping.exe) base. This is the "EXE+" base for pointer
// paths; it must be the SAME module every launch (ASLR shifts it but the module identity is stable),
// so the lowest-loaded-module heuristic is NOT good enough — use the actual main module.
var gameModuleBase = GetGameModuleBase(process, handle);

if (mode.Equals("scan", StringComparison.OrdinalIgnoreCase))
{
    var terms = args
        .Where(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        .Skip(1)
        .DefaultIfEmpty("Peaceful Piano")
        .ToArray();
    Scan(handle, terms);
}
else if (mode.Equals("patch", StringComparison.OrdinalIgnoreCase))
{
    Console.WriteLine($"applied={PatchSpiritSync(handle, quiet, replacementUrl)}");
}
else if (mode.Equals("dump", StringComparison.OrdinalIgnoreCase))
{
    var addressText = args.Skip(1).FirstOrDefault()
        ?? throw new ArgumentException("Usage: SpiritCityRuntimePatch dump <hex-address> [length]");
    var lengthText = args.Skip(2).FirstOrDefault();
    var length = lengthText is not null && int.TryParse(lengthText, out var parsedLength)
        ? parsedLength
        : 1024;

    Dump(handle, ParseAddress(addressText), length);
}
else if (mode.Equals("refs", StringComparison.OrdinalIgnoreCase))
{
    var terms = args
        .Where(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        .Skip(1)
        .DefaultIfEmpty("Peaceful Piano")
        .ToArray();
    FindReferences(handle, terms);
}
else if (mode.Equals("trackscan", StringComparison.OrdinalIgnoreCase))
{
    var proxy = GetArg(args, "--spotify-proxy-folder")
        ?? throw new ArgumentException("trackscan requires --spotify-proxy-folder=<path>");
    TrackScan(handle, proxy);
}
else if (mode.Equals("cursig", StringComparison.OrdinalIgnoreCase))
{
    CurrentTrackSignature(handle);
}
else if (mode.Equals("verifypaths", StringComparison.OrdinalIgnoreCase))
{
    var file = args
        .Skip(1)
        .FirstOrDefault(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        ?? throw new ArgumentException("Usage: verifypaths <pathsFile>");
    VerifyPaths(handle, file, gameModuleBase);
}
else if (mode.Equals("findcur", StringComparison.OrdinalIgnoreCase))
{
    var title = args
        .Skip(1)
        .FirstOrDefault(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        ?? throw new ArgumentException("Usage: findcur <current-title>");
    FindCurrentTitleField(handle, title);
}
else if (mode.Equals("ptrscan", StringComparison.OrdinalIgnoreCase))
{
    var pos = args
        .Skip(1)
        .Where(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        .ToArray();
    if (pos.Length == 0)
    {
        throw new ArgumentException("Usage: ptrscan <hex-target> [maxDepth=7] [maxOffsetHex=0x600]");
    }

    var target = ParseAddress(pos[0]);
    var maxDepth = pos.Length > 1 && int.TryParse(pos[1], out var depth) ? depth : 7;
    var maxOffset = pos.Length > 2 ? ParseAddress(pos[2]) : 0x600;
    PointerScan(handle, target, maxDepth, maxOffset, gameModuleBase);
}
else if (mode.Equals("findptr", StringComparison.OrdinalIgnoreCase))
{
    var positional = args
        .Skip(1)
        .Where(arg => !arg.StartsWith("--", StringComparison.Ordinal))
        .ToArray();
    var addressText = positional.FirstOrDefault()
        ?? throw new ArgumentException("Usage: findptr <hex-address> [maxOffsetHex]");
    var maxOffset = positional.Length > 1 ? ParseAddress(positional[1]) : 0;
    FindPointers(handle, ParseAddress(addressText), maxOffset);
}
else
{
    throw new ArgumentException("Usage: SpiritCityRuntimePatch scan [terms...] | dump <hex-address> [length] | refs [terms...] | trackscan --spotify-proxy-folder=<path> | patch | watch [--interval-ms=1500] [--duration-sec=120] [--quiet] [--bridge-url=http://127.0.0.1:8012] [--music-save=<path>] [--custom-music-save=<path>] [--spotify-proxy-folder=<path>] [--no-native-spotify-pause]");
}

static void Scan(SafeProcessHandle handle, string[] terms)
{
    var patterns = terms
        .SelectMany(term => new[]
        {
            new Pattern(term, $"{term} [utf8]", Encoding.UTF8.GetBytes(term)),
            new Pattern(term, $"{term} [utf16]", Encoding.Unicode.GetBytes(term)),
        })
        .ToArray();

    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.RegionSize > 128 * 1024 * 1024)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var bytesRead) || bytesRead == 0)
        {
            continue;
        }

        foreach (var pattern in patterns)
        {
            foreach (var index in FindAll(buffer, bytesRead, pattern.Bytes))
            {
                Console.WriteLine(
                    $"{pattern.Label}\t0x{region.BaseAddress.ToInt64() + index:X}\t{region.Protect}\t{region.Type}\t{Preview(buffer, index)}"
                );
            }
        }
    }
}

// External is optional. Stop scanning as soon as the tile's URL and label are in place.
// The native session works independently even when Windows denies write access.
static async Task WatchMenuAsync(Process process, string url, int interval, bool quiet, CancellationToken token)
{
    try
    {
        using var handle = OpenProcess(ProcessAccess.QueryInformation | ProcessAccess.VirtualMemoryRead
            | ProcessAccess.VirtualMemoryWrite | ProcessAccess.VirtualMemoryOperation, false, process.Id);
        if (handle.IsInvalid) return;
        var found = 0;
        await Task.Delay(3500, token);
        for (var attempt = 0; !token.IsCancellationRequested && !process.HasExited; attempt++)
        {
            found |= PatchSpiritSync(handle, quiet, url, token, watch: true);
            if (found == 3)
            {
                Console.WriteLine("menuReady=true");
                return;
            }
            await Task.Delay(attempt < 4 ? interval : 60000, token);
        }
    }
    catch (OperationCanceledException) { }
    catch (Exception error) { Console.Error.WriteLine($"External menu unavailable. {error.Message}"); }
}

static int PatchSpiritSync(SafeProcessHandle handle, bool quiet, string replacementUrl,
    CancellationToken token = default, bool watch = false)
{
    var replacements = new[]
    {
        Replacement.Utf16("Peaceful Piano", "Spirit Sync"),
        Replacement.Utf8("Peaceful Piano", "Spirit Sync"),
        Replacement.Utf16("Peaceful Day .... [calm piano] - YouTube", "Spirit Sync"),
        Replacement.Utf8("Peaceful Day .... [calm piano] - YouTube", "Spirit Sync"),
        Replacement.Utf16("https://youtu.be/cYPJaHT5f3E?si=Y9jpHpyDpU8WPzgY", replacementUrl),
        Replacement.Utf8("https://youtu.be/cYPJaHT5f3E?si=Y9jpHpyDpU8WPzgY", replacementUrl),
        Replacement.Utf16("http://youtu.be/cYPJaHT5f3E?si=Y9jpHpyDpU8WPzgY", replacementUrl),
        Replacement.Utf8("http://youtu.be/cYPJaHT5f3E?si=Y9jpHpyDpU8WPzgY", replacementUrl),
        Replacement.Utf16("https://www.youtube.com/watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf8("https://www.youtube.com/watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf16("http://www.youtube.com/watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf8("http://www.youtube.com/watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf16("watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf8("watch?si=Y9jpHpyDpU8WPzgY&v=cYPJaHT5f3E&feature=youtu.be", replacementUrl),
        Replacement.Utf16("https://www.youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf8("https://www.youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf16("http://www.youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf8("http://www.youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf16("https://youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf8("https://youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf16("http://youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf8("http://youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf16("youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
        Replacement.Utf8("youtube.com/watch?v=cYPJaHT5f3E", replacementUrl),
    }.Where(replacement => replacement.CanFit).ToArray();

    var applied = 0;

    var found = 0;
    var buffer = new byte[16 * 1024 * 1024];
    foreach (var region in EnumerateWritableRegions(handle))
    {
        token.ThrowIfCancellationRequested();
        if (region.Type != MemoryType.Private || region.RegionSize > buffer.Length)
        {
            continue;
        }

        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, (int)region.RegionSize, out var bytesRead) || bytesRead == 0)
        {
            continue;
        }

        var memory = buffer.AsSpan(0, bytesRead);
        if (memory.IndexOf("Peaceful"u8) < 0 && memory.IndexOf("P\0e\0a\0c\0e\0f\0u\0l\0"u8) < 0
            && memory.IndexOf("cYPJaHT5f3E"u8) < 0 && memory.IndexOf("c\0Y\0P\0J\0a\0H\0T\05\0f\03\0E\0"u8) < 0) continue;
        foreach (var replacement in replacements)
        {
            foreach (var index in FindAll(buffer, bytesRead, replacement.From))
            {
                var address = region.BaseAddress + index;
                var bytes = replacement.ToPadded();
                if (!Native.WriteProcessMemory(handle, address, bytes, bytes.Length, out var written) || written != bytes.Length)
                {
                    continue;
                }

                bytes.CopyTo(buffer, index);
                found |= replacement.Label.StartsWith("Peaceful", StringComparison.Ordinal) ? 1 : 2;
                applied += 1;
                if (!quiet)
                {
                    Console.WriteLine(
                        $"patched\t{replacement.Label}\t0x{address.ToInt64():X}\t{region.Protect}\t{region.Type}"
                    );
                }
            }
        }
    }

    return watch ? found : applied;
}

static void Dump(SafeProcessHandle handle, long address, int length)
{
    if (length <= 0)
    {
        throw new ArgumentOutOfRangeException(nameof(length));
    }

    var region = EnumerateReadableRegions(handle)
        .FirstOrDefault(item => address >= item.BaseAddress.ToInt64() && address < item.BaseAddress.ToInt64() + item.RegionSize);

    if (region is null)
    {
        throw new InvalidOperationException($"Address is not in a readable region: 0x{address:X}");
    }

    var offset = address - region.BaseAddress.ToInt64();
    var readableLength = (int)Math.Min(length, region.RegionSize - offset);
    var buffer = new byte[readableLength];
    if (!Native.ReadProcessMemory(handle, new IntPtr(address), buffer, buffer.Length, out var bytesRead) || bytesRead == 0)
    {
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    Console.WriteLine($"region\t0x{region.BaseAddress.ToInt64():X}\t{region.RegionSize}\t{region.Protect}\t{region.Type}");
    Console.WriteLine($"dump\t0x{address:X}\t{bytesRead}");
    Console.WriteLine();
    Console.WriteLine(HexDump(buffer, bytesRead, address));
    Console.WriteLine();
    Console.WriteLine("utf8-printable:");
    Console.WriteLine(Printable(Encoding.UTF8.GetString(buffer, 0, bytesRead)));
    Console.WriteLine();
    Console.WriteLine("utf16le-printable:");
    var evenLength = bytesRead - (bytesRead % 2);
    Console.WriteLine(Printable(Encoding.Unicode.GetString(buffer, 0, evenLength)));
}

static void FindReferences(SafeProcessHandle handle, string[] terms)
{
    foreach (var term in terms)
    {
        var stringHits = FindPatternHits(handle, Encoding.Unicode.GetBytes(term))
            .Where(hit => hit.Region.Type == MemoryType.Private)
            .Take(128)
            .ToArray();

        Console.WriteLine($"term\t{term}\tstringHits={stringHits.Length}");

        foreach (var hit in stringHits)
        {
            var pointer = BitConverter.GetBytes(hit.Address);
            var pointerHits = FindPatternHits(handle, pointer)
                .Where(reference => reference.Address != hit.Address)
                .Take(32)
                .ToArray();

            Console.WriteLine($"string\t0x{hit.Address:X}\t{hit.Region.Protect}\t{hit.Region.Type}\trefs={pointerHits.Length}\t{Preview(hit.Buffer, hit.Index)}");

            foreach (var reference in pointerHits)
            {
                Console.WriteLine(
                    $"ref\t0x{reference.Address:X}\t{reference.Region.Protect}\t{reference.Region.Type}\t{Preview(reference.Buffer, reference.Index)}"
                );
            }
        }
    }
}

// Finds the current-track FString Data field cheaply (one track playing): a slot P where the 8 bytes
// at P-8 are a self-pointer (== P-8) and the 8 bytes at P point to a buffer starting with `title`.
// That is the game's now-playing holder; its address is the ptrscan target (re-found each launch).
static void FindCurrentTitleField(SafeProcessHandle handle, string title)
{
    var titleBytes = Encoding.Unicode.GetBytes(title);
    var probe = new byte[titleBytes.Length + 8];
    var found = 0;
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.Type != MemoryType.Private || region.RegionSize > 64L * 1024 * 1024)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var read) || read == 0)
        {
            continue;
        }

        var bbase = region.BaseAddress.ToInt64();
        for (var i = 8; i + 8 <= read; i += 8)
        {
            if (BitConverter.ToInt64(buffer, i - 8) != bbase + (i - 8))
            {
                continue; // no self-pointer 8 bytes before
            }

            var dataPtr = BitConverter.ToInt64(buffer, i);
            if (dataPtr < 0x10000)
            {
                continue;
            }

            if (!Native.ReadProcessMemory(handle, new IntPtr(dataPtr), probe, probe.Length, out var pr) || pr < titleBytes.Length)
            {
                continue;
            }

            var matches = true;
            for (var b = 0; b < titleBytes.Length; b += 1)
            {
                if (probe[b] != titleBytes[b])
                {
                    matches = false;
                    break;
                }
            }

            if (!matches)
            {
                continue;
            }

            Console.WriteLine($"findcur\t0x{bbase + i:X}\tdata=0x{dataPtr:X}\tstructBase=0x{bbase + i - 8:X}");
            found += 1;
        }
    }

    Console.WriteLine($"findcur: {found} match(es) for \"{title}\"");
}

// Automated reverse pointer scan: finds chains  (module + baseOffset) -> +o0 -> +o1 -> ... -> target
// where each "-> +oN" means "dereference, add offset". Resolution:
//   addr = readPtr(moduleBase + baseOffset); for o in offs[..^1]: addr = readPtr(addr + o); final = addr + offs[^1]
// Output paths are module-relative so they're comparable across launches — run this on two separate
// launches (re-finding the target each time) and keep the paths printed in BOTH; those survive ASLR.
// A 16 MB per-region cap keeps the pointer map small (game state lives in small heap pools).
static void PointerScan(SafeProcessHandle handle, long target, int maxDepth, long maxOffset, long moduleBase)
{
    const long RegionCap = 16L * 1024 * 1024;

    // Committed readable regions, sorted by base, for "does this value point into memory + what type".
    var regions = EnumerateReadableRegions(handle)
        .Select(r => (Base: r.BaseAddress.ToInt64(), End: r.BaseAddress.ToInt64() + (long)r.RegionSize, r.Type))
        .OrderBy(r => r.Base)
        .ToArray();
    if (regions.Length == 0)
    {
        Console.WriteLine("ptrscan: no readable regions");
        return;
    }

    var regBase = regions.Select(r => r.Base).ToArray();
    var minBase = regions[0].Base;
    var maxEnd = regions.Max(r => r.End);
    MemoryType? TypeOf(long addr)
    {
        var lo = 0;
        var hi = regions.Length - 1;
        while (lo <= hi)
        {
            var mid = (lo + hi) / 2;
            if (addr < regions[mid].Base) hi = mid - 1;
            else if (addr >= regions[mid].End) lo = mid + 1;
            else return regions[mid].Type;
        }
        return null;
    }

    // Build the pointer map: (location P -> value V) for every aligned slot whose value points into a
    // committed region. Skip file-backed (Mapped) and oversized regions.
    var ps = new List<long>(1 << 22);
    var vs = new List<long>(1 << 22);
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.Type == MemoryType.Mapped || region.RegionSize > RegionCap)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var read) || read == 0)
        {
            continue;
        }

        var bbase = region.BaseAddress.ToInt64();
        for (var i = 0; i + 8 <= read; i += 8)
        {
            var v = BitConverter.ToInt64(buffer, i);
            if (v < minBase || v >= maxEnd || TypeOf(v) is null)
            {
                continue;
            }

            ps.Add(bbase + i);
            vs.Add(v);
        }
    }

    // Sort entries by value V so we can range-query "pointers whose value is in [A-maxOffset, A]".
    var order = Enumerable.Range(0, vs.Count).ToArray();
    Array.Sort(order, (a, b) => vs[a].CompareTo(vs[b]));
    var sv = order.Select(i => vs[i]).ToArray();
    var sp = order.Select(i => ps[i]).ToArray();
    Console.WriteLine($"ptrscan: {sv.Length} pointers mapped; moduleBase=0x{moduleBase:X}");

    var paths = new List<string>();
    var frontier = new List<(long A, int[] Offs)> { (target, Array.Empty<int>()) };
    var visited = new HashSet<long> { target };

    for (var depth = 1; depth <= maxDepth && paths.Count < 128 && frontier.Count > 0; depth += 1)
    {
        var next = new List<(long, int[])>();
        foreach (var (a, offs) in frontier)
        {
            // sv entries with value in [a - maxOffset, a]
            var k = LowerBound(sv, a - maxOffset);
            for (; k < sv.Length && sv[k] <= a; k += 1)
            {
                var off = (int)(a - sv[k]);
                var p = sp[k];
                var chain = new int[offs.Length + 1];
                chain[0] = off;
                Array.Copy(offs, 0, chain, 1, offs.Length);

                if (TypeOf(p) == MemoryType.Image)
                {
                    paths.Add($"EXE+0x{p - moduleBase:X} -> " + string.Join(" -> ", chain.Select(o => $"+0x{o:X}")));
                    if (paths.Count >= 128) break;
                }
                else if (visited.Add(p))
                {
                    next.Add((p, chain));
                }
            }

            if (paths.Count >= 128) break;
        }

        if (next.Count > 30000)
        {
            next = next.Take(30000).ToList(); // cap breadth to stay tractable
        }

        frontier = next;
        Console.WriteLine($"ptrscan depth {depth}: frontier={frontier.Count} staticPaths={paths.Count}");
    }

    foreach (var path in paths)
    {
        Console.WriteLine($"path\t{path}");
    }

    Console.WriteLine($"ptrscan done: {paths.Count} static path(s) to 0x{target:X}");
}

// Resolves each "EXE+base -> +o0 -> ... -> +oN" path from a file against the live process and prints
// the string its final FString resolves to. Paths derived on a PRIOR launch that still resolve to the
// current track here are the stable, ASLR-proof ones (this sidesteps set-intersection, which the
// game's constantly-shifting memory defeats).
static void VerifyPaths(SafeProcessHandle handle, string file, long moduleBase)
{
    var hits = 0;
    foreach (var raw in File.ReadAllLines(file))
    {
        var line = raw.Trim();
        if (!line.StartsWith("EXE+", StringComparison.Ordinal))
        {
            continue;
        }

        try
        {
            var parts = line.Split("->", StringSplitOptions.TrimEntries);
            var baseOff = ParseAddress(parts[0][4..].Trim());
            var offs = parts.Skip(1).Select(p => ParseAddress(p.TrimStart('+', ' '))).ToArray();
            if (offs.Length == 0 || !TryRead8(handle, moduleBase + baseOff, out var addr))
            {
                continue;
            }

            var ok = true;
            for (var i = 0; i < offs.Length - 1; i += 1)
            {
                if (!TryRead8(handle, addr + offs[i], out addr))
                {
                    ok = false;
                    break;
                }
            }

            if (!ok || !TryRead8(handle, addr + offs[^1], out var dataPtr) || dataPtr < 0x10000)
            {
                continue;
            }

            var title = ReadUtf16(handle, dataPtr, 90);
            if (title.Length >= 3 && title.Take(3).All(c => c >= ' '))
            {
                Console.WriteLine($"OK\t\"{title}\"\t{line}");
                hits += 1;
            }
        }
        catch
        {
            // skip malformed/invalid path
        }
    }

    Console.WriteLine($"verifypaths: {hits} path(s) resolved to a string");
}

static bool TryRead8(SafeProcessHandle handle, long addr, out long value)
{
    value = 0;
    if (addr <= 0)
    {
        return false;
    }

    var buf = new byte[8];
    if (!Native.ReadProcessMemory(handle, new IntPtr(addr), buf, 8, out var read) || read < 8)
    {
        return false;
    }

    value = BitConverter.ToInt64(buf, 0);
    return true;
}

static string ReadUtf16(SafeProcessHandle handle, long addr, int maxBytes)
{
    var buf = new byte[maxBytes];
    if (!Native.ReadProcessMemory(handle, new IntPtr(addr), buf, buf.Length, out var read) || read < 2)
    {
        return string.Empty;
    }

    var s = Encoding.Unicode.GetString(buf, 0, read);
    var nul = s.IndexOf('\0');
    return nul >= 0 ? s[..nul] : s;
}

// Resolves the game's main-module (the .exe) base address — the stable "EXE+" base for pointer paths,
// identified by module identity (consistent across launches) rather than by load order.
static long GetGameModuleBase(Process process, SafeProcessHandle handle)
{
    try
    {
        var mainBase = process.MainModule?.BaseAddress.ToInt64() ?? 0;
        if (mainBase != 0)
        {
            return mainBase;
        }
    }
    catch
    {
        // MainModule can throw (access/bitness); fall back below.
    }

    return EnumerateReadableRegions(handle)
        .Where(r => r.Type == MemoryType.Image)
        .Select(r => r.BaseAddress.ToInt64())
        .DefaultIfEmpty(0)
        .Min();
}

static int LowerBound(long[] sorted, long value)
{
    var lo = 0;
    var hi = sorted.Length;
    while (lo < hi)
    {
        var mid = (lo + hi) / 2;
        if (sorted[mid] < value) lo = mid + 1;
        else hi = mid;
    }

    return lo;
}

// Scans for 8-byte values equal to a target address (i.e. pointers TO that address), reporting each
// pointer's location and region type. A hit in an Image region is a static (module-relative) pointer
// — the goal of a pointer-path walk. Used to reverse-engineer a stable path to the current-track
// title buffer.
// Scans for the current-track struct's content signature: a self-pointer ([X]==X) immediately
// followed (at +8) by a pointer to a UTF-16 string. The game's now-playing holder has this exact
// shape with its FString data = the current title. Reports every match + the string, so we can see
// whether the signature uniquely identifies the playing track (path-free, ASLR- and update-resilient).
static void CurrentTrackSignature(SafeProcessHandle handle)
{
    var found = 0;
    var probe = new byte[160];
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.Type != MemoryType.Private || region.RegionSize > 64L * 1024 * 1024)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var read) || read == 0)
        {
            continue;
        }

        var baseAddr = region.BaseAddress.ToInt64();
        for (var i = 0; i + 16 <= read; i += 8)
        {
            if (BitConverter.ToInt64(buffer, i) != baseAddr + i)
            {
                continue; // not a self-pointer
            }

            var dataPtr = BitConverter.ToInt64(buffer, i + 8);
            if (dataPtr < 0x10000)
            {
                continue;
            }

            if (!Native.ReadProcessMemory(handle, new IntPtr(dataPtr), probe, probe.Length, out var pr) || pr < 8)
            {
                continue;
            }

            var text = Encoding.Unicode.GetString(probe, 0, pr);
            var nul = text.IndexOf('\0');
            if (nul >= 0)
            {
                text = text[..nul];
            }

            if (text.Length < 3 || !text.Take(3).All(c => c >= ' '))
            {
                continue;
            }

            Console.WriteLine($"sig\t0x{baseAddr + i:X}\tdata=0x{dataPtr:X}\t\"{(text.Length > 70 ? text[..70] : text)}\"");
            found += 1;
            if (found >= 400)
            {
                Console.WriteLine("(truncated at 400)");
                return;
            }
        }
    }

    Console.WriteLine($"cursig: {found} self-pointer+string match(es)");
}

static void FindPointers(SafeProcessHandle handle, long target, long maxOffset = 0)
{
    // maxOffset == 0: exact pointers to target. maxOffset > 0: pointers whose value lands in
    // [target-maxOffset, target] — i.e. pointers into the object that contains `target` as an inline
    // member; the reported offset is the member's offset within that object.
    var hits = 0;
    var lower = target - (maxOffset > 0 ? maxOffset : 0);
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.RegionSize > 256L * 1024 * 1024)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var bytesRead) || bytesRead == 0)
        {
            continue;
        }

        var limit = bytesRead - 8;
        for (var i = 0; i <= limit; i += 8) // x64 pointers are 8-byte aligned
        {
            var value = BitConverter.ToInt64(buffer, i);
            if (maxOffset <= 0)
            {
                if (value != target)
                {
                    continue;
                }
            }
            else if (value > target || value < lower)
            {
                continue;
            }

            var address = region.BaseAddress.ToInt64() + i;
            var isStatic = region.Type == MemoryType.Image;
            Console.WriteLine(
                $"ptr\t0x{address:X}\tval=0x{value:X}\toff=0x{target - value:X}\t{region.Type}\t{(isStatic ? "STATIC" : "heap")}"
            );
            hits += 1;
            if (hits >= 512)
            {
                Console.WriteLine("(truncated at 512 hits)");
                return;
            }
        }
    }

    Console.WriteLine($"findptr 0x{target:X} maxOff=0x{maxOffset:X}: {hits} hit(s)");
}

static IEnumerable<PatternHit> FindPatternHits(SafeProcessHandle handle, byte[] pattern)
{
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (region.RegionSize > 128 * 1024 * 1024)
        {
            continue;
        }

        var buffer = new byte[(int)region.RegionSize];
        if (!Native.ReadProcessMemory(handle, region.BaseAddress, buffer, buffer.Length, out var bytesRead) || bytesRead == 0)
        {
            continue;
        }

        foreach (var index in FindAll(buffer, bytesRead, pattern))
        {
            yield return new PatternHit(region.BaseAddress.ToInt64() + index, region, buffer, index);
        }
    }
}

static IEnumerable<MemoryRegion> EnumerateReadableRegions(SafeProcessHandle handle)
{
    foreach (var region in EnumerateRegions(handle))
    {
        if (
            region.State == MemoryState.Commit
            && !region.Protect.HasFlag(MemoryProtect.Guard)
            && !region.Protect.HasFlag(MemoryProtect.NoAccess)
            && IsReadable(region.Protect)
        )
        {
            yield return region;
        }
    }
}

static IEnumerable<MemoryRegion> EnumerateWritableRegions(SafeProcessHandle handle)
{
    foreach (var region in EnumerateReadableRegions(handle))
    {
        if (IsWritable(region.Protect))
        {
            yield return region;
        }
    }
}

static IEnumerable<MemoryRegion> EnumerateRegions(SafeProcessHandle handle)
{
    var address = IntPtr.Zero;
    while (Native.VirtualQueryEx(handle, address, out var info, (nuint)Marshal.SizeOf<MEMORY_BASIC_INFORMATION>()) != 0)
    {
        yield return new MemoryRegion(
            info.BaseAddress,
            checked((long)info.RegionSize),
            info.State,
            info.Protect,
            info.Type
        );

        var next = info.BaseAddress.ToInt64() + checked((long)info.RegionSize);
        if (next <= address.ToInt64())
        {
            break;
        }

        address = new IntPtr(next);
    }
}

static bool IsReadable(MemoryProtect protect)
{
    var normalized = protect & ~MemoryProtect.Guard;
    return normalized is MemoryProtect.ReadOnly
        or MemoryProtect.ReadWrite
        or MemoryProtect.WriteCopy
        or MemoryProtect.ExecuteRead
        or MemoryProtect.ExecuteReadWrite
        or MemoryProtect.ExecuteWriteCopy;
}

static bool IsWritable(MemoryProtect protect)
{
    var normalized = protect & ~MemoryProtect.Guard;
    return normalized is MemoryProtect.ReadWrite
        or MemoryProtect.WriteCopy
        or MemoryProtect.ExecuteReadWrite
        or MemoryProtect.ExecuteWriteCopy;
}

static List<int> FindAll(byte[] haystack, int length, byte[] needle)
{
    var results = new List<int>();
    var offset = 0;
    var span = haystack.AsSpan(0, length);
    while (offset < span.Length)
    {
        var index = span[offset..].IndexOf(needle);
        if (index < 0)
        {
            break;
        }

        results.Add(offset + index);
        offset += index + Math.Max(1, needle.Length);
    }

    return results;
}

static string Preview(byte[] buffer, int index)
{
    var start = Math.Max(0, index - 32);
    var length = Math.Min(buffer.Length - start, 160);
    return string.Concat(
        buffer.AsSpan(start, length).ToArray().Select(value =>
            value is >= 32 and <= 126 ? (char)value : '.'
        )
    );
}

static string HexDump(byte[] buffer, int length, long baseAddress)
{
    var builder = new StringBuilder();
    for (var offset = 0; offset < length; offset += 16)
    {
        var lineLength = Math.Min(16, length - offset);
        var bytes = string.Join(
            " ",
            buffer.Skip(offset).Take(lineLength).Select(value => value.ToString("X2"))
        ).PadRight(47);
        var text = string.Concat(
            buffer.Skip(offset).Take(lineLength).Select(value =>
                value is >= 32 and <= 126 ? (char)value : '.'
            )
        );
        builder.AppendLine($"{baseAddress + offset:X16}  {bytes}  {text}");
    }

    return builder.ToString().TrimEnd();
}

static string Printable(string value)
{
    var builder = new StringBuilder(value.Length);
    foreach (var character in value)
    {
        builder.Append(char.IsControl(character) ? '.' : character);
    }

    return builder.ToString();
}

static long ParseAddress(string text)
{
    var normalized = text.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
        ? text[2..]
        : text;
    return Convert.ToInt64(normalized, 16);
}

static string? GetArg(string[] args, string name)
{
    var prefix = $"{name}=";
    return args.FirstOrDefault(arg => arg.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))?[prefix.Length..];
}

static SafeProcessHandle OpenProcess(ProcessAccess access, bool inheritHandle, int processId)
{
    return Native.OpenProcess(access, inheritHandle, processId);
}

// Diagnostic: print how often each proxy slot's name/file/path appears in game memory, so the
// current-track signal can be chosen from real data instead of guessed. Run while the proxy is the
// active playlist (try it with the track list open AND closed to see which signal stays clean).
static void TrackScan(SafeProcessHandle handle, string proxyFolder)
{
    var fileNames = new DirectoryInfo(proxyFolder)
        .GetFiles("*.wav")
        .OrderBy(f => f.CreationTimeUtc)
        .ThenBy(f => f.Name, StringComparer.Ordinal)
        .Select(f => f.Name)
        .ToArray();
    if (fileNames.Length == 0)
    {
        Console.WriteLine($"trackscan: no .wav files in {proxyFolder}");
        return;
    }

    var displayNeedles = fileNames.Select(n => Encoding.Unicode.GetBytes(Path.GetFileNameWithoutExtension(n) + "\0")).ToArray();
    var fileNeedles = fileNames.Select(n => Encoding.Unicode.GetBytes(n + "\0")).ToArray();
    var pathNeedles = fileNames.Select(n => Encoding.Unicode.GetBytes(Path.Combine(proxyFolder, n))).ToArray();
    var manifestMode = File.Exists(Path.Combine(proxyFolder, "manifest.json"));
    var names = fileNames.Select(n => Path.GetFileNameWithoutExtension(n)).ToArray();
    var lcp = names.Aggregate((a, b) => { var k = 0; var lim = Math.Min(a.Length, b.Length); while (k < lim && a[k] == b[k]) { k++; } return a[..k]; });
    var prefix = manifestMode
        ? Path.GetFileName(proxyFolder.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        : lcp;
    var prefixNeedle = prefix.Length >= 3 ? Encoding.Unicode.GetBytes(prefix) : null;

    var n = fileNames.Length;
    var display = new long[n];
    var file = new long[n];
    var path = new long[n];

    const int cap = 16 * 1024 * 1024; // mirror NativeTrackController.ScanRegionCapBytes
    var buffer = new byte[cap];
    var address = IntPtr.Zero;
    var infoSize = (nuint)Marshal.SizeOf<MEMORY_BASIC_INFORMATION>();
    long regions = 0;
    long readableRegions = 0;
    long totalRead = 0;
    long maxMatched = 0;
    while (Native.VirtualQueryEx(handle, address, out var info, infoSize) != 0)
    {
        var regionSize = checked((long)info.RegionSize);
        var nextAddress = info.BaseAddress.ToInt64() + regionSize;
        if (nextAddress <= address.ToInt64()) break;
        address = new IntPtr(nextAddress);

        if (info.State != MemoryState.Commit || info.Type != MemoryType.Private) continue;
        var protect = info.Protect & ~MemoryProtect.Guard;
        var readable = protect is MemoryProtect.ReadWrite or MemoryProtect.ReadOnly or MemoryProtect.WriteCopy
            or MemoryProtect.ExecuteRead or MemoryProtect.ExecuteReadWrite or MemoryProtect.ExecuteWriteCopy;
        if (!readable || regionSize <= 0 || regionSize > cap) continue;
        readableRegions += 1;

        if (!Native.ReadProcessMemory(handle, info.BaseAddress, buffer, (int)regionSize, out var read) || read == 0) continue;
        totalRead += read;
        if (prefixNeedle is not null && buffer.AsSpan(0, read).IndexOf(prefixNeedle) < 0) continue;
        regions += 1;
        if (read > maxMatched) maxMatched = read;

        for (var i = 0; i < n; i += 1)
        {
            display[i] += CountNeedle(buffer, read, displayNeedles[i]);
            file[i] += CountNeedle(buffer, read, fileNeedles[i]);
            path[i] += CountNeedle(buffer, read, pathNeedles[i]);
        }
    }

    Console.WriteLine($"trackscan: {n} slots, {regions} matched of {readableRegions} readable regions; read {totalRead / 1024 / 1024}MB; largest matched region {maxMatched / 1024.0 / 1024:F2}MB");
    Console.WriteLine("slot            display  file   path");
    for (var i = 0; i < n; i += 1)
    {
        Console.WriteLine("{0,-14} {1,7} {2,5} {3,6}", Path.GetFileNameWithoutExtension(fileNames[i]), display[i], file[i], path[i]);
    }
    PrintArgmax("display", display);
    PrintArgmax("file", file);
    PrintArgmax("path", path);
}

static void PrintArgmax(string label, long[] counts)
{
    var best = -1;
    long b = 0;
    long s = 0;
    for (var i = 0; i < counts.Length; i += 1)
    {
        if (counts[i] > b) { s = b; b = counts[i]; best = i; }
        else if (counts[i] > s) { s = counts[i]; }
    }
    Console.WriteLine($"  {label}: best=slot#{best} count={b} runnerUp={s} margin={b - s}");
}

static long CountNeedle(byte[] buffer, int length, byte[] needle)
{
    if (needle.Length == 0) return 0;
    long count = 0;
    var offset = 0;
    var span = buffer.AsSpan(0, length);
    while (offset <= span.Length - needle.Length)
    {
        var index = span[offset..].IndexOf(needle);
        if (index < 0) break;
        count += 1;
        offset += index + needle.Length;
    }
    return count;
}

[Flags]
enum ProcessAccess : uint
{
    QueryInformation = 0x0400,
    VirtualMemoryOperation = 0x0008,
    VirtualMemoryRead = 0x0010,
    VirtualMemoryWrite = 0x0020,
}

[Flags]
enum MemoryProtect : uint
{
    NoAccess = 0x01,
    ReadOnly = 0x02,
    ReadWrite = 0x04,
    WriteCopy = 0x08,
    Execute = 0x10,
    ExecuteRead = 0x20,
    ExecuteReadWrite = 0x40,
    ExecuteWriteCopy = 0x80,
    Guard = 0x100,
}

enum MemoryState : uint
{
    Commit = 0x1000,
}

enum MemoryType : uint
{
    Private = 0x20000,
    Mapped = 0x40000,
    Image = 0x1000000,
}

[StructLayout(LayoutKind.Sequential)]
struct MEMORY_BASIC_INFORMATION
{
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public MemoryProtect AllocationProtect;
    public nuint RegionSize;
    public MemoryState State;
    public MemoryProtect Protect;
    public MemoryType Type;
}

sealed record MemoryRegion(
    IntPtr BaseAddress,
    long RegionSize,
    MemoryState State,
    MemoryProtect Protect,
    MemoryType Type
);

sealed record Pattern(string Term, string Label, byte[] Bytes);

sealed record PatternHit(long Address, MemoryRegion Region, byte[] Buffer, int Index);

sealed record Replacement(string Label, byte[] From, byte[] To)
{
    public static Replacement Utf8(string from, string to) =>
        new($"{from} -> {to} [utf8]", Encoding.UTF8.GetBytes(from), Encoding.UTF8.GetBytes(to));

    public static Replacement Utf16(string from, string to) =>
        new($"{from} -> {to} [utf16]", Encoding.Unicode.GetBytes(from), Encoding.Unicode.GetBytes(to));

    public bool CanFit => To.Length <= From.Length;

    public byte[] ToPadded()
    {
        if (To.Length > From.Length)
        {
            throw new InvalidOperationException($"{Label} replacement is longer than source.");
        }

        var result = new byte[From.Length];
        To.CopyTo(result.AsSpan());
        return result;
    }
}

sealed class SafeProcessHandle : SafeHandle
{
    public SafeProcessHandle() : base(IntPtr.Zero, true) { }

    public override bool IsInvalid => handle == IntPtr.Zero || handle == new IntPtr(-1);

    protected override bool ReleaseHandle()
    {
        return Native.CloseHandle(handle);
    }
}

static class Native
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeProcessHandle OpenProcess(ProcessAccess processAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern nuint VirtualQueryEx(
        SafeProcessHandle processHandle,
        IntPtr address,
        out MEMORY_BASIC_INFORMATION buffer,
        nuint length
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(
        SafeProcessHandle processHandle,
        IntPtr baseAddress,
        [Out] byte[] buffer,
        int size,
        out int numberOfBytesRead
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool WriteProcessMemory(
        SafeProcessHandle processHandle,
        IntPtr baseAddress,
        byte[] buffer,
        int size,
        out int numberOfBytesWritten
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);
}
