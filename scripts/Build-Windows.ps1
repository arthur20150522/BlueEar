[CmdletBinding()]
param(
    [string]$DotNet = 'dotnet',
    [string]$Framework = 'net10.0-windows10.0.19041.0',
    [switch]$Installer,
    [switch]$Portable,
    [string]$OutputDirectory,
    [ValidatePattern('^[0-9a-fA-F]{64}$')]
    [string]$SignerSha256
)

$ErrorActionPreference = 'Stop'
if ($Installer -and $Portable) { throw 'Choose either -Installer or -Portable.' }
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

$target = if ($Portable) { 'package:portable' } elseif ($Installer) { 'package:win' } else { 'build' }
npm.cmd --prefix $desktop run $target
if ($LASTEXITCODE -ne 0) { throw 'The Electron build did not complete.' }

if ($Portable) {
    $unpacked = Join-Path $desktop 'release/win-unpacked'
    $executables = @('BlueEar.exe', 'resources/native/BlueEar.Native.exe')
    foreach ($required in ($executables + 'resources/app.asar')) {
        if (!(Test-Path -LiteralPath (Join-Path $unpacked $required) -PathType Leaf)) {
            throw "Missing packaged file: $required"
        }
    }
    if (!$OutputDirectory) { $OutputDirectory = Join-Path $desktop 'release' }
    $output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
    $version = (Get-Content -Raw -LiteralPath (Join-Path $desktop 'package.json') | ConvertFrom-Json).version
    $archive = Join-Path $output "BlueEar-${version}-Windows-x64-Portable.zip"
    if (Test-Path -LiteralPath $archive) { throw "The output archive already exists: $archive" }

    if ($SignerSha256 -or $env:CSC_LINK -or $env:WIN_CSC_LINK) {
        . (Join-Path $PSScriptRoot 'Get-WindowsReleaseSigner.ps1')
        foreach ($executable in $executables) {
            $cert = Get-WindowsReleaseSigner (Join-Path $unpacked $executable)
            $digest = $cert.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256)
            if ($SignerSha256 -and $digest -ne $SignerSha256) { throw "Unexpected signer for $executable." }
            $SignerSha256 = $digest
        }
        [IO.File]::WriteAllBytes((Join-Path $output 'BlueEar-Windows-Publisher.cer'), $cert.RawData)
    }

    $temporary = Join-Path $output ('.' + [Guid]::NewGuid().ToString('N') + '.partial')
    try {
        $zip = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($file in Get-ChildItem -LiteralPath $unpacked -File -Force -Recurse) {
                $entry = 'BlueEar/' + [IO.Path]::GetRelativePath($unpacked, $file.FullName).Replace('\', '/')
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                    $zip, $file.FullName, $entry, [IO.Compression.CompressionLevel]::Optimal)
            }
        } finally {
            $zip.Dispose()
        }
        [IO.File]::Move($temporary, $archive)
    } finally {
        [IO.File]::Delete($temporary)
    }
    Get-Item -LiteralPath $archive
}
