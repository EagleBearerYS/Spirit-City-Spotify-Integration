using System.Diagnostics;

// This is the only loop that drives Spotify. Menu patching can fail independently.
sealed class NativeSession(
    Process game, string musicPath, string importPath, string gameLog, string? root, Uri bridge,
    bool pauseBuiltIn, bool trackEnabled, bool quiet)
{
    private NativeRow[] rows = [];
    private Dictionary<int, NativeRow> byLength = [];
    private DateTime manifestChanged, importChanged;
    private string? importFolder;
    private bool generic;
    private LoadedPathFallback? fallback;
    private int lastFallback = -1;
    private long fallbackAt;
    private bool logWorking;

    // The launcher supplies a verified PID. Manual diagnostic watches stay bounded.
    internal static TimeSpan WatchDuration(string? value, bool untilGameExit) =>
        untilGameExit ? Timeout.InfiniteTimeSpan :
            TimeSpan.FromSeconds(int.TryParse(value, out var seconds) ? Math.Clamp(seconds, 1, 86400) : 120);

    public async Task RunAsync(CancellationToken token)
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
        {
            BaseAddress = bridge, Timeout = TimeSpan.FromSeconds(6)
        };
        await WatchAsync(http, token, allowPathFallback: true);
    }

    internal async Task WatchAsync(HttpClient http, CancellationToken token, bool allowPathFallback)
    {
        var started = game.StartTime.ToUniversalTime();
        var log = new AudioImportLog(gameLog, started);
        var clock = Stopwatch.StartNew();
        long observedAt = 0, lastLogRead = 0, verifyLogAt = 0, verifyImportAt = 0, verifySavesAt = 0;
        int musicRevision = 0, seenMusic = 0, importRevision = 0, seenImport = 0;
        int? latestSize = null;
        bool watchSelection = false, watchImport = false, importAll = false, proxy = false, swapping = false;
        string? importLeaf = null;
        bool MatchesRow(NativeRow row) => importAll ||
            row.Playlist.Folder.Equals(importLeaf, StringComparison.OrdinalIgnoreCase);
        void ObserveLog(bool notified = true)
        {
            var checkLength = notified || clock.ElapsedMilliseconds >= verifyLogAt;
            if (log.ReadLatest(checkLength) is int size)
            {
                latestSize = size;
                observedAt = clock.ElapsedMilliseconds;
            }
            lastLogRead = clock.ElapsedMilliseconds;
            if (checkLength) verifyLogAt = lastLogRead + 125;
            if (latestSize.HasValue && lastLogRead - observedAt > 2000) latestSize = null;
        }
        bool IsCurrent(DateTime observed)
        {
            if (token.IsCancellationRequested || game.HasExited || Volatile.Read(ref musicRevision) != seenMusic ||
                File.GetLastWriteTimeUtc(musicPath) != observed)
                return false;
            if (watchImport && (Volatile.Read(ref importRevision) != seenImport ||
                File.GetLastWriteTimeUtc(importPath) != importChanged)) return false;
            if (!watchSelection) return true;
            // A new decode can be the only indication of a skip. Interrupt an outstanding
            // status read and keep the newly decoded row for the next poll.
            if (clock.ElapsedMilliseconds - lastLogRead >= 10) ObserveLog();
            return latestSize is not int size || !byLength.ContainsKey(size);
        }
        await using var playback = new NativePlayback(http, pauseBuiltIn, quiet, IsCurrent);
        // Manifest validation can involve thousands of file stats. Do it during game startup
        // while the player is still loading instead of on the first track click.
        if (root != null && File.Exists(Path.Combine(root, NativeLibrary.Manifest)))
        {
            try { RefreshLibrary(root, playback); }
            catch (IOException) { /* A concurrent library refresh will be picked up below. */ }
        }
        SaveSnapshot? last = null;
        // Save and importer writes can wake the loop immediately. The timeout also handles
        // long-lived Unreal log handles, partial writes, missed events and absent directories.
        using var changed = new SemaphoreSlim(0, 1);
        using var musicWrites = WakeOnWrite(musicPath, changed, () => Interlocked.Increment(ref musicRevision));
        using var importWrites = root != null
            ? WakeOnWrite(importPath, changed, () => Interlocked.Increment(ref importRevision)) : null;
        using var logWrites = trackEnabled && root != null ? WakeOnWrite(gameLog, changed) : null;
        while (!token.IsCancellationRequested)
        {
            var notified = await changed.WaitAsync(35, token);
            if (game.HasExited || token.IsCancellationRequested) break;
            var now = clock.ElapsedMilliseconds;
            try
            {
                // Windows can give two different saves the same timestamp, even
                // when only the slider changed. Invalidate just the notified file.
                // Acknowledge its revision only after a complete read. Periodic
                // verification covers missed events without decoding every 35 ms.
                var verifySaves = now >= verifySavesAt;
                var musicWrite = Volatile.Read(ref musicRevision);
                var importWrite = Volatile.Read(ref importRevision);
                var observed = NativeMusicSave.ReadCurrent(musicPath, started,
                    verifySaves || musicWrite != seenMusic ? null : last);
                if (observed is null) continue;
                seenMusic = musicWrite;
                var previous = last;
                last = observed;

                var custom = last.CurrentPlaylistId is > 200 and < 300;
                if (trackEnabled && root != null) ObserveLog(notified || logWrites == null || last != previous);
                // A watcher attached to an already-paused session can read a historical
                // decode on its first pass. Do not queue it as the user's next selection.
                if (previous == null && !last.IsPlaying && log.LastDecodeUtc is DateTime imported &&
                    (DateTime.UtcNow - imported).TotalSeconds > 2) latestSize = null;

                watchImport = custom && root != null;
                if (!watchImport) proxy = swapping = false;
                // Folder and manifest changes are rare. Refresh on activity and periodically
                // while idle. An incomplete read is retried on the next short poll.
                else if (root != null && (verifySaves || importWrite != seenImport || notified || importWrites == null ||
                    last != previous || latestSize.HasValue || now >= verifyImportAt))
                {
                    verifyImportAt = 0;
                    var knownProxy = proxy;
                    proxy = swapping = false;
                    var modified = File.GetLastWriteTimeUtc(importPath);
                    if (verifySaves || importWrite != seenImport || modified != importChanged || importFolder is null)
                    {
                        var address = CustomMusicSave.Read(File.ReadAllBytes(importPath));
                        if (address is null) continue;
                        if (importFolder != null && !CustomMusicSave.Same(importFolder, address))
                        {
                            knownProxy = false;
                            playback.ImportChanged();
                            logWorking = false;
                            lastFallback = -1;
                            fallbackAt = now + 1500;
                        }
                        importFolder = address;
                        importChanged = modified;
                        seenImport = importWrite;
                        var folder = CustomMusicSave.Normalize(address);
                        importAll = CustomMusicSave.Same(root, folder);
                        importLeaf = CustomMusicSave.Same(root, Path.GetDirectoryName(folder)) ? Path.GetFileName(folder) : null;
                    }
                    // A direct import of one generated playlist may select only its own
                    // rows. Personal Custom folders work even when no library exists.
                    if (importAll || importLeaf != null)
                    {
                        // A full rebuild briefly renames the verified folder to .spotify-previous.
                        // Until the replacement is ready, allow only pause and slider changes.
                        swapping = !RefreshLibrary(root, playback, knownProxy);
                        proxy = importAll || (generic ? string.Equals(importLeaf, "Spotify", StringComparison.OrdinalIgnoreCase)
                            : rows.Any(MatchesRow));
                    }
                    verifyImportAt = now + (swapping ? 125 : 500);
                }
                if (verifySaves) verifySavesAt = now + 1000;

                if (!quiet && previous != null && previous.VolumePercent != last.VolumePercent)
                {
                    var age = (long)(DateTime.UtcNow - last.LastWriteTimeUtc).TotalMilliseconds;
                    Console.WriteLine($"nativeVolume=changed field={last.Volume.HasValue} proxy={proxy} saveAgeMs={age}");
                }
                NativeRow? loaded = null;
                int? genericSlot = null;
                DateTime? decodedAt = null;
                watchSelection = proxy && trackEnabled && !generic && last.IsPlaying && !swapping;
                if (last.CurrentPlaylistId != previous?.CurrentPlaylistId)
                {
                    fallbackAt = now + 1500;
                    lastFallback = -1;
                    logWorking = proxy && playback.HasRecentSelection(last.LastWriteTimeUtc);
                }
                if (!proxy || !last.IsPlaying)
                {
                    fallbackAt = now + 1500;
                    if (!proxy) lastFallback = -1;
                }
                if (proxy && trackEnabled && root != null && !swapping)
                {
                    if (latestSize is int bytes && byLength.TryGetValue(bytes, out var row))
                    {
                        latestSize = null;
                        if (MatchesRow(row)) loaded = row;
                    }
                    if (loaded != null)
                    {
                        decodedAt = log.LastDecodeUtc;
                        if (!quiet)
                        {
                            var utc = DateTime.UtcNow;
                            var saveAge = (long)(utc - last.LastWriteTimeUtc).TotalMilliseconds;
                            var decodeAge = decodedAt is { } time ? (long)(utc - time).TotalMilliseconds : -1;
                            Console.WriteLine($"nativeSignal=log bytes={loaded.Track.Bytes} saveAgeMs={saveAge} importAgeMs={decodeAge}");
                        }
                        logWorking = true;
                        fallback = null;
                    }
                    else if (allowPathFallback && last.IsPlaying && !logWorking && now >= fallbackAt)
                    {
                        // Older builds may not report WAV sizes. Keep the previous bounded,
                        // read-only path detector as a fallback, never as a second command loop.
                        fallback ??= new LoadedPathFallback(game.Id, root, rows);
                        var slot = fallback.DetectCurrentIndex();
                        fallbackAt = now + 600;
                        if (slot >= 0 && generic) genericSlot = slot;
                        if (slot >= 0 && slot < rows.Length && slot != lastFallback && MatchesRow(rows[slot]))
                        {
                            loaded = rows[slot];
                            lastFallback = slot;
                            if (!quiet) Console.WriteLine($"nativeSignal=path slot={slot}");
                        }
                    }
                }

                if (game.HasExited || token.IsCancellationRequested) break;
                await playback.TickAsync(last, proxy, trackEnabled && !generic, loaded, genericSlot, now, token, decodedAt, swapping);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
            {
                if (!quiet) Console.Error.WriteLine($"Waiting for a complete music save. {ex.GetType().Name}");
            }
        }
    }

    private static FileSystemWatcher? WakeOnWrite(string path, SemaphoreSlim changed, Action? invalidate = null)
    {
        void Signal(object sender, FileSystemEventArgs args)
        {
            invalidate?.Invoke();
            try { if (changed.CurrentCount == 0) changed.Release(); }
            catch (SemaphoreFullException) { /* A concurrent notification already woke the loop. */ }
            catch (ObjectDisposedException) { /* Session ended during the callback. */ }
        }
        FileSystemWatcher? watcher = null;
        try
        {
            watcher = new FileSystemWatcher(Path.GetDirectoryName(Path.GetFullPath(path))!, Path.GetFileName(path))
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size
            };
            watcher.Changed += Signal;
            watcher.Created += Signal;
            watcher.Renamed += Signal;
            watcher.EnableRaisingEvents = true;
            return watcher;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException
            or System.ComponentModel.Win32Exception or PlatformNotSupportedException)
        {
            watcher?.Dispose();
            return null;
        }
    }

    private bool RefreshLibrary(string folder, NativePlayback playback, bool knownProxy = false)
    {
        var path = Path.Combine(folder, NativeLibrary.Manifest);
        var changed = File.GetLastWriteTimeUtc(path);
        if (changed == manifestChanged && (rows.Length != 0 || generic && Directory.Exists(folder))) return true;
        if (NativeLibrary.Load(folder) is { } next)
        {
            rows = next.Rows().ToArray();
            byLength = rows.ToDictionary(r => r.Track.Bytes);
            generic = false;
        }
        else if (File.Exists(Path.Combine(folder, "Spotify", "Spotify 01.wav")))
        {
            rows = [];
            byLength.Clear();
            generic = true;
        }
        else if (knownProxy && !Directory.Exists(folder) &&
            Directory.Exists(Path.Combine(folder, "..", ".spotify-previous")))
            return false;
        else
        {
            // A directory swap can briefly hide the manifest. Never infer a pause from that.
            throw new IOException("Waiting for the native library.");
        }
        manifestChanged = changed;
        playback.LibraryChanged(byLength);
        fallback = null;
        lastFallback = -1;
        if (generic) logWorking = false;
        return true;
    }
}
