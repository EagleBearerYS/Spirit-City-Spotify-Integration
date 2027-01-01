# Run the same launcher as Steam. -SkipGame starts only the loopback bridge for development.
param(
    [string] $GameRoot = "C:\Program Files (x86)\Steam\steamapps\common\Spirit City Lofi Sessions",
    [string] $BridgeRoot,
    [ValidateRange(0, 65535)] [int] $CefDebugPort = 0,
    [switch] $SkipGame
)

$ErrorActionPreference = 'Stop'
$GameRoot = [IO.Path]::GetFullPath($GameRoot)
if (-not $BridgeRoot) {
    $BridgeRoot = if ($SkipGame) { Join-Path $PSScriptRoot '..' } else { Join-Path $GameRoot 'SpiritSync' }
}
$BridgeRoot = (Get-Item -LiteralPath $BridgeRoot).FullName
$info = [Diagnostics.ProcessStartInfo]::new()
$info.WorkingDirectory = $BridgeRoot
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden

if ($SkipGame) {
    $info.FileName = Join-Path $BridgeRoot 'node.exe'
    if (-not [IO.File]::Exists($info.FileName)) {
        $info.FileName = (Get-Command 'node.exe' -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
    $server = Join-Path $BridgeRoot 'dist\server.js'
    if (-not [IO.File]::Exists($server)) { throw 'Run npm run build in the project folder first.' }
    $info.Arguments = '"' + $server + '"'
    $info.EnvironmentVariables.Remove('SPIRIT_SYNC_OWNER_PID')
    $info.EnvironmentVariables['SPIRIT_CITY_INSTALL_DIR'] = $GameRoot
    $info.EnvironmentVariables['SPIRIT_SYNC_ENV_PATH'] = Join-Path $GameRoot 'spirit-sync.env'
    $info.EnvironmentVariables['TOKEN_STORE_PATH'] = Join-Path $BridgeRoot '.spotify-tokens.json'
    $info.EnvironmentVariables['SPIRIT_SYNC_NATIVE_EXPORT_PATH'] = Join-Path $BridgeRoot '.spirit-sync-native-export.json'
    $bridge = [Diagnostics.Process]::Start($info)
    Write-Host "Started the standalone Spirit Sync bridge (PID $($bridge.Id))."
    return
}

$info.FileName = Join-Path $BridgeRoot 'SpiritCity.exe'
if (-not [IO.File]::Exists($info.FileName)) { throw 'Install Spirit Sync first or pass -SkipGame for a standalone bridge.' }
if (-not [IO.File]::Exists((Join-Path $GameRoot 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'))) {
    throw "Spirit City was not found under $GameRoot."
}
$info.Arguments = '"--spirit-sync-game-root=' + $GameRoot.TrimEnd('\') +
    '" "--spirit-sync-bridge-root=' + $BridgeRoot.TrimEnd('\') + '"'
if ($CefDebugPort) { $info.Arguments += " --spirit-sync-cef-port=$CefDebugPort" }
$launcher = [Diagnostics.Process]::Start($info)
Write-Host "Started Spirit Sync (PID $($launcher.Id))."
