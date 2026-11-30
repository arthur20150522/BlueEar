using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace BlueEar.Native;

internal sealed class MicRole : IAsyncDisposable
{
    private const int LanPort = 39231;
    private static readonly TimeSpan FrameTimeout = TimeSpan.FromSeconds(14);
    private static readonly TimeSpan ControlTimeout = TimeSpan.FromSeconds(4);
    private static readonly TimeSpan ConsentTimeout = TimeSpan.FromSeconds(50);
    private readonly object _gate = new();
    private readonly Action<string, object> _emit;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly SemaphoreSlim _bluetoothGate = new(1);
    private readonly SemaphoreSlim _lanGate = new(1);
    private readonly SemaphoreSlim _connections = new(8);
    private readonly PeerStore _store;
    private readonly AudioOutput _audio = new();
    private readonly RfcommServer _rfcomm = new();
    private readonly WifiDirectHost _wifiDirect = new();
    private readonly Dictionary<Guid, PeerLink> _links = [];
    private readonly Task _startup;
    private readonly Task _monitor;
    private PairWindow? _pair;
    private MicSession? _session;
    private IReadOnlyList<AudioEndpoint> _outputs = [];
    private string? _outputId;
    private string? _error;
    private IReadOnlyList<AddressCandidate> _lanCandidates;
    private WebApplication? _lan;
    private AddressCandidate? _lanAddress;
    private bool _lanDirect;
    private DateTimeOffset _lanRetryAfter;
    private DateTimeOffset _bluetoothRetryAfter;
    private X509Certificate2? _certificate;

