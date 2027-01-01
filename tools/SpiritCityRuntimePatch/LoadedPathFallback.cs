using System.Runtime.InteropServices;
using System.Text;

// Compatibility for builds with importer logging disabled, plus the generic offline slots.
// This class is allocated lazily. A normal, logged WAV selection never runs a track scan.
sealed class LoadedPathFallback
{
    private readonly int processId;
    private readonly bool uriMode;
    private readonly int trackCount;
    private readonly byte[][] displayNeedles, fileNeedles, pathNeedles;
    private readonly byte[] prefixNeedle;
    private readonly Dictionary<string,int> lookup = new(StringComparer.OrdinalIgnoreCase);
    private const int ScanRegionCapBytes = 16 * 1024 * 1024;
    private readonly byte[] scanBuffer = new byte[ScanRegionCapBytes];
    private readonly List<CachedScanRegion> cachedScanRegions = new();
    private DateTimeOffset nextPeriodicFullScan, nextRecoveryFullScan;
    private static readonly TimeSpan FullScanRefreshInterval = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan FailedSignalRefreshInterval = TimeSpan.FromSeconds(5);

    public LoadedPathFallback(int processId, string folder, NativeRow[] rows)
    {
        this.processId = processId;
        uriMode = rows.Length > 0;
        trackCount = uriMode ? rows.Length : 12;
        for (var i = 0; i < rows.Length; i++) lookup[rows[i].RelativePath] = i;
        prefixNeedle = Encoding.Unicode.GetBytes(uriMode ? Path.TrimEndingDirectorySeparator(folder) + "\\" : "Spotify ");
        var names = Enumerable.Range(1, 12).Select(i => $"Spotify {i:D2}").ToArray();
        displayNeedles = names.Select(n => Encoding.Unicode.GetBytes(n + "\0")).ToArray();
        fileNeedles = names.Select(n => Encoding.Unicode.GetBytes(n + ".wav\0")).ToArray();
        pathNeedles = names.Select(n => Encoding.Unicode.GetBytes(Path.Combine(folder, "Spotify", n + ".wav"))).ToArray();
    }

    public int DetectCurrentIndex()
    {
        using var handle = Native.OpenProcess(
            ProcessAccess.QueryInformation | ProcessAccess.VirtualMemoryRead,
            false,
            processId
        );
        if (handle.IsInvalid)
        {
            return -1;
        }

        var now = DateTimeOffset.UtcNow;
        var fullScan = now >= nextPeriodicFullScan || (cachedScanRegions.Count == 0 && now >= nextRecoveryFullScan);
        var result = ScanCurrentIndex(handle, fullScan);
        if (!fullScan && result < 0 && now >= nextRecoveryFullScan)
        {
            // The audio engine can allocate a new heap region when another WAV loads. Refresh once
            // when a cached signal disappears, then back off while the game is transitioning.
            result = ScanCurrentIndex(handle, refreshRegionCache: true);
        }

        return result;
    }

