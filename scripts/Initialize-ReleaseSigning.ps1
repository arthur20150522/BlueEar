[CmdletBinding()]
param(
    [string]$JavaHome = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
if (!$JavaHome) { throw 'Set JAVA_HOME to the JDK 17 installation.' }
$keytool = Join-Path $JavaHome 'bin\keytool.exe'
if (!(Test-Path -LiteralPath $keytool -PathType Leaf)) { throw 'The selected JDK does not contain keytool.exe.' }

$signing = Join-Path (Split-Path -Parent $PSScriptRoot) 'signing'
if (!(Test-Path -LiteralPath $signing)) {
    New-Item -ItemType Directory -Path $signing | Out-Null
}
if ((Get-Item -LiteralPath $signing).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The signing directory must be a local directory, not a link.'
}
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true, $false)
foreach ($principal in @($owner, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
    )
    $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $signing -AclObject $acl

$android = Join-Path $signing 'android-release.p12'
$windows = Join-Path $signing 'windows-release.pfx'
$publicCertificate = Join-Path $signing 'windows-release.cer'
$config = Join-Path $signing 'credentials.json'

function New-ProtectedPassword {
    $bytes = [byte[]]::new(32)
    [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $secure = ConvertTo-SecureString ([Convert]::ToBase64String($bytes)) -AsPlainText -Force
    try { ConvertFrom-SecureString $secure }
    finally { $secure.Dispose() }
}

function Read-Password([string]$ProtectedValue) {
    $secure = ConvertTo-SecureString $ProtectedValue
    try { [Net.NetworkCredential]::new('', $secure).Password }
    finally { $secure.Dispose() }
}

if (!(Test-Path -LiteralPath $config)) {
    if ((Test-Path -LiteralPath $android) -or (Test-Path -LiteralPath $windows)) {
        throw 'Existing private keys are present. Restore their matching credentials instead of replacing them.'
    }
    $state = @{
        version = 1
        androidAlias = 'blueear-release'
        androidPassword = New-ProtectedPassword
        windowsPassword = New-ProtectedPassword
    }
    $temporary = $config + '.new'
    $state | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
    Move-Item -LiteralPath $temporary -Destination $config
}

$state = Get-Content -Raw -LiteralPath $config | ConvertFrom-Json
if ($state.version -ne 1) { throw 'Unknown signing settings version.' }

if (!(Test-Path -LiteralPath $android)) {
    $previous = $env:BLUEEAR_NEW_SIGNING_PASSWORD
    $temporary = Join-Path $signing 'android-release.new.p12'
    try {
        $env:BLUEEAR_NEW_SIGNING_PASSWORD = Read-Password $state.androidPassword
        $keytoolArguments = @(
            '-genkeypair', '-storetype', 'PKCS12', '-keystore', $temporary, '-alias', $state.androidAlias,
            '-storepass:env', 'BLUEEAR_NEW_SIGNING_PASSWORD', '-keypass:env', 'BLUEEAR_NEW_SIGNING_PASSWORD',
            '-keyalg', 'RSA', '-keysize', '3072', '-sigalg', 'SHA256withRSA', '-validity', '10000',
            '-dname', 'CN=BlueEar Release, O=BlueEar', '-noprompt'
        )
        & $keytool @keytoolArguments
        if ($LASTEXITCODE -ne 0) { throw 'Android release key generation failed.' }
        Move-Item -LiteralPath $temporary -Destination $android
    }
    finally {
        $env:BLUEEAR_NEW_SIGNING_PASSWORD = $previous
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
}

if (!(Test-Path -LiteralPath $windows)) {
    $rsa = [Security.Cryptography.RSA]::Create(3072)
    try {
        $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=BlueEar Release, O=BlueEar', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256,
            [Security.Cryptography.RSASignaturePadding]::Pkcs1
        )
        $usage = [Security.Cryptography.OidCollection]::new()
        [void]$usage.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature', $true))
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension]::new($request.PublicKey, $false))
        $certificate = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddYears(5))
        try {
            $password = Read-Password $state.windowsPassword
            $temporary = $windows + '.new'
            [IO.File]::WriteAllBytes($temporary, $certificate.Export('Pfx', $password))
            Move-Item -LiteralPath $temporary -Destination $windows
            [IO.File]::WriteAllBytes($publicCertificate, $certificate.Export('Cert'))
        }
        finally { $certificate.Dispose() }
    }
    finally { $rsa.Dispose() }
}

if (!(Test-Path -LiteralPath $publicCertificate)) {
    $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
        $windows, (Read-Password $state.windowsPassword), 'EphemeralKeySet'
    )
    try { [IO.File]::WriteAllBytes($publicCertificate, $certificate.Export('Cert')) }
    finally { $certificate.Dispose() }
}

Write-Output "Release keys are available in $signing"