    public MicRole(Action<string, object> emit)
    {
        _emit = emit;
        var directory = Environment.GetEnvironmentVariable("BLUEEAR_DATA_DIR")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "BlueEar");
        _store = new PeerStore(directory);
        try
        {
            _outputs = _audio.List();
            if (_store.OutputId is { } stored && _outputs.Any(output => output.Id == stored))
                _outputId = stored;
        }
        catch (Exception ex)
        {
            Log("enumerating virtual input", ex);
        }
        _lanCandidates = FindLanAddresses();
        _startup = StartDefaultsAsync();
        _monitor = MonitorAsync();
    }

    public async Task<object> HandleAsync(string method, JsonElement args, CancellationToken token)
    {
        switch (method)
        {
            case "status":
                return Snapshot();
            case "outputs.list":
                await RefreshOutputsAsync();
                break;
            case "output.set":
                var value = args.GetProperty("id");
                await SetOutputAsync(value.ValueKind == JsonValueKind.Null ? null : value.GetString());
                break;
            case "pair.create":
                return await CreatePairAsync(args, token);
            case "direct.stop":
                await StopDirectAsync(token);
                break;
            case "peer.remove":
                await RemovePeerAsync(GetPeerId(args));
                break;
            case "mic.request":
                await RequestMicAsync(GetPeerId(args), token);
                break;
            case "mic.mute":
                await SetMuteAsync(args.GetProperty("muted").GetBoolean(), token);
                break;
            case "mic.stop":
                await StopMicAsync();
                break;
            default:
                throw new NotSupportedException("Unsupported microphone operation.");
        }
        Publish();
        return Snapshot();
    }

    private static Guid GetPeerId(JsonElement args) =>
        args.TryGetProperty("peerId", out var value) && value.ValueKind == JsonValueKind.String
        && Guid.TryParseExact(value.GetString(), "D", out var id) && id != Guid.Empty
            ? id
            : throw new ArgumentException("Invalid peer ID.");

    private object Snapshot()
    {
        lock (_gate)
        {
            var peers = _store.Peers.OrderBy(peer => peer.Name, StringComparer.CurrentCulture).Select(peer => new
            {
                id = peer.Id,
                name = peer.Name,
                transport = _links.GetValueOrDefault(peer.Id)?.Transport ?? peer.Transport,
                connected = _links.GetValueOrDefault(peer.Id)?.Ready ?? false,
            }).ToArray();
            var session = _session;
            return new
            {
                peers,
                state = session is null ? (_error is null ? "idle" : "failed")
                    : !session.Accepted ? "requesting" : session.Muted ? "muted" : "live",
                activePeerId = session?.Link.Id,
                muted = session?.Muted ?? false,
                level = session is { Accepted: true, Muted: false } ? _audio.Level : 0,
                outputId = _outputId,
                outputs = _outputs,
                bluetoothAvailable = _rfcomm.IsListening,
                lanAvailable = _lanCandidates.Count > 0,
                directActive = _lanDirect && _wifiDirect.IsActive,
                addresses = _lanCandidates.Select(candidate => new { name = candidate.Name, address = candidate.Address.ToString() }).ToArray(),
                error = _error,
            };
        }
    }

    private void Publish() => _emit("microphone", Snapshot());

    private async Task StartDefaultsAsync()
    {
        string? storedAddress;
        lock (_gate) storedAddress = _store.LanAddress;
        var bluetooth = StartBluetoothAsync(_shutdown.Token);
        try
        {
            if (storedAddress is not null && FindLanAddresses().FirstOrDefault(a => a.Address.ToString() == storedAddress) is { } lan)
                await RestoreLanAsync(lan, _shutdown.Token);
        }
        catch (Exception ex) when (!_shutdown.IsCancellationRequested)
        {
            Log("restoring LAN listener", ex);
        }
        await bluetooth;
        Publish();
    }

    private async Task StartBluetoothAsync(CancellationToken token)
    {
        await _bluetoothGate.WaitAsync(token);
        try
        {
            if (_rfcomm.IsListening || !_rfcomm.IsAvailable)
                return;
            await _rfcomm.StartAsync(
                (stream, connectionToken) => RunConnectionAsync(new RfcommWireTransport(stream), "bluetooth", connectionToken),
                token);
        }
        catch (Exception ex) when (!token.IsCancellationRequested)
        {
            Log("starting RFCOMM listener", ex);
        }
        finally
        {
            _bluetoothGate.Release();
        }
    }

    private async Task<object> CreatePairAsync(JsonElement args, CancellationToken token)
    {
        var transport = args.GetProperty("transport").GetString();
        if (transport == "bluetooth")
        {
            await StartBluetoothAsync(token);
            if (!_rfcomm.IsListening)
                throw new InvalidOperationException("Windows Bluetooth RFCOMM is unavailable.");
            return IssuePair("bluetooth");
        }
        if (transport is not ("lan" or "direct"))
            throw new ArgumentException("Choose Bluetooth, LAN or Wi-Fi Direct.");

        await _lanGate.WaitAsync(token);
        try
        {
            WifiDirectNetwork? direct = null;
            AddressCandidate candidate;
            if (transport == "direct")
            {
                try
                {
                    direct = await _wifiDirect.StartAsync(token);
                    candidate = new(direct.Route.Name, direct.Route.Address, direct.Route.PrefixLength);
                    await StartLanLockedAsync(candidate, true, token);
                    if (!_wifiDirect.HasLiveRoute())
                        throw new BridgeException("direct_route_lost", "Wi-Fi 直连网卡已断开，请重新生成配对二维码。");
                }
                catch
                {
                    try { await StopDirectLockedAsync(); }
                    catch (Exception exception) { Log("rolling back Wi-Fi Direct", exception); }
                    throw;
                }
            }
            else
            {
                lock (_gate)
                {
                    if (_lanDirect)
                        throw new BridgeException("direct_active", "请先停止 Wi-Fi 直连，再使用普通局域网。");
                }
                var requested = args.TryGetProperty("listenAddress", out var address) ? address.GetString() : null;
                candidate = FindLanAddresses().FirstOrDefault(a => requested is null || a.Address.ToString() == requested)
                    ?? throw new InvalidOperationException("No matching local IPv4 address was found.");
                await StartLanLockedAsync(candidate, false, token);
            }

            string fingerprint;
            lock (_gate)
            {
                if (_lanAddress != candidate || _certificate is null)
                    throw new InvalidOperationException("LAN settings changed. Generate a new code.");
                fingerprint = Convert.ToHexString(_certificate.GetCertHash(HashAlgorithmName.SHA256)).ToLowerInvariant();
            }
            return IssuePair("lan", $"wss://{candidate.Address}:{LanPort}/blueear", fingerprint, direct);
        }
        finally
        {
            _lanGate.Release();
        }
    }

    private object IssuePair(string transport, string? url = null, string? fingerprint = null, WifiDirectNetwork? direct = null)
    {
        var window = new PairWindow(transport, RandomNumberGenerator.GetBytes(32), DateTimeOffset.UtcNow.AddMinutes(2), direct is not null);
        lock (_gate) _pair = window;
        var qr = JsonSerializer.Serialize(new
        {
            type = "blueear-pair",
            v = Protocol.Version,
            pcId = _store.PcId,
            name = Environment.MachineName,
            transport,
            token = Protocol.EncodeSecret(window.Token),
            url,
            fingerprint,
            wifi = direct is null ? null : new { ssid = direct.Ssid, passphrase = direct.Passphrase },
        }, Protocol.Json);
        Publish();
        return new { qr, expiresAt = window.ExpiresAt, transport };
    }

    private async Task RestoreLanAsync(AddressCandidate address, CancellationToken token)
    {
        await _lanGate.WaitAsync(token);
        try
        {
            lock (_gate)
            {
                if (_lan is not null)
                    return;
            }
            await StartLanLockedAsync(address, false, token);
        }
        finally
        {
            _lanGate.Release();
        }
    }

    private async Task StartLanLockedAsync(AddressCandidate address, bool direct, CancellationToken token)
    {
        lock (_gate)
        {
            if (_lan is not null && _lanAddress == address && _lanDirect == direct)
                return;
        }
        await StopLanAsync();
        X509Certificate2 certificate;
        lock (_gate) certificate = _certificate ??= _store.LoadCertificate();
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(options =>
            options.Listen(address.Address, LanPort, listen => listen.UseHttps(certificate)));
        var app = builder.Build();
        app.UseWebSockets();
        app.Run(async context =>
        {
            if (context.Request.Path != "/blueear" || !context.WebSockets.IsWebSocketRequest
                || !address.Contains(context.Connection.RemoteIpAddress))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return;
            }
            using var socket = await context.WebSockets.AcceptWebSocketAsync();
            await RunConnectionAsync(new WebSocketWireTransport(socket), "lan", context.RequestAborted);
        });
        try
        {
            await app.StartAsync(token);
            lock (_gate)
            {
                if (!direct)
                    _store.SetLanAddress(address.Address.ToString());
                _lan = app;
                _lanAddress = address;
                _lanDirect = direct;
                if (direct)
                    _lanCandidates = _lanCandidates.Where(candidate => !candidate.Address.Equals(address.Address)).ToArray();
            }
        }
        catch
        {
            await app.DisposeAsync();
            throw;
        }
    }

    private async Task StopDirectAsync(CancellationToken token, bool onlyIfLost = false)
    {
        await _lanGate.WaitAsync(token);
        try
        {
            if (!onlyIfLost || !_wifiDirect.HasLiveRoute())
                await StopDirectLockedAsync();
        }
        finally
        {
            _lanGate.Release();
        }
    }

    private async Task StopDirectLockedAsync()
    {
        bool direct;
        lock (_gate)
        {
            direct = _lanDirect;
            if (_pair?.Direct == true)
                _pair = null;
            _lanRetryAfter = default;
        }
        try
        {
            if (direct)
                await StopLanAsync();
        }
        finally
        {
            await _wifiDirect.StopAsync();
        }
    }

    private async Task StopLanAsync()
    {
        WebApplication? app;
        PeerLink[] lanLinks;
        lock (_gate)
        {
            app = _lan;
            _lan = null;
            _lanAddress = null;
            _lanDirect = false;
            lanLinks = _links.Values.Where(link => link.Transport == "lan").ToArray();
        }
        foreach (var link in lanLinks) link.Cancel();
        if (app is not null)
        {
            using var timeout = new CancellationTokenSource(ControlTimeout);
            try { await app.StopAsync(timeout.Token); }
            finally { await app.DisposeAsync(); }
        }
    }

    private static IReadOnlyList<AddressCandidate> FindLanAddresses() =>
        NetworkInterface.GetAllNetworkInterfaces()
            .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up
                && adapter.Supports(NetworkInterfaceComponent.IPv4)
                && adapter.NetworkInterfaceType is NetworkInterfaceType.Wireless80211
                    or NetworkInterfaceType.Ethernet or NetworkInterfaceType.GigabitEthernet
                    or NetworkInterfaceType.FastEthernetFx or NetworkInterfaceType.FastEthernetT)
            .OrderByDescending(adapter => adapter.NetworkInterfaceType == NetworkInterfaceType.Wireless80211)
            .ThenByDescending(adapter => adapter.GetIPProperties().GatewayAddresses.Count > 0)
            .ThenBy(adapter => adapter.Name, StringComparer.OrdinalIgnoreCase)
            .SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses
                .Where(unicast => unicast.Address.AddressFamily == AddressFamily.InterNetwork
                && unicast.DuplicateAddressDetectionState == DuplicateAddressDetectionState.Preferred
                && IsLocalIpv4(unicast.Address)
                && unicast.PrefixLength is > 0 and <= 32)
                .Select(unicast => new AddressCandidate(adapter.Name, unicast.Address, unicast.PrefixLength)))
            .ToArray();

    private static bool IsLocalIpv4(IPAddress address)
    {
        var bytes = address.GetAddressBytes();
        return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] is >= 16 and <= 31)
            || (bytes[0] == 192 && bytes[1] == 168) || (bytes[0] == 169 && bytes[1] == 254);
    }

    private async Task RunConnectionAsync(WireTransport wire, string transport, CancellationToken owner)
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(owner, _shutdown.Token);
        var token = lifetime.Token;
        if (!await _connections.WaitAsync(0, token))
            return;
        PeerLink? link = null;
        Task? heartbeat = null;
        try
        {
            using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                handshake.CancelAfter(ControlTimeout + ControlTimeout);
                link = await AuthenticateAsync(wire, transport, lifetime, handshake.Token);
            }
            heartbeat = HeartbeatAsync(link);
            while (!token.IsCancellationRequested)
            {
                using var read = CancellationTokenSource.CreateLinkedTokenSource(token);
                read.CancelAfter(FrameTimeout);
                var frame = await wire.ReadAsync(read.Token);
                if (frame.Kind == Protocol.Audio)
                    await HandleAudioAsync(link, frame.Body);
                else
                    await HandleControlAsync(link, Protocol.ReadControl(frame));
            }
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or CryptographicException
            or OperationCanceledException or System.Net.WebSockets.WebSocketException)
        {
            if (!token.IsCancellationRequested && ex is not EndOfStreamException and not OperationCanceledException)
                Log("closing a mobile connection", ex);
        }
        finally
        {
            try
            {
                lifetime.Cancel();
                if (heartbeat is not null)
                    await heartbeat;
            }
            finally
            {
                _connections.Release();
                if (link is not null)
                {
                    lock (_gate)
                    {
                        if (_links.GetValueOrDefault(link.Id) == link)
                            _links.Remove(link.Id);
                        if (_session?.Link == link)
                            DetachLocked("手机连接中断，请重新开麦。");
                    }
                    Publish();
                }
            }
        }
    }

    private async Task<PeerLink> AuthenticateAsync(WireTransport wire, string transport, CancellationTokenSource lifetime, CancellationToken token)
    {
        var hello = Protocol.ReadControl(await wire.ReadAsync(token));
        if (hello.Type != "hello")
            throw new InvalidDataException("Expected a hello message.");
        var peerId = hello.GetId("peerId");
        var name = hello.GetString("name").Trim();
        if (name.Length is 0 or > 80 || name.Any(char.IsControl))
            throw new InvalidDataException("Invalid phone name.");
        var clientNonce = hello.GetString("clientNonce");
        _ = Protocol.DecodeSecret(clientNonce);
        var serverNonce = Protocol.EncodeSecret(RandomNumberGenerator.GetBytes(32));
        PairWindow? pair = null;
        TrustedPeer? previous = null;
        byte[] secret;
        lock (_gate)
        {
            switch (hello.GetString("authType"))
            {
                case "pair" when _pair is { } available && available.Transport == transport
                    && available.ExpiresAt > DateTimeOffset.UtcNow:
                    pair = available;
                    secret = available.Token;
                    break;
                case "resume" when _store.Find(peerId) is { } trusted:
                    previous = trusted;
                    secret = _store.ReadSecret(trusted);
                    break;
                default:
                    throw new InvalidDataException("No valid pairing window or trusted peer.");
            }
        }

        var pc = _store.PcId;
        byte[] Mac(string role) => Protocol.Mac(secret, role, pc, peerId, clientNonce, serverNonce);
        await wire.WriteAsync(Protocol.EncodeControl("challenge",
            new { pcId = pc, serverNonce, proof = Protocol.EncodeSecret(Mac("server")) }), token);
        var auth = Protocol.ReadControl(await wire.ReadAsync(token));
        if (auth.Type != "auth" || !CryptographicOperations.FixedTimeEquals(Protocol.DecodeSecret(auth.GetString("proof")), Mac("client")))
            throw new InvalidDataException("Invalid phone proof.");

        var link = new PeerLink(peerId, transport, wire, lifetime);
        PeerLink? old;
        lock (_gate)
        {
            if (pair is not null)
            {
                if (!ReferenceEquals(_pair, pair) || pair.ExpiresAt <= DateTimeOffset.UtcNow)
                    throw new InvalidDataException("The pairing code expired or has already been used.");
                _store.SavePeer(peerId, name, Mac("secret"), transport);
                _pair = null;
            }
            else if (!ReferenceEquals(previous, _store.Find(peerId)))
            {
                throw new InvalidDataException("This phone's binding changed.");
            }
            old = _links.GetValueOrDefault(peerId);
            if (old is not null && _session?.Link == old)
                DetachLocked("传输方式已切换，请重新开麦。");
            _links[peerId] = link;
        }
        old?.Cancel();
        try
        {
            await link.SendAsync("ready", new { pcId = pc }, token);
            lock (_gate)
            {
                if (_links.GetValueOrDefault(peerId) != link)
                    throw new InvalidDataException("This phone's binding changed.");
                link.Ready = true;
            }
        }
        catch
        {
            lock (_gate)
            {
                if (_links.GetValueOrDefault(peerId) == link)
                    _links.Remove(peerId);
            }
            Publish();
            throw;
        }
        Publish();
        return link;
    }

    private static async Task HeartbeatAsync(PeerLink link)
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(4));
            while (await timer.WaitForNextTickAsync(link.Token))
                await link.SendAsync("ping", new { }, link.Token);
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or System.Net.WebSockets.WebSocketException
            or ObjectDisposedException)
        {
            link.Cancel();
        }
    }

    private async Task HandleControlAsync(PeerLink link, WireMessage message)
    {
        if (message.Type == "ping")
        {
            await link.SendAsync("pong", new { }, link.Token);
            return;
        }
        if (message.Type == "pong")
            return;
        if (message.Type is not ("mic.accept" or "mic.decline" or "mic.mute" or "mic.stop"))
            throw new InvalidDataException("Unsupported client operation.");

        var id = message.GetId("sessionId");
        bool? muteReply = null;
        lock (_gate)
        {
            if (_session is not { } current || current.Link != link || current.Id != id)
                return;
            switch (message.Type)
            {
                case "mic.accept" when !current.Accepted:
                    current.Accepted = true;
                    break;
                case "mic.decline" when !current.Accepted:
                    DetachLocked("手机拒绝开麦或无法获取麦克风。");
                    break;
                case "mic.mute" when current.Accepted:
                    if (!message.Payload.TryGetProperty("muted", out var muted)
                        || muted.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                        throw new InvalidDataException("Invalid mute status.");
                    UpdateMuteLocked(current, muted.GetBoolean());
                    muteReply = current.Muted;
                    break;
                case "mic.stop":
                    DetachLocked(null);
                    break;
            }
        }
        Publish();
        if (muteReply is not null)
            await link.SendAsync("mic.mute", new { sessionId = id, muted = muteReply.Value }, link.Token);
    }

    private async Task HandleAudioAsync(PeerLink link, byte[] frame)
    {
        MicSession? stopped = null;
        lock (_gate)
        {
            var sequence = BinaryPrimitives.ReadUInt32BigEndian(frame.AsSpan(20, 4));
            var sampleIndex = BinaryPrimitives.ReadUInt64BigEndian(frame.AsSpan(24, 8));
            if (_session is not { Accepted: true, Muted: false } current || current.Link != link
                || new Guid(frame.AsSpan(0, 16), bigEndian: true) != current.Id
                || BinaryPrimitives.ReadUInt32BigEndian(frame.AsSpan(16, 4)) != 1
                || sampleIndex != sequence * 960UL
                || (current.LastSequence is { } previous && sequence <= previous))
                return;

            current.LastSequence = sequence;
            current.FirstSample ??= sampleIndex;
            if (current.FirstFrameTime == 0)
                current.FirstFrameTime = Stopwatch.GetTimestamp();
            var age = Stopwatch.GetElapsedTime(current.FirstFrameTime).TotalSeconds - (sampleIndex - current.FirstSample.Value) / 48000d;
            var now = Stopwatch.GetTimestamp();
            var frameSpacing = current.LastFrameTime == 0 ? TimeSpan.Zero : Stopwatch.GetElapsedTime(current.LastFrameTime, now);
            current.LastFrameTime = now;
            if (age > 0.35)
            {
                if (frameSpacing >= TimeSpan.FromMilliseconds(12))
                {
                    current.FirstSample = sampleIndex;
                    current.FirstFrameTime = now;
                }
                return;
            }
            try
            {
                _audio.Play(frame.AsSpan(Protocol.AudioHeaderSize));
            }
            catch (Exception ex)
            {
                Log("playing decoded microphone audio", ex);
                stopped = DetachLocked("虚拟音频输出中断，请在设置中重新选择端点。");
            }
        }
        if (stopped is not null)
        {
            Publish();
            await TellStoppedAsync(stopped);
        }
    }

    private async Task RequestMicAsync(Guid peerId, CancellationToken token)
    {
        MicSession session;
        lock (_gate)
        {
            if (_session?.Link.Id == peerId)
                return;
            if (_session is not null)
                throw new InvalidOperationException("请先关闭正在使用的手机麦克风。");
            if (!_links.TryGetValue(peerId, out var link) || !link.Ready)
                throw new InvalidOperationException("手机伴侣尚未连接。");
            if (_outputId is null || !_outputs.Any(endpoint => endpoint.Id == _outputId))
                throw new InvalidOperationException("请先设置 Windows 虚拟音频线。");
            _audio.Select(_outputId);
            _error = null;
            session = new MicSession(Guid.NewGuid(), link, DateTimeOffset.UtcNow + ConsentTimeout);
            _session = session;
        }
        Publish();
        try
        {
            await session.Link.SendAsync("mic.request", new { sessionId = session.Id }, token);
        }
        catch
        {
            lock (_gate)
            {
                if (ReferenceEquals(_session, session))
                    DetachLocked("无法发送开麦请求。");
            }
            Publish();
            throw;
        }
    }

    private async Task SetMuteAsync(bool muted, CancellationToken token)
    {
        MicSession session;
        lock (_gate)
        {
            session = _session is { Accepted: true } active
                ? active
                : throw new InvalidOperationException("麦克风尚未开启。");
            UpdateMuteLocked(session, muted);
        }
        try
        {
            await session.Link.SendAsync("mic.mute", new { sessionId = session.Id, muted }, token);
        }
        catch
        {
            lock (_gate)
            {
                if (ReferenceEquals(_session, session))
                    DetachLocked("无法同步手机静音状态。");
            }
            session.Link.Cancel();
            Publish();
            throw;
        }
    }

    private async Task StopMicAsync()
    {
        MicSession? session;
        lock (_gate) session = DetachLocked(null);
        await TellStoppedAsync(session);
    }

    private async Task RemovePeerAsync(Guid id)
    {
        PeerLink? link;
        MicSession? session = null;
        lock (_gate)
        {
            _store.Remove(id);
            _links.Remove(id, out link);
            if (_session?.Link.Id == id) session = DetachLocked(null);
        }
        await TellStoppedAsync(session);
        link?.Cancel();
    }

    private MicSession? DetachLocked(string? error)
    {
        var current = _session;
        _session = null;
        _error = error;
        FlushOutputLocked();
        return current;
    }

    private void UpdateMuteLocked(MicSession session, bool muted)
    {
        if (session.Muted == muted)
            return;
        session.Muted = muted;
        session.FirstSample = null;
        session.FirstFrameTime = 0;
        session.LastFrameTime = 0;
        if (muted) FlushOutputLocked();
    }

    private void FlushOutputLocked()
    {
        try { _audio.Flush(); }
        catch (Exception ex) { Log("closing the virtual output", ex); }
    }

    private static async Task TellStoppedAsync(MicSession? session)
    {
        if (session is null)
            return;
        try
        {
            await session.Link.SendAsync("mic.stop", new { sessionId = session.Id }, session.Link.Token);
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException
            or System.Net.WebSockets.WebSocketException or ObjectDisposedException)
        {
            session.Link.Cancel();
        }
    }

    private async Task SetOutputAsync(string? id)
    {
        MicSession? stopped;
        lock (_gate)
        {
            _outputs = _audio.List();
            if (id is not null && !_outputs.Any(endpoint => endpoint.Id == id))
                throw new InvalidOperationException("所选音频端点已不可用。");
            var oldId = _outputId;
            _audio.Select(id);
            try { _store.SetOutput(id); }
            catch
            {
                _audio.Select(oldId);
                throw;
            }
            _outputId = id;
            stopped = id is null ? DetachLocked(null) : null;
            _error = null;
        }
        await TellStoppedAsync(stopped);
    }

    private async Task RefreshOutputsAsync()
    {
        MicSession? stopped = null;
        lock (_gate)
        {
            _outputs = _audio.List();
            if (_outputId is { } current && !_outputs.Any(endpoint => endpoint.Id == current))
            {
                _outputId = null;
                stopped = DetachLocked("已选虚拟音频端点不可用，请重新选择。");
                try { _audio.Select(null); }
                catch (Exception ex) { Log("clearing the missing virtual output", ex); }
            }
        }
        await TellStoppedAsync(stopped);
    }

    private async Task MonitorAsync()
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(200));
        var ticks = 0;
        try
        {
            while (await timer.WaitForNextTickAsync(_shutdown.Token))
            {
                MicSession? timedOut = null;
                bool active;
                lock (_gate)
                {
                    if (_session is { Accepted: false } current && current.Deadline <= DateTimeOffset.UtcNow)
                        timedOut = DetachLocked("等待手机确认超时。");
                    if (_pair is { } pair && pair.ExpiresAt <= DateTimeOffset.UtcNow)
                        _pair = null;
                    active = _session is { Accepted: true, Muted: false };
                }
                var refresh = ++ticks % 10 == 0;
                if (refresh)
                {
                    try
                    {
                        var addresses = FindLanAddresses();
                        AddressCandidate? restore = null;
                        bool direct;
                        lock (_gate)
                        {
                            direct = _lanDirect;
                            var directAddress = direct ? _lanAddress?.Address : null;
                            _lanCandidates = addresses.Where(address => !address.Address.Equals(directAddress)).ToArray();
                            if (_lan is null && DateTimeOffset.UtcNow >= _lanRetryAfter && _store.LanAddress is { } saved)
                            {
                                restore = addresses.FirstOrDefault(address => address.Address.ToString() == saved);
                                _lanRetryAfter = DateTimeOffset.UtcNow.AddSeconds(15);
                            }
                        }
                        if (direct && !_wifiDirect.HasLiveRoute())
                            await StopDirectAsync(_shutdown.Token, onlyIfLost: true);
                        if (restore is not null)
                            await RestoreLanAsync(restore, _shutdown.Token);
                        if (!_rfcomm.IsListening && DateTimeOffset.UtcNow >= _bluetoothRetryAfter)
                        {
                            _bluetoothRetryAfter = DateTimeOffset.UtcNow.AddSeconds(15);
                            await StartBluetoothAsync(_shutdown.Token);
                        }
                        await RefreshOutputsAsync();
                    }
                    catch (Exception ex)
                    {
                        Log("refreshing audio endpoints", ex);
                    }
                }
                if (active || refresh || timedOut is not null)
                    Publish();
                await TellStoppedAsync(timedOut);
            }
        }
        catch (OperationCanceledException) when (_shutdown.IsCancellationRequested) { }
    }

    public async ValueTask DisposeAsync()
    {
        _shutdown.Cancel();
        PeerLink[] links;
        lock (_gate)
        {
            links = _links.Values.ToArray();
            DetachLocked(null);
        }
        foreach (var link in links) link.Cancel();
        try { await _startup; }
        catch (OperationCanceledException) { }
        await _monitor;
        await _rfcomm.DisposeAsync();
        try { await StopLanAsync(); }
        finally { await _wifiDirect.DisposeAsync(); }
        lock (_gate) _audio.Dispose();
        _certificate?.Dispose();
        _shutdown.Dispose();
    }

    private static void Log(string operation, Exception ex) =>
        Console.Error.WriteLine($"[microphone] {operation}: {ex.GetType().Name}");

    private sealed record PairWindow(string Transport, byte[] Token, DateTimeOffset ExpiresAt, bool Direct);

    private sealed record AddressCandidate(string Name, IPAddress Address, int PrefixLength)
    {
        public bool Contains(IPAddress? remote)
        {
            if (remote?.IsIPv4MappedToIPv6 == true) remote = remote.MapToIPv4();
            if (remote?.AddressFamily != AddressFamily.InterNetwork)
                return false;
            var mask = uint.MaxValue << (32 - PrefixLength);
            return (BinaryPrimitives.ReadUInt32BigEndian(Address.GetAddressBytes()) & mask)
                == (BinaryPrimitives.ReadUInt32BigEndian(remote.GetAddressBytes()) & mask);
        }
    }

    private sealed class MicSession(Guid id, PeerLink link, DateTimeOffset deadline)
    {
        public Guid Id { get; } = id;
        public PeerLink Link { get; } = link;
        public DateTimeOffset Deadline { get; } = deadline;
        public bool Accepted { get; set; }
        public bool Muted { get; set; }
        public uint? LastSequence { get; set; }
        public ulong? FirstSample { get; set; }
        public long FirstFrameTime { get; set; }
        public long LastFrameTime { get; set; }
    }

    private sealed class PeerLink(Guid id, string transport, WireTransport wire, CancellationTokenSource lifetime)
    {
        private readonly SemaphoreSlim _write = new(1);
        public Guid Id { get; } = id;
        public string Transport { get; } = transport;
        public CancellationToken Token { get; } = lifetime.Token;
        public bool Ready { get; set; }

        public async Task SendAsync(string type, object payload, CancellationToken token)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Token, token);
            timeout.CancelAfter(ControlTimeout);
            await _write.WaitAsync(timeout.Token);
            try { await wire.WriteAsync(Protocol.EncodeControl(type, payload), timeout.Token); }
            finally { _write.Release(); }
        }

        public void Cancel()
        {
            try { lifetime.Cancel(); }
            catch (ObjectDisposedException) { }
        }
    }
}