    private int ScanCurrentIndex(SafeProcessHandle handle, bool refreshRegionCache)
    {
        var displayCounts = new long[trackCount];
        var fileCounts = new long[trackCount];
        var pathCounts = new long[trackCount];

        void CountRegion(long baseAddress, int regionSize, bool requirePrefix)
        {
            if (
                !Native.ReadProcessMemory(
                    handle,
                    new IntPtr(baseAddress),
                    scanBuffer,
                    regionSize,
                    out var read
                )
                || read == 0
            )
            {
                return;
            }

            if (
                requirePrefix
                && scanBuffer.AsSpan(0, read).IndexOf(prefixNeedle) < 0
            )
            {
                return;
            }

            if (refreshRegionCache)
            {
                cachedScanRegions.Add(new CachedScanRegion(baseAddress, regionSize));
            }

            if (uriMode)
            {
                var memory = scanBuffer.AsSpan(0, read);
                while (memory.IndexOf(prefixNeedle) is var start && start >= 0)
                {
                    memory = memory[(start + prefixNeedle.Length)..];
                    var characters = MemoryMarshal.Cast<byte, char>(memory[..Math.Min(1024, memory.Length)]);
                    var end = characters.IndexOf(".wav".AsSpan());
                    if (end >= 0 && lookup.TryGetValue(characters[..(end + 4)].ToString(), out var slot))
                        pathCounts[slot]++;
                }
                return;
            }

            for (var i = 0; i < trackCount; i += 1)
            {
                pathCounts[i] += CountOccurrences(scanBuffer, read, pathNeedles[i]);
                displayCounts[i] += CountOccurrences(scanBuffer, read, displayNeedles[i]);
                fileCounts[i] += CountOccurrences(scanBuffer, read, fileNeedles[i]);
            }
        }

        if (refreshRegionCache)
        {
            cachedScanRegions.Clear();
            var address = IntPtr.Zero;
            var infoSize = (nuint)Marshal.SizeOf<MEMORY_BASIC_INFORMATION>();
            while (Native.VirtualQueryEx(handle, address, out var info, infoSize) != 0)
            {
                var regionSize = checked((long)info.RegionSize);
                var nextAddress = info.BaseAddress.ToInt64() + regionSize;
                if (nextAddress <= address.ToInt64())
                {
                    break;
                }

                address = new IntPtr(nextAddress);
                if (info.State != MemoryState.Commit || info.Type != MemoryType.Private)
                {
                    continue;
                }

                if (info.Protect.HasFlag(MemoryProtect.Guard)) continue;
                var protect = info.Protect;
                var readable = protect is MemoryProtect.ReadWrite
                    or MemoryProtect.ReadOnly
                    or MemoryProtect.WriteCopy
                    or MemoryProtect.ExecuteRead
                    or MemoryProtect.ExecuteReadWrite
                    or MemoryProtect.ExecuteWriteCopy;
                if (!readable || regionSize <= 0 || regionSize > ScanRegionCapBytes)
                {
                    continue;
                }

                CountRegion(info.BaseAddress.ToInt64(), (int)regionSize, requirePrefix: true);
            }

            var now = DateTimeOffset.UtcNow;
            nextPeriodicFullScan = now + FullScanRefreshInterval;
            nextRecoveryFullScan = now + FailedSignalRefreshInterval;
        }
        else
        {
            foreach (var region in cachedScanRegions)
            {
                CountRegion(region.BaseAddress, region.RegionSize, requirePrefix: false);
            }
        }

        // Only accept a unique signal. Generic slots additionally have uniform display names.
        var byPath = Argmax(pathCounts);
        if (byPath.best >= 0 && byPath.bestCount >= 1 && byPath.bestCount > byPath.secondCount)
        {
            return byPath.best;
        }

        // For a real-title (manifest) proxy the name counts are too noisy to trust — the first slot and
        // recently-buffered slots inflate them — so when the path signal is absent (e.g. paused) report
        // "unknown" rather than play the wrong song. The generic uniform-name proxy can still fall back
        // to name counts, which are reliable when every slot shares the same short prefix.
        if (uriMode)
        {
            return -1;
        }

        var combined = new long[trackCount];
        for (var i = 0; i < trackCount; i += 1)
        {
            combined[i] = displayCounts[i] + fileCounts[i];
        }

        var byDisplay = Argmax(displayCounts);
        if (byDisplay.best >= 0 && byDisplay.bestCount >= byDisplay.secondCount + 2)
        {
            return byDisplay.best;
        }

        var bySum = Argmax(combined);
        return bySum.best >= 0 && bySum.bestCount >= bySum.secondCount + 2 ? bySum.best : -1;
    }

    private readonly record struct CachedScanRegion(long BaseAddress, int RegionSize);

    private static (int best, long bestCount, long secondCount) Argmax(long[] counts)
    {
        var best = -1;
        long bestCount = 0;
        long secondCount = 0;
        for (var i = 0; i < counts.Length; i += 1)
        {
            if (counts[i] > bestCount)
            {
                secondCount = bestCount;
                bestCount = counts[i];
                best = i;
            }
            else if (counts[i] > secondCount)
            {
                secondCount = counts[i];
            }
        }

        return (best, bestCount, secondCount);
    }

    private static long CountOccurrences(byte[] buffer, int length, byte[] needle)
    {
        if (needle.Length == 0)
        {
            return 0;
        }

        long count = 0;
        var offset = 0;
        var span = buffer.AsSpan(0, length);
        while (offset <= span.Length - needle.Length)
        {
            var index = span[offset..].IndexOf(needle);
            if (index < 0)
            {
                break;
            }

            count += 1;
            offset += index + needle.Length;
        }

        return count;
    }


}
