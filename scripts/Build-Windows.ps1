[CmdletBinding()]
param(
    [string]$DotNet = 'dotnet',
    [string]$Framework = 'net10.0-windows10.0.19041.0',
    [switch]$Installer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root 'native\BlueEar.Native\BlueEar.Native.csproj'
$publish = Join-Path $root 'native\publish'
$desktop = Join-Path $root 'desktop'

& $DotNet publish $project -c Release "-p:BlueEarFramework=$Framework" -r win-x64 --self-contained true -o $publish
if ($LASTEXITCODE -ne 0) { throw 'The native bridge did not publish.' }

$runtime = Get-Content -Raw -LiteralPath (Join-Path $publish 'BlueEar.Native.runtimeconfig.json') | ConvertFrom-Json
$assets = Get-Content -Raw -LiteralPath (Join-Path (Split-Path -Parent $project) 'obj\project.assets.json') | ConvertFrom-Json
$packages = $assets.packageFolders.PSObject.Properties.Name
$licenses = Join-Path $publish 'licenses'
New-Item -ItemType Directory -Path $licenses -Force | Out-Null
foreach ($includedFramework in $runtime.runtimeOptions.includedFrameworks) {
    $package = $includedFramework.name.ToLowerInvariant() + '.runtime.win-x64'
    foreach ($folder in $packages) {
        $runtimeFolder = Join-Path (Join-Path $folder $package) $includedFramework.version
        if (!(Test-Path -LiteralPath $runtimeFolder)) { continue }
        Get-ChildItem -LiteralPath $runtimeFolder -File | Where-Object { $_.Name -match '^(license|third-party-notices)\.txt$' } | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $licenses ($includedFramework.name + '-' + $_.Name))
        }
        break
    }
}

npm.cmd --prefix $desktop ci
if ($LASTEXITCODE -ne 0) { throw 'Electron dependencies did not install.' }

$target = if ($Installer) { 'package:win' } else { 'build' }
npm.cmd --prefix $desktop run $target
if ($LASTEXITCODE -ne 0) { throw 'The Electron build did not complete.' }
