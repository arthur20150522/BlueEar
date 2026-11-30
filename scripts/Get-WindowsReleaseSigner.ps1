function Get-WindowsReleaseSigner([string]$Path) {
    $file = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Path).Path)
    $pe = [BitConverter]::ToInt32($file, 60)
    $optional = $pe + 24
    if ([BitConverter]::ToInt32($file, $pe) -ne 0x4550 -or
        [BitConverter]::ToUInt16($file, $optional) -ne 0x20b) {
        throw "Expected a PE32+ executable: $Path"
    }

    # Authenticode excludes the PE checksum, certificate directory entry and certificate table.
    $checksum = $optional + 64
    $security = $optional + 112 + 32
    $start = [BitConverter]::ToInt32($file, $security)
    $tableSize = [BitConverter]::ToInt32($file, $security + 4)
    if ($start -lt $security + 8 -or $tableSize -lt 8 -or ([long]$start + $tableSize) -gt $file.Length) {
        throw "Missing Authenticode certificate table: $Path"
    }
    $length = [BitConverter]::ToInt32($file, $start)
    if ($length -lt 8 -or $length -gt $tableSize -or [BitConverter]::ToUInt16($file, $start + 6) -ne 2) {
        throw "Invalid Authenticode certificate record: $Path"
    }

    $signedBytes = [byte[]]::new($length - 8)
    [Array]::Copy($file, $start + 8, $signedBytes, 0, $signedBytes.Length)
    $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
    $cms.Decode($signedBytes)
    $cms.CheckSignature($true)

    $outer = [System.Formats.Asn1.AsnReader]::new(
        [ReadOnlyMemory[byte]]::new($cms.ContentInfo.Content), [System.Formats.Asn1.AsnEncodingRules]::BER)
    $hashInfo = $outer.ReadSequence()
    [void]$hashInfo.ReadEncodedValue()
    $digest = $hashInfo.ReadSequence()
    if ($digest.ReadSequence().ReadObjectIdentifier() -ne '2.16.840.1.101.3.4.2.1') {
        throw "Expected an SHA-256 Authenticode signature: $Path"
    }
    $expected = [Convert]::ToHexString($digest.ReadOctetString())
    $sha256 = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
    try {
        $sha256.AppendData($file, 0, $checksum)
        $sha256.AppendData($file, $checksum + 4, $security - ($checksum + 4))
        $sha256.AppendData($file, $security + 8, $start - ($security + 8))
        $afterTable = $start + $tableSize
        $sha256.AppendData($file, $afterTable, $file.Length - $afterTable)
        if ([Convert]::ToHexString($sha256.GetHashAndReset()) -ne $expected) {
            throw "Executable digest differs from Authenticode signature: $Path"
        }
    } finally {
        $sha256.Dispose()
    }
    return $cms.SignerInfos[0].Certificate
}
