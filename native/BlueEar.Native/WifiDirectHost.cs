using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using Windows.Devices.WiFiDirect;
using Windows.Security.Credentials;

namespace BlueEar.Native;

internal sealed record WifiDirectRoute(string InterfaceId, string Name, IPAddress Address, int PrefixLength);
internal sealed record WifiDirectNetwork(WifiDirectRoute Route, string Ssid, string Passphrase);

internal sealed class WifiDirectHost : IAsyncDisposable
{
    private static readonly TimeSpan StartDeadline = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan StopDeadline = TimeSpan.FromSeconds(2);
    private readonly object _gate = new();
    private Group? _group;

    internal bool IsActive
    {
        get
        {
            lock (_gate)
            {
                return _group is { Network: not null } group
                    && group.Publisher.Status == WiFiDirectAdvertisementPublisherStatus.Started;
            }
        }
    }

    internal bool HasLiveRoute()
    {
        WifiDirectRoute? route;
        lock (_gate) route = _group?.Network?.Route;
        return route is not null && IsActive
            && FindRoutes().Any(current => current.InterfaceId == route.InterfaceId
                && current.Address.Equals(route.Address) && current.PrefixLength == route.PrefixLength);
    }

    internal async Task<WifiDirectNetwork> StartAsync(CancellationToken token)
    {
        lock (_gate)
        {
            if (_group is { Network: { } existing } && IsActive && HasLiveRoute())
                return existing;
        }
        await StopAsync();
        token.ThrowIfCancellationRequested();

        var existingRoutes = FindRoutes().Select(route => (route.InterfaceId, route.Address)).ToHashSet();
        var ssid = "DIRECT-BE-BlueEar-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(3));
        var passphrase = Convert.ToHexString(RandomNumberGenerator.GetBytes(12));
        try
        {
            var publisher = new WiFiDirectAdvertisementPublisher();
            publisher.Advertisement.IsAutonomousGroupOwnerEnabled = true;
            var legacy = publisher.Advertisement.LegacySettings;
            legacy.IsEnabled = true;
            legacy.Ssid = ssid;
            legacy.Passphrase = new PasswordCredential { Password = passphrase };

            var group = new Group(publisher);
            lock (_gate) _group = group;
            publisher.StatusChanged += OnPublisherStateChanged;

            var elapsed = Stopwatch.StartNew();
            publisher.Start();
            while (elapsed.Elapsed < StartDeadline)
            {
                token.ThrowIfCancellationRequested();
                if (publisher.Status is WiFiDirectAdvertisementPublisherStatus.Aborted
                    or WiFiDirectAdvertisementPublisherStatus.Stopped)
                {
                    WiFiDirectError error;
                    lock (_gate) error = group.Error;
                    throw new BridgeException("direct_start_failed", error switch
                    {
                        WiFiDirectError.RadioNotAvailable => "Wi-Fi 直连不可用。请确认 Windows 已打开 Wi-Fi。",
                        WiFiDirectError.ResourceInUse => "Wi-Fi 无线资源被占用。请确认 Windows 移动热点已关闭后重试。",
                        _ => "Windows 未能启动 Wi-Fi 直连，请检查无线网卡和移动热点状态。",
                    });
                }
                if (publisher.Status == WiFiDirectAdvertisementPublisherStatus.Started)
                {
                    if (group.Listener is null)
                    {
                        group.Listener = new WiFiDirectConnectionListener();
                        group.Listener.ConnectionRequested += OnConnectionRequested;
                    }
                    var routes = FindRoutes().Where(route => !existingRoutes.Contains((route.InterfaceId, route.Address))).ToArray();
                    if (routes.Length > 1)
                        throw new BridgeException("direct_address_ambiguous", "Windows 创建了多个 Wi-Fi 直连地址，无法确定连接所用地址。");
                    if (routes.Length == 1)
                    {
                        var network = new WifiDirectNetwork(routes[0], ssid, passphrase);
                        lock (_gate) group.Network = network;
                        return network;
                    }
                }
                await Task.Delay(100, token);
            }
            throw new BridgeException("direct_address_timeout", "Wi-Fi 直连启动超时，Windows 未给新建的直连网卡分配 IPv4 地址。");
        }
        catch (Exception exception) when (exception is not (OperationCanceledException or BridgeException))
        {
            Report("start", exception);
            await StopAsync();
            throw new BridgeException("direct_start_failed", "Windows 无法创建 Wi-Fi 直连。请检查无线网卡和移动热点状态。");
        }
        catch
        {
            await StopAsync();
            throw;
        }
    }

