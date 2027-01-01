# Shared by Windows PowerShell 5.1 (the EXE wrappers) and PowerShell 7.
# Keep this file ASCII. Installation paths, file names and user settings can be Unicode.

function Write-SpiritSyncFailure($Failure) {
    $cause = $Failure.Exception.GetBaseException()
    [Console]::Error.WriteLine($cause.Message)
    if (($cause.HResult -band 0xffff) -in 5,32,33,1175) {
        [Console]::Error.WriteLine('Close the game and any open files, wait for Steam updates to finish, then check that the folder is writable.')
    }
}

function Assert-SpiritSyncPlainPath([string] $Path) {
    try { $attributes = [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return }
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to modify a link or junction: $Path"
    }
}

function Assert-SpiritSyncChild([string] $Root, [string] $Path) {
    $parent = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
    $absolute = [IO.Path]::GetFullPath($Path)
    if (-not $absolute.StartsWith($parent, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to modify a path outside $parent"
    }
    # Walk from parent to child. Looking up a leaf first could already cross a junction.
    $cursor = $parent
    foreach ($segment in $absolute.Substring($parent.Length).Split('\')) {
        if (-not $segment) { continue }
        $cursor = [IO.Path]::Combine($cursor, $segment)
        Assert-SpiritSyncPlainPath $cursor
    }
}

function Get-SpiritSyncFiles([string] $Root, [Collections.Generic.List[string]] $Directories, [hashtable] $Snapshot) {
    # Inspect each child before descending. A recursive wildcard can follow a junction.
    if (-not [IO.Directory]::Exists($Root)) { throw "Required folder is missing: $Root" }
    $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $pending.Push([IO.DirectoryInfo]::new($Root))
    while ($pending.Count) {
        $directory = $pending.Pop()
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to traverse a junction: $directory"
        }
        foreach ($entry in $directory.EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to traverse a link: $entry"
            }
            $relative = $entry.FullName.Substring($Root.Length + 1)
            if ($null -ne $Snapshot) {
                # Capture the metadata returned by enumeration. A second pass after
                # staging detects additions and edits made during a long audio scan.
                $stamp = if ($entry -is [IO.DirectoryInfo]) { 'folder' }
                         else { "$($entry.Length)/$($entry.LastWriteTimeUtc.Ticks)" }
                $Snapshot.Add($relative, $stamp)
            }
            if ($entry -is [IO.DirectoryInfo]) {
                if ($null -ne $Directories) { $Directories.Add($relative) }
                $pending.Push($entry)
            }
            else { $relative }
        }
    }
}

function Assert-SpiritSyncStagedFolder([string] $Root, [hashtable] $Expected, [string] $Label = 'Spirit Sync files') {
    # The live folder could change during preflight, especially while verifying a
    # large audio library. Check again after staging, while rollback is possible.
    $current = [Collections.Hashtable]::new([StringComparer]::Ordinal)
    $null = Get-SpiritSyncFiles $Root -Snapshot $current
    $message = "$Label changed during setup. Wait for file changes to finish and try again."
    if ($current.psbase.Count -ne $Expected.psbase.Count) { throw $message }
    foreach ($item in $current.GetEnumerator()) {
        if ($item.Value -ne $Expected[$item.Key]) { throw $message }
    }
}

function Remove-SpiritSyncWorkFolder([string] $Root, [string] $Path) {
    Assert-SpiritSyncChild $Root $Path
    if ([IO.Directory]::Exists($Path)) {
        $null = Get-SpiritSyncFiles $Path
        Remove-Item -LiteralPath $Path -Force -Recurse
    }
}

