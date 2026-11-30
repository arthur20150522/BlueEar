using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;

namespace BlueEar.Native;

internal sealed record TrustedPeer(Guid Id, string Name, string Secret, string Transport);

internal sealed class PeerStore
{
    private readonly string _path;
    private readonly State _state;

    public PeerStore(string directory)
    {
        Directory.CreateDirectory(directory);
        _path = Path.Combine(directory, "microphone.json");
        if (File.Exists(_path))
        {
            _state = JsonSerializer.Deserialize<State>(File.ReadAllBytes(_path), Protocol.Json)
                ?? throw new InvalidDataException("Cannot read the BlueEar trust store.");
            if (_state.Version != 1 || _state.PcId == Guid.Empty)
                throw new InvalidDataException("Unsupported BlueEar trust store.");
        }
        else
        {
            _state = new State { PcId = Guid.NewGuid() };
            Save();
        }
    }

    public Guid PcId => _state.PcId;
    public IReadOnlyCollection<TrustedPeer> Peers => _state.Peers.Values;
    public string? OutputId => _state.OutputId;
    public string? LanAddress => _state.LanAddress;

    public TrustedPeer? Find(Guid id) => _state.Peers.GetValueOrDefault(id);

    public byte[] ReadSecret(TrustedPeer peer) =>
        ProtectedData.Unprotect(Convert.FromBase64String(peer.Secret), null, DataProtectionScope.CurrentUser);

    public void SavePeer(Guid id, string name, byte[] secret, string transport)
    {
        var protectedSecret = ProtectedData.Protect(secret, null, DataProtectionScope.CurrentUser);
        var previous = Find(id);
        _state.Peers[id] = new TrustedPeer(id, name, Convert.ToBase64String(protectedSecret), transport);
        try { Save(); }
        catch
        {
            if (previous is null) _state.Peers.Remove(id);
            else _state.Peers[id] = previous;
            throw;
        }
    }

    public void Remove(Guid id)
    {
        if (!_state.Peers.Remove(id, out var previous))
            return;
        try { Save(); }
        catch { _state.Peers[id] = previous; throw; }
    }

    public void SetOutput(string? id)
    {
        var previous = _state.OutputId;
        _state.OutputId = id;
        try { Save(); }
        catch { _state.OutputId = previous; throw; }
    }

    public void SetLanAddress(string address)
    {
        var previous = _state.LanAddress;
        _state.LanAddress = address;
        try { Save(); }
        catch { _state.LanAddress = previous; throw; }
    }

    public X509Certificate2 LoadCertificate()
    {
        if (_state.Certificate is not null)
        {
            var pfx = ProtectedData.Unprotect(Convert.FromBase64String(_state.Certificate), null, DataProtectionScope.CurrentUser);
            return ImportCertificate(pfx);
        }

        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=BlueEar Local", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment, true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(new OidCollection { new("1.3.6.1.5.5.7.3.1") }, false));
        using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-5), DateTimeOffset.UtcNow.AddYears(5));
        var exported = certificate.Export(X509ContentType.Pfx);
        _state.Certificate = Convert.ToBase64String(ProtectedData.Protect(exported, null, DataProtectionScope.CurrentUser));
        try { Save(); }
        catch { _state.Certificate = null; throw; }
        return ImportCertificate(exported);
    }

    private static X509Certificate2 ImportCertificate(byte[] pfx)
    {
        // Schannel needs a Windows key handle. Ephemeral PFX keys cannot serve TLS on older Windows builds.
#if NET9_0_OR_GREATER
        return X509CertificateLoader.LoadPkcs12(pfx, null, X509KeyStorageFlags.UserKeySet);
#else
        return new X509Certificate2(pfx, (string?)null, X509KeyStorageFlags.UserKeySet);
#endif
    }

    private void Save()
    {
        var temporary = _path + ".new";
        try
        {
            File.WriteAllBytes(temporary, JsonSerializer.SerializeToUtf8Bytes(_state, Protocol.Json));
            File.Move(temporary, _path, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    private sealed class State
    {
        public int Version { get; init; } = 1;
        public Guid PcId { get; init; }
        public Dictionary<Guid, TrustedPeer> Peers { get; init; } = [];
        public string? OutputId { get; set; }
        public string? LanAddress { get; set; }
        public string? Certificate { get; set; }
    }
}