    private static IEnumerable<WifiDirectRoute> FindRoutes()
    {
        foreach (var adapter in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (adapter.OperationalStatus != OperationalStatus.Up
                || !adapter.Description.Contains("Microsoft Wi-Fi Direct Virtual Adapter", StringComparison.OrdinalIgnoreCase)
                || !adapter.Supports(NetworkInterfaceComponent.IPv4))
                continue;
            foreach (var unicast in adapter.GetIPProperties().UnicastAddresses)
            {
                if (unicast.Address.AddressFamily != AddressFamily.InterNetwork
                    || unicast.DuplicateAddressDetectionState != DuplicateAddressDetectionState.Preferred
                    || unicast.PrefixLength is < 1 or > 30)
                    continue;
                var bytes = unicast.Address.GetAddressBytes();
                if (bytes[0] == 10 || bytes[0] == 172 && bytes[1] is >= 16 and <= 31
                    || bytes[0] == 192 && bytes[1] == 168)
                    yield return new(adapter.Id, adapter.Name, unicast.Address, unicast.PrefixLength);
            }
        }
    }

    private void OnPublisherStateChanged(
        WiFiDirectAdvertisementPublisher sender, WiFiDirectAdvertisementPublisherStatusChangedEventArgs args)
    {
        lock (_gate)
        {
            if (_group is { } group && group.Publisher == sender)
                group.Error = args.Error;
        }
    }

    private async void OnConnectionRequested(
        WiFiDirectConnectionListener sender, WiFiDirectConnectionRequestedEventArgs args)
    {
        WiFiDirectDevice? peer = null;
        Group? group;
        lock (_gate) group = _group?.Listener == sender ? _group : null;
        try
        {
            using var request = args.GetConnectionRequest();
            if (group is null)
                return;
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(group.Token);
            deadline.CancelAfter(StartDeadline);
            peer = await WiFiDirectDevice.FromIdAsync(request.DeviceInformation.Id).AsTask(deadline.Token);
            if (peer is null)
                return;

            lock (_gate)
            {
                if (_group != group || group.Peers.Count >= 8)
                    return;
                peer.ConnectionStatusChanged += OnPeerStateChanged;
                group.Peers.Add(peer);
                peer = null;
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception exception) { Report("accept station", exception); }
        finally
        {
            ClosePeer(peer);
        }
    }

    private void OnPeerStateChanged(WiFiDirectDevice sender, object args)
    {
        try
        {
            if (sender.ConnectionStatus == WiFiDirectConnectionStatus.Connected)
                return;
            bool removed;
            lock (_gate) removed = _group?.Peers.Remove(sender) == true;
            if (removed)
            {
                sender.ConnectionStatusChanged -= OnPeerStateChanged;
                ClosePeer(sender);
            }
        }
        catch (Exception exception) { Report("close station", exception); }
    }

    internal async Task StopAsync()
    {
        Group? group;
        lock (_gate)
        {
            group = _group;
            _group = null;
        }
        if (group is null)
            return;

        group.Lifetime.Cancel();
        try
        {
            if (group.Listener is not null)
                group.Listener.ConnectionRequested -= OnConnectionRequested;
            group.Publisher.StatusChanged -= OnPublisherStateChanged;
            if (group.Publisher.Status is not (WiFiDirectAdvertisementPublisherStatus.Stopped
                or WiFiDirectAdvertisementPublisherStatus.Aborted))
            {
                group.Publisher.Stop();
                var elapsed = Stopwatch.StartNew();
                while (group.Publisher.Status is not (WiFiDirectAdvertisementPublisherStatus.Stopped
                    or WiFiDirectAdvertisementPublisherStatus.Aborted) && elapsed.Elapsed < StopDeadline)
                    await Task.Delay(100);
            }
        }
        catch (Exception exception) { Report("stop", exception); }
        finally
        {
            foreach (var peer in group.Peers)
            {
                try { peer.ConnectionStatusChanged -= OnPeerStateChanged; }
                catch (Exception exception) { Report("unsubscribe station", exception); }
                ClosePeer(peer);
            }
            group.Lifetime.Dispose();
        }
    }

    private static void ClosePeer(WiFiDirectDevice? peer)
    {
        try { peer?.Dispose(); }
        catch (Exception exception) { Report("dispose station", exception); }
    }

    private static void Report(string operation, Exception exception) =>
        Console.Error.WriteLine($"[wifi direct] {operation}: {exception.GetType().Name}");

    public ValueTask DisposeAsync() => new(StopAsync());

    private sealed class Group(WiFiDirectAdvertisementPublisher publisher)
    {
        public WiFiDirectAdvertisementPublisher Publisher { get; } = publisher;
        public WiFiDirectConnectionListener? Listener { get; set; }
        public WifiDirectNetwork? Network { get; set; }
        public WiFiDirectError Error { get; set; }
        public CancellationTokenSource Lifetime { get; } = new();
        public CancellationToken Token => Lifetime.Token;
        public List<WiFiDirectDevice> Peers { get; } = [];
    }
}
