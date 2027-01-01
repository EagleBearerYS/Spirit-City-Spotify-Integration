# Source-only build helpers. Both publishing and a source install start from fresh output.
$spiritSyncDotNet = '10.0.16'

function Assert-SpiritSyncTemplate([string] $Repo, [string] $Name) {
    $file = Join-Path $Repo $Name
    Assert-SpiritSyncChild $Repo $file
    foreach ($line in [IO.File]::ReadAllLines($file)) {
        if ($line -match '^\s*(?:#.*)?$') { continue }
        if ($line -notmatch '^\s*([a-z0-9_]+)\s*=\s*(.*?)\s*$') { throw "Unexpected entry in $Name." }
        $key = $Matches[1]
        $value = $Matches[2].Trim('"',"'")
        $defaults = @{
            PORT = '8012'
            SPOTIFY_CLIENT_ID = ''; ClientID = ''
            SPOTIFY_REDIRECT_URI = 'http://127.0.0.1:8012/auth/callback'
            SPOTIFY_DEVICE_NAME = 'Spirit Sync'; SpotifyDeviceName = 'Spirit Sync'
            SPOTIFY_PLAYBACK_MODE = 'remote'; SpotifyPlaybackMode = 'remote'
            SPIRIT_SYNC_EXTERNAL_URL = 'http://127.0.0.1:8012/spirit-sync'
            TOKEN_STORE_PATH = '.spotify-tokens.json'
        }
        if (-not $defaults.ContainsKey($key) -or $defaults[$key] -cne $value) {
            throw "Refusing to ship a custom value or unsupported setting in $Name ($key)."
        }
    }
}

function Add-SpiritSyncNode([string] $Work, [string] $Target) {
    # Pin both the archive and the executable to a versioned OpenJS release.
    # Never redistribute a random executable discovered on the build machine's PATH.
    $version = 'v24.24.0'
    $archiveHash = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    $folder = "node-$version-win-x64"
    $url = "https://nodejs.org/dist/$version/$folder.zip"
    $archive = Join-Path $Work 'node.zip'
    $ProgressPreference = 'SilentlyContinue'
    Write-Host "Downloading Node.js $version from nodejs.org..."
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 180
    Assert-SpiritSyncNodeFile $archive $archiveHash
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        foreach ($name in $spiritSyncNodeHashes.Keys) {
            $entry = if ($name -eq 'node.exe') { 'node.exe' } else { 'LICENSE' }
            $file = Join-Path $Target "bin\$name"
            [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry("$folder/$entry"), $file)
            Assert-SpiritSyncNodeFile $file $spiritSyncNodeHashes[$name]
        }
    }
    finally { $zip.Dispose() }

    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $Target 'bin\node.exe')
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=OpenJS Foundation,') {
        throw "Node.js $version does not have a valid OpenJS Foundation signature."
    }
}

function Publish-SpiritSyncBinary([string] $Repo, [string] $Work, [string] $Project, [string] $Target) {
    $projectFile = Join-Path $Repo "tools\$Project\$Project.csproj"
    $output = Join-Path $Work "publish\$Project"
    $version = (Get-Content -LiteralPath (Join-Path $Repo 'package.json') -Raw | ConvertFrom-Json).version
    & dotnet publish $projectFile -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:DebugType=none `
        "-p:RuntimeFrameworkVersion=$spiritSyncDotNet" "-p:Version=$version" -p:IncludeSourceRevisionInInformationalVersion=false `
        --artifacts-path (Join-Path $Work 'dotnet') -o $output
    if ($LASTEXITCODE -ne 0) { throw "Publishing $Project failed with exit code $LASTEXITCODE." }
    $file = Join-Path $output ([IO.Path]::GetFileName($Target))
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Target)) | Out-Null
    [IO.File]::Copy($file, $Target)
}

