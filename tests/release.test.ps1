# Verify a locally built release. Use only artifacts from your own trusted checkout.
param([string] $Artifacts = (Join-Path $PSScriptRoot '..\artifacts'))
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
$setup = (Resolve-Path -LiteralPath (Join-Path $Artifacts 'SpiritSyncSetup.exe')).Path
$archive = (Resolve-Path -LiteralPath (Join-Path $Artifacts "SpiritSync-$version-windows.zip")).Path
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-ReleaseDigest([IO.Stream] $Data) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($Data)).Replace('-','') }
    finally { $sha.Dispose() }
}

function Read-ReleaseFiles($Zip) {
    $files = @{}
    foreach ($entry in $Zip.Entries) {
        $name = $entry.FullName.Replace('\','/')
        if ($name -match '^/|:|(^|/)\.\.(/|$)|(^|/)(\.env|spirit-sync\.env|\.spotify-tokens\.json|\.spirit-sync-native-export\.json|\.git|\.github|tests?|__tests__|obj|CustomAudio)(/|$)|\.(sav|wav|pak|pdb|log|tmp)$') {
            throw "Unexpected release path: $name"
        }
        if ($name.EndsWith('/')) { continue }
        if ($files.ContainsKey($name)) { throw "Duplicate entry: $name" }
        if ($name -match '\.(exe|dll|cmd|bat|ps1)$' -and $name -notmatch '^(SpiritSync(Un)?[Ii]nstaller\.exe|bin/(SpiritCity(RuntimePatch)?|node)\.exe|scripts/((install|uninstall|repair)-spirit-sync-launcher|spirit-sync-install-common)\.ps1)$') {
            throw "Unexpected executable in release: $name"
        }
        $stream = $entry.Open()
        try { $files[$name] = Get-ReleaseDigest $stream }
        finally { $stream.Dispose() }
    }
    return $files
}

foreach ($file in $archive, $setup) {
    $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    $expected = [IO.File]::ReadAllText("$file.sha256").Trim()
    if ($expected -ne ($actual + '  ' + [IO.Path]::GetFileName($file))) { throw "Checksum mismatch: $file" }
}
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try { $files = Read-ReleaseFiles $zip }
finally { $zip.Dispose() }
foreach ($name in 'SpiritSyncInstaller.exe','SpiritSyncUninstaller.exe','bin/node.exe','bin/NODE-LICENSE.txt',
    'bin/SpiritCity.exe','bin/SpiritCityRuntimePatch.exe','bin/runtime-files.txt','node_modules/express/package.json',
    'package-lock.json','package.json','LICENSE','public/notices.txt','public/ingame.html','public/music.js',
    'docs/guide.md','docs/images/in-game.jpg','docs/images/library.png',
    'dist/server.js','dist/windowsSignIn.js','dist/localOnly.js','spirit-sync.env.example','README.md','SECURITY.md','PRIVACY.md') {
    if (-not $files.ContainsKey($name)) { throw "Missing release file: $name" }
}
$app = [Reflection.Assembly]::LoadFile($setup)
if ($app.GetName().Version.ToString(3) -ne $version) { throw 'The setup version differs from the project.' }
$expected = @($app.GetCustomAttributesData() | Where-Object { $_.AttributeType.Name -eq 'AssemblyMetadataAttribute' -and
    $_.ConstructorArguments[0].Value -eq 'PayloadSha256' } | ForEach-Object { $_.ConstructorArguments[1].Value })
$payload = $app.GetManifestResourceStream('Payload.zip')
try {
    if ($expected.Length -ne 1 -or (Get-ReleaseDigest $payload) -ne $expected[0]) { throw 'Setup payload checksum mismatch.' }
    $payload.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($payload, [IO.Compression.ZipArchiveMode]::Read, $true)
    try { $embedded = Read-ReleaseFiles $zip }
    finally { $zip.Dispose() }
}
finally { $payload.Dispose() }
foreach ($file in $files.Keys) {
    if ($file -match '^(bin/|dist/|public/|node_modules/|scripts/|package(-lock)?\.json$|spirit-sync\.env\.example$)') {
        if ($embedded[$file] -ne $files[$file]) { throw "Setup payload mismatch: $file" }
        $embedded.Remove($file)
    }
}
if ($embedded.Count) { throw 'Extra setup payload entries.' }
foreach ($script in 'spirit-sync-install-common.ps1','uninstall-spirit-sync-launcher.ps1') {
    $data = $app.GetManifestResourceStream($script)
    try {
        if ((Get-ReleaseDigest $data) -ne $files["scripts/$script"]) { throw "Different standalone script: $script" }
    } finally { $data.Dispose() }
}
Write-Host "PASS $version - checksums, file types, required files, embedded installer payload and removal scripts ($($files.Count) ZIP files)."
