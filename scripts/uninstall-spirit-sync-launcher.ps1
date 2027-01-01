param(
    [ValidateNotNullOrEmpty()] [string] $GameRoot,
    [switch] $RemoveSpiritSyncFiles,
    [ValidateNotNullOrEmpty()] [string] $SteamRoot,
    [switch] $FromConsole
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'spirit-sync-install-common.ps1')

# The EXE handles prompts and retry. Direct PowerShell callers receive the original error.
trap {
    if (-not $FromConsole) { break }
    Write-SpiritSyncFailure $_
    exit $failureCode
}

function New-SpiritSyncWaveProbe {
    # A filename in a manifest does not prove that the user hasn't replaced that file.
    # Keep this check in-process. No helper executable is run from the game directory.
    if (-not ('SpiritSync.WaveProbe' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace SpiritSync {
    public sealed class WaveProbe {
        // FSCTL_QUERY_ALLOCATED_RANGES returns pairs of 64-bit offsets and lengths.
        // Sparse holes cannot contain audio. A failed or partial query always falls
        // back to checking the full stream, as on filesystems without sparse files.
        private const uint FsctlQueryAllocatedRanges = 0x000940CF;
        [DllImport("kernel32.dll")]
        private static extern bool DeviceIoControl(SafeFileHandle handle, uint control,
            long[] input, int inputSize, [Out] long[] output, int outputSize,
            out int returned, IntPtr overlapped);
        private readonly long[] ranges = new long[32];
        private readonly byte[] buffer = new byte[65536];

        public bool IsProxy(string path, long expectedBytes) {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) return false;
            using (var file = File.OpenRead(path))
            using (var reader = new BinaryReader(file)) {
                long length = file.Length;
                // Match the canonical 8 kHz mono PCM header written by SilentWav.
                if (length <= 44 || length % 2 != 0 || (expectedBytes != 0 && length != expectedBytes) ||
                    Encoding.ASCII.GetString(reader.ReadBytes(4)) != "RIFF" || reader.ReadInt32() != length - 8 ||
                    Encoding.ASCII.GetString(reader.ReadBytes(8)) != "WAVEfmt " || reader.ReadInt32() != 16 ||
                    reader.ReadInt16() != 1 || reader.ReadInt16() != 1 || reader.ReadInt32() != 8000 ||
                    reader.ReadInt32() != 16000 || reader.ReadInt16() != 2 || reader.ReadInt16() != 16 ||
                    Encoding.ASCII.GetString(reader.ReadBytes(4)) != "data" || reader.ReadInt32() != length - 44)
                    return false;

                int returned;
                if ((attributes & FileAttributes.SparseFile) == 0 ||
                    !DeviceIoControl(file.SafeFileHandle, FsctlQueryAllocatedRanges, new long[] { 0, length }, 16,
                        ranges, ranges.Length * 8, out returned, IntPtr.Zero) ||
                    returned < 16 || returned % 16 != 0 || ranges[0] != 0 || ranges[1] < 44)
                    return Silent(file, 44, length);
                for (int i = 0; i < returned / 8; i += 2) {
                    long start = ranges[i], size = ranges[i + 1];
                    if (start < 0 || start >= length || size <= 0 || size > long.MaxValue - start)
                        return Silent(file, 44, length);
                    if (!Silent(file, Math.Max(44, start), Math.Min(length, start + size))) return false;
                }
                return true;
            }
        }

        private bool Silent(FileStream file, long offset, long end) {
            file.Position = offset;
            while (offset < end) {
                int count = file.Read(buffer, 0, (int)Math.Min(buffer.Length, end - offset));
                if (count == 0) return false;
                int i = 0;
                for (; i <= count - 8; i += 8) if (BitConverter.ToInt64(buffer, i) != 0) return false;
                for (; i < count; ++i) if (buffer[i] != 0) return false;
                offset += count;
            }
            return true;
        }
    }
}
'@
    }
    return [SpiritSync.WaveProbe]::new()
}

