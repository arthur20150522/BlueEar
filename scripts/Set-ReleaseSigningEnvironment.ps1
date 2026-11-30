[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Android', 'Windows')]
    [string]$Platform
)

$ErrorActionPreference = 'Stop'
$signing = Join-Path (Split-Path -Parent $PSScriptRoot) 'signing'
$state = Get-Content -Raw -LiteralPath (Join-Path $signing 'credentials.json') | ConvertFrom-Json
if ($state.version -ne 1) { throw 'Unknown signing settings version.' }

if ($Platform -eq 'Windows') {
    $path = Join-Path $signing 'windows-release.pfx'
    $protectedValue = $state.windowsPassword
} else {
    $path = Join-Path $signing 'android-release.p12'
    $protectedValue = $state.androidPassword
}
if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'The release signing key is missing.' }
$secure = ConvertTo-SecureString $protectedValue
try { $password = [Net.NetworkCredential]::new('', $secure).Password }
finally { $secure.Dispose() }

if ($Platform -eq 'Windows') {
    $env:CSC_LINK = $path
    $env:CSC_KEY_PASSWORD = $password
    $env:WIN_CSC_LINK = $path
    $env:WIN_CSC_KEY_PASSWORD = $password
} else {
    $env:BLUEEAR_KEYSTORE = $path
    $env:BLUEEAR_KEY_ALIAS = $state.androidAlias
    $env:BLUEEAR_STORE_PASSWORD = $password
    $env:BLUEEAR_KEY_PASSWORD = $password
}