function Add-SpiritSyncNotices([string] $Repo, [string] $Target) {
    $cache = (& dotnet nuget locals global-packages --list --force-english-output) -replace '^global-packages:\s*', ''
    if ($LASTEXITCODE -ne 0 -or -not $cache) { throw 'Could not locate .NET license files.' }
    $notices = @([IO.File]::ReadAllText((Join-Path $Repo 'LICENSE')), [IO.File]::ReadAllText((Join-Path $Repo 'THIRD_PARTY_NOTICES.md')))
    foreach ($id in 'microsoft.netcore.app.runtime.win-x64','system.drawing.common','system.security.cryptography.protecteddata') {
        foreach ($file in 'LICENSE.TXT','THIRD-PARTY-NOTICES.TXT') {
            $notice = Join-Path $cache "$id\$spiritSyncDotNet\$file"
            # Some Microsoft packages declare the MIT expression and share the runtime license.
            if ($file -eq 'LICENSE.TXT' -and $id -ne 'microsoft.netcore.app.runtime.win-x64' -and -not [IO.File]::Exists($notice)) { continue }
            $text = [IO.File]::ReadAllText($notice)
            if ($notices -cnotcontains $text) { $notices += "$id $spiritSyncDotNet", $text }
        }
    }
    [IO.File]::WriteAllText((Join-Path $Target 'public\notices.txt'), ($notices -join ([Environment]::NewLine * 2)))
}

function New-SpiritSyncRuntime([string] $Repo, [string] $Work, [string] $Target, [switch] $SkipNodeModules) {
    Assert-SpiritSyncSystemNode
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    [IO.Directory]::CreateDirectory($Target) | Out-Null
    foreach ($name in 'package.json','package-lock.json','spirit-sync.env.example') {
        [IO.File]::Copy((Join-Path $Repo $name), (Join-Path $Target $name))
    }

    Push-Location -LiteralPath $Repo
    try {
        & $npm run build -- --outDir (Join-Path $Target 'dist')
        if ($LASTEXITCODE -ne 0) { throw "TypeScript failed with exit code $LASTEXITCODE." }
    }
    finally { Pop-Location }

    $public = Join-Path $Repo 'public'
    foreach ($item in Get-SpiritSyncFiles $public) {
        if ($item -notmatch '\.(html|css|js|svg|png|jpe?g|webp|ico|woff2?)$') { continue }
        $destination = Join-Path $Target "public\$item"
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
        [IO.File]::Copy((Join-Path $public $item), $destination)
    }

    $scripts = Join-Path $Target 'scripts'
    [IO.Directory]::CreateDirectory($scripts) | Out-Null
    foreach ($name in 'install-spirit-sync-launcher.ps1','uninstall-spirit-sync-launcher.ps1',
        'repair-spirit-sync-launcher.ps1','spirit-sync-install-common.ps1') {
        [IO.File]::Copy((Join-Path $Repo "scripts\$name"), (Join-Path $scripts $name))
    }
    Publish-SpiritSyncBinary $Repo $Work 'SpiritSyncLauncher' (Join-Path $Target 'bin\SpiritCity.exe')
    Publish-SpiritSyncBinary $Repo $Work 'SpiritCityRuntimePatch' (Join-Path $Target 'bin\SpiritCityRuntimePatch.exe')
    Add-SpiritSyncNotices $Repo $Target

    if (-not $SkipNodeModules) {
        Push-Location -LiteralPath $Target
        try {
            & $npm ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "Installing production dependencies failed with exit code $LASTEXITCODE." }
        }
        finally { Pop-Location }

        # A few production dependencies publish their upstream tests and GitHub metadata to npm.
        $modules = Join-Path $Target 'node_modules'
        $exclude = @{}
        foreach ($item in Get-SpiritSyncFiles $modules) {
            if ($item -match '^((?:@[^\\]+\\)?[^\\]+\\(?:\.github|test|tests|__tests__))\\') {
                $exclude[$Matches[1]] = $true
            }
        }
        foreach ($dir in $exclude.Keys) {
            Remove-SpiritSyncWorkFolder $modules (Join-Path $modules $dir)
        }
    }
}
