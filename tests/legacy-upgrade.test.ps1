# Recreate the exact v0.1.0 layout without ever launching an earlier installer.
# Only the new Setup is executed, against a disposable copy of the old program files.
param(
    [Parameter(Mandatory)] [string] $Setup,
    [Parameter(Mandatory)] [string] $LegacyRoot
)
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $repo 'scripts\spirit-sync-install-common.ps1')
$legacy = (Resolve-Path -LiteralPath $LegacyRoot).Path
$exe = (Resolve-Path -LiteralPath $Setup).Path
if ([Diagnostics.FileVersionInfo]::GetVersionInfo($exe).OriginalFilename -ne 'SpiritSyncSetup.exe') {
    throw 'Pass the current SpiritSyncSetup.exe as -Setup.'
}
Assert-SpiritSyncPackage $legacy
if ((Get-Content -Raw -LiteralPath (Join-Path $legacy 'package.json') | ConvertFrom-Json).version -ne '0.1.0') {
    throw 'Pass the extracted public v0.1.0 package as -LegacyRoot.'
}
$artifacts = Join-Path $repo 'artifacts'
$fixture = Join-Path $artifacts ('legacy-' + [IO.Path]::GetRandomFileName())
Assert-SpiritSyncChild $repo $artifacts
Assert-SpiritSyncChild $artifacts $fixture
if (Test-Path -LiteralPath $fixture) { throw 'Fixture already exists.' }
$game = Join-Path $fixture 'Spirit City'
$app = Join-Path $game 'SpiritSync'
$shipping = Join-Path $game 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'
$original = Join-Path $game 'SpiritCityBackup.exe'
$launcher = Join-Path $game 'SpiritCity.exe'
$settings = Join-Path $game 'spirit-sync.env'
$login = Join-Path $app '.spotify-tokens.json'

function Invoke-LegacyUpgradeCheck([string]$Operation) {
    Assert-SpiritSyncChild $fixture $game
    $start = [Diagnostics.ProcessStartInfo]::new($exe, ('--' + $Operation + ' --game-root "' + $game + '"'))
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $errorText = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode) { throw "Unexpected $Operation result. $errorText" }
}

try {
    [IO.Directory]::CreateDirectory($app) | Out-Null
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($shipping)) | Out-Null
    $source = Join-Path $fixture 'fixture.cs'
    $stock = Join-Path $fixture 'BootstrapPackagedGame-Win64-Shipping.exe'
    [IO.File]::WriteAllText($source, '[assembly: System.Reflection.AssemblyProduct("BootstrapPackagedGame")] public class Stock { public static void Main() {} }')
    & (Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') /nologo /target:winexe "/out:$stock" $source
    if ($LASTEXITCODE) { throw 'Could not create an isolated game fixture.' }
    [IO.File]::Copy($stock, $original)
    [IO.File]::Copy($stock, $shipping)
    foreach ($name in 'dist','public','node_modules') {
        $dir = Join-Path $legacy $name
        $null = Get-SpiritSyncFiles $dir
        Copy-Item -LiteralPath $dir -Destination (Join-Path $app $name) -Recurse -Force
    }
    foreach ($name in 'package.json','package-lock.json','bin\SpiritCity.exe','bin\SpiritCityRuntimePatch.exe') {
        Assert-SpiritSyncChild $legacy (Join-Path $legacy $name)
        [IO.File]::Copy((Join-Path $legacy $name), (Join-Path $app ([IO.Path]::GetFileName($name))))
    }
    [IO.File]::Copy((Join-Path $app 'SpiritCity.exe'), $launcher)
    [IO.File]::WriteAllText($settings, 'PORT=47731')
    [IO.File]::WriteAllText($login, '{"fixture":true}')
    Invoke-LegacyUpgradeCheck 'install'
    if (-not (Test-SpiritSyncSameFile $original $stock) -or
        -not (Test-SpiritSyncSameFile $launcher (Join-Path $app 'SpiritCity.exe')) -or
        -not [IO.File]::Exists((Join-Path $app 'public\music.js')) -or
        [IO.File]::ReadAllText($settings) -ne 'PORT=47731' -or [IO.File]::ReadAllText($login) -ne '{"fixture":true}') {
        throw 'Unexpected change during legacy migration.'
    }
    Write-Host 'PASS Legacy v0.1.0 upgraded with original launcher, sign-in and settings intact.'
    Invoke-LegacyUpgradeCheck 'uninstall'
    if (-not (Test-SpiritSyncSameFile $stock $launcher) -or [IO.File]::Exists($login) -or [IO.Directory]::Exists($app) -or
        [IO.File]::ReadAllText($settings) -ne 'PORT=47731') { throw 'Unexpected state after legacy removal.' }
    Write-Host 'PASS Removal restored Steam, kept legacy settings and cleared the old sign-in.'
}
finally { Remove-SpiritSyncWorkFolder $artifacts $fixture }