function Find-SpiritSyncGameRoot([string] $SteamRoot) {
    # An explicit Steam root is self-contained. Never fall back to another installation.
    $steamFolders = @($SteamRoot)
    if (-not $SteamRoot) {
        $steamFolders = @(
            ([Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\Software\Valve\Steam', 'SteamPath', $null))
            ([Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Valve\Steam', 'InstallPath', $null))
            ([Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\Valve\Steam', 'InstallPath', $null))
            (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Steam')
        )
    }
    $libraries = @{}
    foreach ($steam in $steamFolders) {
        if (-not $steam) { continue }
        $library = [IO.Path]::GetFullPath($steam)
        $vdf = [IO.Path]::Combine($library, 'steamapps\libraryfolders.vdf')
        try { Assert-SpiritSyncChild ([IO.Path]::GetPathRoot($library)) $vdf }
        catch { continue }
        if (-not [IO.Directory]::Exists($library)) { continue }
        $libraries[$library] = $true
        if (-not [IO.File]::Exists($vdf)) { continue }
        foreach ($line in [IO.File]::ReadLines($vdf)) {
            # Current "path" entries and older numeric entries. Only use absolute local paths.
            if ($line -match '^\s*"(?:path|\d+)"\s+"([a-z]:[\\/][^"]*)"') {
                $path = $Matches[1].Replace('\\','\')
                try { $libraries[[IO.Path]::GetFullPath($path)] = $true }
                catch { continue }
            }
        }
    }
    $games = @()
    foreach ($library in $libraries.Keys) {
        $apps = [IO.Path]::Combine($library, 'steamapps')
        $name = 'Spirit City Lofi Sessions'
        $manifest = [IO.Path]::Combine($apps, 'appmanifest_2113850.acf')
        try { Assert-SpiritSyncChild ([IO.Path]::GetPathRoot($library)) $manifest }
        catch { continue }
        if (-not [IO.Directory]::Exists($apps)) { continue }
        if ([IO.File]::Exists($manifest)) {
            foreach ($line in [IO.File]::ReadLines($manifest)) {
                if ($line -match '^\s*"installdir"\s+"([^"]+)"') {
                    $name = $Matches[1]
                    break
                }
            }
        }
        if ($name -match '[\\/:*?"<>|]|[. ]$') { continue }
        $candidate = Join-Path $apps "common\$name"
        $shipping = Join-Path $candidate 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'
        try { Assert-SpiritSyncChild $apps $shipping }
        catch { continue }
        if ([IO.File]::Exists($shipping) -and $games -notcontains $candidate) { $games += $candidate }
    }
    if ($games.Count -gt 1) {
        throw ("More than one Spirit City installation was found. Choose one with --game-root." +
            [Environment]::NewLine + ($games -join [Environment]::NewLine))
    }
    if (-not $games.Count) {
        throw 'Could not find Spirit City. In Steam, open Manage > Browse local files for Spirit City and use that folder with --game-root.'
    }
    return $games[0]
}

function Get-SpiritSyncGameRoot([string] $GameRoot, [string] $SteamRoot) {
    if ($SteamRoot -and $GameRoot) { throw 'Specify either --game-root or --steam-root.' }
    if (-not $GameRoot) { $GameRoot = Find-SpiritSyncGameRoot $SteamRoot }
    $root = [IO.Path]::GetFullPath($GameRoot).TrimEnd('\')
    Assert-SpiritSyncChild ([IO.Path]::GetPathRoot($root)) $root
    if (-not $root -or -not [IO.Directory]::Exists($root)) { throw "Game folder not found: $GameRoot" }
    $shipping = Join-Path $root 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'
    Assert-SpiritSyncChild $root $shipping
    if (-not [IO.File]::Exists($shipping)) {
        throw "Spirit City is missing from $root. In Steam, open Manage > Browse local files or verify the game's files."
    }
    foreach ($name in 'SpiritCity.exe', 'SpiritCityBackup.exe', 'SpiritCitySteamBackup.exe', 'spirit-sync.env',
        'SpiritSync', 'SpiritSync\SpiritCity.exe', 'SpiritSync\package.json', 'SpiritSync\.installed-files.json') {
        $path = Join-Path $root $name
        Assert-SpiritSyncChild $root $path
        if (($name -eq 'SpiritSync' -and [IO.File]::Exists($path)) -or
            ($name -ne 'SpiritSync' -and [IO.Directory]::Exists($path))) {
            throw "Unexpected file or folder at $path. No changes were made."
        }
    }
    return $root
}

function Assert-SpiritSyncStopped([string] $GameRoot, [switch] $Repair) {
    $folder = Join-Path $GameRoot 'SpiritSync'
    $paths = @(
        (Join-Path $GameRoot 'SpiritCity.exe'),
        (Join-Path $GameRoot 'SpiritCityBackup.exe'),
        (Join-Path $GameRoot 'SpiritCitySteamBackup.exe'),
        (Join-Path $GameRoot 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'),
        (Join-Path $folder 'SpiritCityRuntimePatch.exe')
    )
    # The installed launcher can call the repair script on itself. Repair only swaps the root copy.
    if (-not $Repair) { $paths += Join-Path $folder 'SpiritCity.exe' }
    $games = Get-Process -Name 'SpiritCity','SpiritCityBackup','SpiritCitySteamBackup','SpiritCity-Win64-Shipping','SpiritCityRuntimePatch' -ErrorAction SilentlyContinue
    foreach ($game in $games) {
        if ($paths -contains $game.Path) { throw 'Close Spirit City and Spirit Sync before changing this installation.' }
    }
    $server = Join-Path $folder 'dist\server.js'
    $bundled = Join-Path $folder 'node.exe'
    foreach ($node in Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'") {
        if ($node.ExecutablePath -eq $bundled -or
            ($node.CommandLine -and $node.CommandLine.Replace('/', '\').IndexOf($server, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            throw 'Close the Spirit Sync bridge before changing this installation.'
        }
    }
}

function Test-SpiritSyncStock([string] $Path) {
    if (-not [IO.File]::Exists($Path)) { return $false }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    return $info.OriginalFilename -eq 'BootstrapPackagedGame-Win64-Shipping.exe' -and $info.ProductName -eq 'BootstrapPackagedGame'
}

function Get-SpiritSyncHash([string] $Path) {
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [IO.File]::OpenRead($Path)
        return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
    }
    finally {
        if ($stream) { $stream.Dispose() }
        $hash.Dispose()
    }
}

function Test-SpiritSyncSameFile([string] $First, [string] $Second) {
    return [IO.File]::Exists($First) -and [IO.File]::Exists($Second) -and
        ([IO.FileInfo]::new($First).Length -eq [IO.FileInfo]::new($Second).Length) -and
        ((Get-SpiritSyncHash $First) -eq (Get-SpiritSyncHash $Second))
}

function Get-SpiritSyncLauncherPlan([string] $GameRoot, [switch] $Restore) {
    $rootExe = Join-Path $GameRoot 'SpiritCity.exe'
    $first = Join-Path $GameRoot 'SpiritCityBackup.exe'
    $updated = Join-Path $GameRoot 'SpiritCitySteamBackup.exe'
    $installed = Join-Path $GameRoot 'SpiritSync\SpiritCity.exe'
    $plan = @{ Destination = $rootExe; Backup = $null; Source = $null; OriginalHash = $null }
    if ([IO.File]::Exists($rootExe)) {
        $plan.OriginalHash = Get-SpiritSyncHash $rootExe
    }

    if (Test-SpiritSyncStock $rootExe) {
        # Steam may already have restored an even newer build. Never roll it back on uninstall.
        if ($Restore) { return $plan }
        if (-not [IO.File]::Exists($first) -and -not [IO.File]::Exists($updated)) {
            $plan.Backup = $first
        }
        else {
            $current = if ([IO.File]::Exists($updated)) { $updated } else { $first }
            if (-not (Test-SpiritSyncSameFile $rootExe $current)) {
                if ([IO.File]::Exists($updated) -and -not (Test-SpiritSyncStock $updated)) {
                    throw "Unrecognized Steam backup. No files were changed: $updated"
                }
                if ([IO.File]::Exists($updated)) {
                    $plan.BackupHash = Get-SpiritSyncHash $updated
                }
                $plan.Backup = $updated
            }
        }
    }
    else {
        if ([IO.File]::Exists($rootExe) -and -not (Test-SpiritSyncSameFile $rootExe $installed)) {
            # A missing or stale sidecar can be repaired only if the root
            # still matches our installation record.
            $recordPath = Join-Path $GameRoot 'SpiritSync\.installed-files.json'
            $savedHash = $null
            if ([IO.File]::Exists($recordPath)) {
                $savedHash = (Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8 | ConvertFrom-Json).launcherHash
            }
            if ($savedHash -isnot [string] -or $savedHash -ne $plan.OriginalHash) {
                throw "Unrecognized SpiritCity.exe. Verify the game in Steam before continuing."
            }
        }
        if ([IO.File]::Exists($rootExe)) { Assert-SpiritSyncBinary $rootExe 'SpiritCity.dll' }
        $stock = if ([IO.File]::Exists($updated)) { $updated } else { $first }
        if (-not (Test-SpiritSyncStock $stock)) {
            throw 'No verified original launcher is available. Verify the game in Steam first.'
        }
        if ($Restore) {
            $plan.Source = $stock
            $plan.SourceHash = Get-SpiritSyncHash $stock
            return $plan
        }
    }
    $plan.Source = $installed
    return $plan
}

function Invoke-SpiritSyncFileChange([scriptblock] $Operation) {
    # Windows can briefly hold newly written directories or recently closed executables.
    # Retry only sharing/access errors. A persistent lock must still trigger rollback.
    for ($attempt = 0; ; $attempt++) {
        try { & $Operation; return }
        catch {
            $code = $_.Exception.GetBaseException().HResult -band 0xffff
            if ($attempt -ge 6 -or $code -notin 5,32,33,1175) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}

function Copy-SpiritSyncLauncher(
    [string] $Source, [string] $Destination, [string] $Work,
    [string] $ExpectedHash, [string] $SourceHash
) {
    $root = [IO.Path]::GetDirectoryName($Work)
    Assert-SpiritSyncChild $root $Source
    Assert-SpiritSyncChild $root $Destination
    if ($ExpectedHash -and $ExpectedHash -eq $SourceHash) {
        if ((Get-SpiritSyncHash $Source) -ne $SourceHash -or (Get-SpiritSyncHash $Destination) -ne $ExpectedHash) {
            throw 'The launcher changed during setup. Let Steam finish updating and try again.'
        }
        return
    }
    $stage = Join-Path $Work ([IO.Path]::GetRandomFileName())
    [IO.File]::Copy($Source, $stage)
    if ($SourceHash -and (Get-SpiritSyncHash $stage) -ne $SourceHash) {
        throw 'The launcher source changed during setup. Let Steam finish updating and try again.'
    }
    Invoke-SpiritSyncFileChange {
        # A create-only move also protects the original SpiritCityBackup.exe from races.
        if (-not $ExpectedHash) { [IO.File]::Move($stage, $Destination); return }
        Assert-SpiritSyncPlainPath $Destination
        if ((Get-SpiritSyncHash $Destination) -ne $ExpectedHash) {
            throw "The launcher changed during installation. Let Steam finish updating and try again."
        }
        [IO.File]::Replace($stage, $Destination, [NullString]::Value)
    }
}

function Set-SpiritSyncLauncher([hashtable] $Plan, [string] $Work) {
    if (-not $Plan.Source) {
        # If Steam had already restored the game we have no copy to commit.
        # Do not remove a working bridge if its replacement disappeared.
        Assert-SpiritSyncPlainPath $Plan.Destination
        if (-not (Test-SpiritSyncStock $Plan.Destination)) {
            throw 'The Steam launcher changed during setup. Verify the game in Steam and try again.'
        }
        return
    }
    if ($Plan.Backup) {
        Write-Host "Preserving Steam launcher in $($Plan.Backup)"
        Copy-SpiritSyncLauncher $Plan.Destination $Plan.Backup $Work $Plan.BackupHash $Plan.OriginalHash
    }
    Copy-SpiritSyncLauncher $Plan.Source $Plan.Destination $Work $Plan.OriginalHash $Plan.SourceHash
}

function Move-SpiritSyncItem([string] $Root, [string] $Source, [string] $Destination, $Undo) {
    Invoke-SpiritSyncFileChange {
        Assert-SpiritSyncChild $Root $Source
        Assert-SpiritSyncChild $Root $Destination
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination)) | Out-Null
        if ([IO.Directory]::Exists($Source)) { [IO.Directory]::Move($Source, $Destination) }
        else { [IO.File]::Move($Source, $Destination) }
    }
    if ($null -ne $Undo) { $Undo.Push(@{ Source = $Destination; Destination = $Source }) }
}

function Invoke-SpiritSyncChange([string] $GameRoot, [scriptblock] $Action, [switch] $Repair) {
    $lockFile = Join-Path $GameRoot '.spirit-sync.install.lock'
    try {
        $lock = [IO.FileStream]::new($lockFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
            [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    }
    catch {
        if (Test-Path -LiteralPath $lockFile) { throw 'Another Spirit Sync installation or repair is in progress. Wait for it to finish, then retry.' }
        throw
    }
    $work = Join-Path $GameRoot ('.ss-' + [IO.Path]::GetRandomFileName())
    $appFolder = Join-Path $GameRoot 'SpiritSync'
    $hadAppFolder = [IO.Directory]::Exists($appFolder)
    $undo = [Collections.Generic.Stack[hashtable]]::new()
    $clean = $false
    try {
        Assert-SpiritSyncStopped $GameRoot -Repair:$Repair
        Assert-SpiritSyncChild $GameRoot $work
        if (Test-Path -LiteralPath $work) { throw "Temporary path is already present: $work" }
        [IO.Directory]::CreateDirectory($work) | Out-Null
        $clean = $true
        & $Action $work $undo
    }
    catch {
        $failure = $_
        while ($undo.Count) {
            $step = $undo.Pop()
            try { Move-SpiritSyncItem $GameRoot $step.Source $step.Destination $null }
            catch {
                $clean = $false
                Write-Warning "Could not restore $($step.Destination). Recovery files are in $work"
            }
        }
        if ($clean -and -not $hadAppFolder -and [IO.Directory]::Exists($appFolder)) {
            # Delete only an empty directory created during a failed first install.
            try {
                Assert-SpiritSyncChild $GameRoot $appFolder
                [IO.Directory]::Delete($appFolder)
            }
            catch { Write-Warning "Additional files were kept in $appFolder." }
        }
        throw $failure
    }
    finally {
        try {
            if ($clean) { Remove-SpiritSyncWorkFolder $GameRoot $work }
        }
        catch { Write-Warning "Could not clean the temporary installation folder: $work" }
        $lock.Dispose()
    }
}

$spiritSyncCodeFolders = @('dist','public','node_modules','scripts')
# Node.js v24.24.0 win-x64. The executable hash is also published at
# https://nodejs.org/en/blog/release/v24.24.0. LICENSE comes from the same verified archive.
$spiritSyncNodeHashes = @{
    'node.exe' = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'
    'NODE-LICENSE.txt' = '64baf6633cdbe45fcb8c0cabcb9c278b325b1ff1f828b51481d4e4e2b4c8c7c6'
}
$spiritSyncCodeFiles = @('package.json','package-lock.json','SpiritCity.exe','SpiritCityRuntimePatch.exe','.installed-files.json') + @($spiritSyncNodeHashes.Keys)
$spiritSyncUserFiles = @('.spotify-tokens.json','.spirit-sync-native-export.json','spirit-sync.log')

function Assert-SpiritSyncUserPaths([string] $GameRoot) {
    $install = Join-Path $GameRoot 'SpiritSync'
    foreach ($name in $spiritSyncUserFiles + @('CustomAudio','CustomAudio\Spotify')) {
        $path = Join-Path $install $name
        Assert-SpiritSyncChild $GameRoot $path
        if ($spiritSyncUserFiles -contains $name) {
            if ([IO.Directory]::Exists($path)) { throw "Expected a file at $path. No changes were made." }
        }
        elseif ([IO.File]::Exists($path)) { throw "Expected a folder at $path. No changes were made." }
    }
}

function Assert-SpiritSyncNodeFile([string] $Path, [string] $Hash) {
    Assert-SpiritSyncPlainPath $Path
    if (-not $Hash -or -not [IO.File]::Exists($Path) -or (Get-SpiritSyncHash $Path) -ne $Hash) {
        throw "Missing or unrecognized Node.js file. No changes were made: $Path"
    }
}

function Assert-SpiritSyncSystemNode {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node -or [Diagnostics.FileVersionInfo]::GetVersionInfo($node.Source).FileMajorPart -lt 22) {
        throw 'This build requires Node.js 22 or newer on PATH. Install Node.js or use the standard Spirit Sync release with Node.js included.'
    }
}

function Assert-SpiritSyncPackage([string] $Folder) {
    $package = Get-Content -LiteralPath (Join-Path $Folder 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($package.name -ne 'spirit-sync-spotify-integration') {
        throw "Expected the Spirit Sync package in $Folder"
    }
}

function Assert-SpiritSyncBinary([string] $Path, [string] $OriginalName) {
    Assert-SpiritSyncPlainPath $Path
    if (-not [IO.File]::Exists($Path) -or [Diagnostics.FileVersionInfo]::GetVersionInfo($Path).OriginalFilename -ne $OriginalName) {
        throw "Missing or unrecognized Spirit Sync binary: $Path"
    }
}

function Get-SpiritSyncInventory([string] $Folder, [hashtable] $Snapshots) {
    foreach ($dir in $spiritSyncCodeFolders) {
        $path = Join-Path $Folder $dir
        if ([IO.Directory]::Exists($path)) {
            $stamp = $null
            if ($null -ne $Snapshots) {
                $stamp = [Collections.Hashtable]::new([StringComparer]::Ordinal)
                $Snapshots[$dir] = $stamp
            }
            foreach ($item in Get-SpiritSyncFiles $path -Snapshot $stamp) { "$dir\$item" }
        }
    }
}

function Get-SpiritSyncPackageIndex([string] $Folder, [switch] $SkipModules) {
    # Detect interrupted extractions and leftover app files from older ZIPs. Only
    # enumerate our own directories, never resolve an input path from the index.
    foreach ($dir in 'dist','public','node_modules') {
        if ($SkipModules -and $dir -eq 'node_modules') { continue }
        $path = Join-Path $Folder $dir
        foreach ($name in Get-SpiritSyncFiles $path) {
            $size = [IO.FileInfo]::new([IO.Path]::Combine($path, $name)).Length
            "$dir\$name|$size"
        }
    }
}

function Assert-SpiritSyncPackageIndex([string] $Folder, [string] $Index, [switch] $SkipModules) {
    $message = 'The release has missing or unexpected files. Extract the entire ZIP into a new empty folder and run the installer there.'
    if (-not [IO.File]::Exists($Index)) { throw $message }
    $expected = [Collections.Hashtable]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in [IO.File]::ReadAllLines($Index)) {
        if ($SkipModules -and $line.StartsWith('node_modules\')) { continue }
        $expected[$line] = $true
    }
    foreach ($file in Get-SpiritSyncPackageIndex $Folder -SkipModules:$SkipModules) {
        if (-not $expected.ContainsKey($file)) { throw $message }
        $expected.Remove($file)
    }
    if ($expected.Count) { throw $message }
}

function Get-SpiritSyncInstallation([string] $GameRoot, [switch] $RequireComplete) {
    $folder = Join-Path $GameRoot 'SpiritSync'
    $existing = @()
    foreach ($entry in $spiritSyncCodeFiles + $spiritSyncCodeFolders) {
        $path = Join-Path $folder $entry
        Assert-SpiritSyncChild $GameRoot $path
        if (Test-Path -LiteralPath $path) {
            if ([IO.Directory]::Exists($path) -ne ($spiritSyncCodeFolders -contains $entry)) {
                throw "Unexpected file or directory in the application folder: $path"
            }
            $existing += $entry
        }
    }
    $incomplete = 'The installation is incomplete. Reinstall Spirit Sync from a complete package.'
    if ($RequireComplete) {
        foreach ($name in $spiritSyncCodeFiles + $spiritSyncCodeFolders) {
            if ($existing -notcontains $name -and -not $spiritSyncNodeHashes.ContainsKey($name)) { throw $incomplete }
        }
    }
    if (-not $existing.Count) { return $null }
    if ($existing -contains 'package.json') { Assert-SpiritSyncPackage $folder }
    elseif ($existing -notcontains '.installed-files.json') {
        throw "Could not identify the existing SpiritSync folder. No files were changed: $folder"
    }
    if ($existing -contains 'SpiritCity.exe') {
        Assert-SpiritSyncBinary (Join-Path $folder 'SpiritCity.exe') 'SpiritCity.dll'
    }
    if ($existing -contains 'SpiritCityRuntimePatch.exe') {
        Assert-SpiritSyncBinary (Join-Path $folder 'SpiritCityRuntimePatch.exe') 'SpiritCityRuntimePatch.dll'
    }
    $inventory = [Collections.Hashtable]::new([StringComparer]::OrdinalIgnoreCase)
    $record = $null
    $legacy = $existing -notcontains '.installed-files.json'
    if ($legacy) {
        if ($existing -notcontains 'SpiritCity.exe' -or $existing -notcontains 'SpiritCityRuntimePatch.exe') {
            throw "Could not verify the old installation in $folder. Use --keep-files to restore the game only."
        }
        # Known application files from installations made before the inventory was added.
        foreach ($name in 'config','nativeExport','nativeImport','pkce','server','spotify','tokenStore') {
            $inventory["dist\$name.js"] = $true
        }
        foreach ($name in 'export.html','export.js','index.html','ingame.html','player.js','styles.css') {
            $inventory["public\$name"] = $true
        }
        # Old releases did not track individual dependency files. Only recognize package
        # directories named by the installed npm lock and the original npm command shims.
        $modules = [Collections.Hashtable]::new([StringComparer]::OrdinalIgnoreCase)
        if ($existing -contains 'node_modules' -and $existing -contains 'package-lock.json') {
            $lockText = [IO.File]::ReadAllText((Join-Path $folder 'package-lock.json'))
            foreach ($match in [regex]::Matches($lockText, '"node_modules/((?:@[^/"]+/)?[^/"]+)"\s*:\s*\{')) {
                $modules[$match.Groups[1].Value.Replace('/', '\')] = $true
            }
        }
    }
    else {
        $record = Get-Content -LiteralPath (Join-Path $folder '.installed-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.files -isnot [array] -or $record.ownsEnv -isnot [bool]) {
            throw 'The Spirit Sync install record is incomplete. Use --keep-files to restore the game only.'
        }
        foreach ($name in $record.files) {
            if ($name -isnot [string] -or $inventory.ContainsKey($name)) { throw 'Invalid Spirit Sync install record.' }
            $inventory[$name] = $true
        }
        if (-not $inventory.ContainsKey('dist\server.js') -or -not $inventory.ContainsKey('scripts\repair-spirit-sync-launcher.ps1')) {
            throw 'The Spirit Sync install record is incomplete. Use --keep-files to restore the game only.'
        }
    }
    foreach ($name in $spiritSyncNodeHashes.Keys) {
        if ($existing -contains $name) {
            # Only replace a runtime we previously installed and that has not been changed.
            Assert-SpiritSyncNodeFile (Join-Path $folder $name) $record.node.$name
        }
        elseif ($RequireComplete -and $record.node) { throw $incomplete }
    }
    $snapshots = @{}
    $files = @(Get-SpiritSyncInventory $folder $snapshots)
    foreach ($name in $files) {
        if ($legacy -and $name.StartsWith('node_modules\')) {
            if ($name -eq 'node_modules\.package-lock.json' -or $name -match '^node_modules\\\.bin\\(esbuild|tsc|tsserver|tsx)(\.cmd|\.ps1)?$') { continue }
            if ($name -match '^node_modules\\((?:@[^\\]+\\)?[^\\]+)\\' -and $modules.ContainsKey($Matches[1])) { continue }
        }
        if (-not $inventory.ContainsKey($name)) {
            throw "Unexpected file in the application folders. Move it to a safe location first: $folder\$name"
        }
    }
    if ($RequireComplete) {
        if ($files.Count -ne $inventory.psbase.Count) { throw $incomplete }
        foreach ($name in 'public\ingame.html','public\index.html','node_modules\express\package.json','scripts\spirit-sync-install-common.ps1') {
            if (-not $inventory.ContainsKey($name)) { throw $incomplete }
        }
    }
    return @{
        Entries = $existing
        Files = $files
        Snapshots = $snapshots
        Record = $record
        OwnsEnv = -not $legacy -and $record.ownsEnv
    }
}