function Test-SpiritSyncGeneratedAudio([string] $Root, [hashtable] $Snapshot) {
    # Compare the files we found with manifest entries. Never use paths from a manifest
    # to delete files. Retain the whole audio tree if anything is unfamiliar.
    $directories = [Collections.Generic.List[string]]::new()
    $files = @(Get-SpiritSyncFiles $Root $directories $Snapshot)
    # Windows PowerShell uses linguistic comparisons in @{}. Distinct U+200B/U+200C
    # ordering prefixes on identically titled tracks can then compare equal.
    $paths = [StringComparer]::OrdinalIgnoreCase
    $known = [Collections.Hashtable]::new($paths)
    $covers = [Collections.Hashtable]::new($paths)
    $folders = [Collections.Hashtable]::new($paths)
    $folders['Spotify'] = $true
    $generic = [Collections.Hashtable]::new($paths)
    $waves = [Collections.Generic.List[string]]::new()
    foreach ($item in $files) {
        if ($item -notmatch '^Spotify\\(?:[^\\]+\\)?manifest\.json$') { continue }
        $manifest = Join-Path $Root $item
        if ([IO.FileInfo]::new($manifest).Length -gt 16MB) { return $false }
        try { $list = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { return $false }
        $known[$item] = -1
        if ($list.version -eq 1 -and -not $paths.Equals($item, 'Spotify\manifest.json')) {
            $playlists = @($list)
        }
        elseif ($list.version -eq 2 -and $paths.Equals($item, 'Spotify\manifest.json') -and $list.playlists) {
            $playlists = $list.playlists
        }
        else { return $false }
        foreach ($playlist in $playlists) {
            if (-not $playlist.tracks -or $playlist.source -notmatch '^spotify:(liked|queue|(playlist|album):[a-z0-9]+)$') {
                return $false
            }
            $folder = [IO.Path]::GetDirectoryName($item)
            if ($list.version -eq 2) {
                if ($playlist.folder -notmatch '^[^\\/:*?"<>|]+$') { return $false }
                $folder += "\$($playlist.folder)"
                if ($null -ne $playlist.cover) {
                    if (-not [StringComparer]::Ordinal.Equals($playlist.cover.file, 'cover.png') -or
                        $playlist.cover.sha256 -cnotmatch '^[0-9a-f]{64}$') { return $false }
                    $covers["$folder\cover.png"] = $playlist.cover.sha256
                }
            }
            if ($folders.ContainsKey($folder)) { return $false }
            $folders[$folder] = $true
            foreach ($track in $playlist.tracks) {
                if ($track.file -notmatch '^[^\\/:*?"<>|]+\.wav$' -or $track.uri -notmatch '^spotify:track:[a-z0-9]+$') {
                    return $false
                }
                if ($list.version -eq 2 -and $track.bytes -le 44) { return $false }
                $file = "$folder\$($track.file)"
                if ($known.ContainsKey($file)) { return $false }
                $known[$file] = [long] $track.bytes
            }
        }
    }
    foreach ($item in $files) {
        if ($covers.ContainsKey($item)) {
            # Only hash the enumerated path. Never follow a path supplied by JSON.
            if (-not [StringComparer]::Ordinal.Equals([IO.Path]::GetFileName($item), 'cover.png')) { return $false }
            $cover = [IO.Path]::Combine($Root, $item)
            $size = [IO.FileInfo]::new($cover).Length
            if ($size -eq 0 -or $size -gt 1MB -or (Get-SpiritSyncHash $cover) -ne $covers[$item]) { return $false }
            continue
        }
        if ($paths.Equals($item, '.sync.lock') -and [IO.FileInfo]::new((Join-Path $Root $item)).Length -eq 0) { continue }
        if ($known.ContainsKey($item)) {
            if ($item.EndsWith('.wav', [StringComparison]::OrdinalIgnoreCase)) { $waves.Add($item) }
            continue
        }
        if ($item -match '^(Spotify\\[^\\]+)\\Spotify (0[1-9]|1[0-2])\.wav$') {
            $generic[$Matches[1]]++
            $folders[$Matches[1]] = $true
            $known[$item] = 57600044
            $waves.Add($item)
            continue
        }
        return $false
    }
    if ($generic.Values | Where-Object { $_ -ne 12 }) { return $false }
    # Keep unknown directories even if empty, including interrupted update journals.
    foreach ($directory in $directories) {
        if (-not $folders.ContainsKey($directory)) { return $false }
    }
    if (-not $waves.Count) { return $true }
    $probe = New-SpiritSyncWaveProbe
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $checked = 0
    if ($waves.Count -ge 500) { Write-Host "Verifying $($waves.Count) audio files. Large libraries may take a minute." }
    foreach ($item in $waves) {
        if (-not $probe.IsProxy([IO.Path]::Combine($Root, $item), $known[$item])) { return $false }
        $checked++
        if ($timer.ElapsedMilliseconds -ge 2000) {
            Write-Host "Checked $checked of $($waves.Count) audio files..."
            $timer.Restart()
        }
    }
    return $true
}

$failureCode = 2
$GameRoot = Get-SpiritSyncGameRoot $GameRoot $SteamRoot
$failureCode = 1
Write-Host "Spirit City folder: $GameRoot"
$install = Join-Path $GameRoot 'SpiritSync'
Invoke-SpiritSyncChange $GameRoot {
    param($work, $undo)
    $plan = Get-SpiritSyncLauncherPlan $GameRoot -Restore
    if ($RemoveSpiritSyncFiles) {
        $prior = Get-SpiritSyncInstallation $GameRoot
        if ($prior) {
            $remove = $prior.Entries + $spiritSyncUserFiles
            $audio = Join-Path $install 'CustomAudio'
            try {
                Assert-SpiritSyncChild $GameRoot $audio
                if ([IO.Directory]::Exists($audio)) {
                    Write-Host 'Checking generated music and cover art before removal...'
                    $snapshot = [Collections.Hashtable]::new([StringComparer]::Ordinal)
                    if (Test-SpiritSyncGeneratedAudio $audio $snapshot) {
                        Write-Host 'Verification complete. Removing generated files...'
                        $remove += 'CustomAudio'
                    }
                    else { Write-Warning "Keeping unrecognized files in $audio" }
                }
            }
            catch { Write-Warning "Could not verify $audio. Leaving it intact." }
            Assert-SpiritSyncStopped $GameRoot
            foreach ($name in $remove) {
                $path = Join-Path $install $name
                if (Test-Path -LiteralPath $path) {
                    if ($spiritSyncUserFiles -contains $name -and [IO.Directory]::Exists($path)) {
                        throw "Unexpected directory in place of a Spirit Sync user file: $path"
                    }
                    $staged = Join-Path $work "old\$name"
                    Move-SpiritSyncItem $GameRoot $path $staged $undo
                    if ($name -eq 'CustomAudio') { Assert-SpiritSyncStagedFolder $staged $snapshot 'Custom audio' }
                    elseif ($prior.Snapshots.ContainsKey($name)) { Assert-SpiritSyncStagedFolder $staged $prior.Snapshots[$name] }
                    elseif ([IO.Directory]::Exists($staged)) { throw "Unexpected directory in place of $path." }
                }
            }
            $settings = Join-Path $GameRoot 'spirit-sync.env'
            if ($prior.OwnsEnv -and [IO.File]::Exists($settings)) {
                Move-SpiritSyncItem $GameRoot $settings (Join-Path $work 'spirit-sync.env') $undo
            }
        }
    }
    Set-SpiritSyncLauncher $plan $work
    if ($RemoveSpiritSyncFiles -and $prior -and [IO.Directory]::Exists($install)) {
        # Hold the lock until cleanup is complete. Only an empty directory
        # owned by this installation can be removed here.
        try {
            Assert-SpiritSyncChild $GameRoot $install
            [IO.Directory]::Delete($install)
        }
        catch { Write-Host "Kept additional files in $install." }
    }
}
Write-Host 'Spirit Sync launcher uninstalled. The original Steam launcher is in place.'
if (-not $RemoveSpiritSyncFiles) { Write-Host 'Kept the Spirit Sync files, settings and sign-in.' }
Write-Host 'Remove the Spirit Sync launch option from Steam if you previously configured one.'
