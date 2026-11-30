using System.Text.Json;
using NAudio.CoreAudioApi;
using Windows.Devices.Enumeration;
using Windows.Media.Audio;

namespace BlueEar.Native;

internal sealed class A2dpRole : IBridgeRole
{
    private sealed record PlaybackDevice(string Id, string Name);

    private sealed record Snapshot(
        IReadOnlyList<PlaybackDevice> Devices,
        string? ActiveDeviceId,
        string State,
        string? Error,
        string? SystemOutputId,
        string? SystemOutputName,
        long Revision,
        PlaybackBoostSnapshot Boost,
        OutputEffectsSnapshot OutputEffects);

    private sealed class Session(AudioPlaybackConnection connection)
    {
        internal AudioPlaybackConnection Connection { get; } = connection;
        internal TaskCompletionSource Opened { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal bool Started { get; set; }
        internal string? OpenedRenderId { get; set; }
    }

    private readonly Action<string, object> _emit;
    private readonly DeviceWatcher _watcher;
    private readonly PlaybackAmplifier _boost;
    private readonly IOutputEffectsProvider _outputEffects = new EqualizerApoOutputEffects();
    private readonly object _stateGate = new();
    private readonly Dictionary<string, DeviceInformation> _devices = [];
    private Session? _session;
    private string? _activeDeviceId;
    private string _state = "idle";
    private string? _error;
    private long _revision;
    private bool _disposed;

    internal A2dpRole(Action<string, object> emit)
    {
        _emit = emit;
        _watcher = DeviceInformation.CreateWatcher(AudioPlaybackConnection.GetDeviceSelector());
        _watcher.Added += OnAdded;
        _watcher.Updated += OnUpdated;
        _watcher.Removed += OnRemoved;
        _watcher.Stopped += OnStopped;
        _boost = new PlaybackAmplifier(PublishBoostChange);
        _boost.Refresh();
        EnsureWatcherStarted();
    }

    public async Task<object> HandleAsync(string method, JsonElement args, CancellationToken cancellationToken)
    {
        switch (method)
        {
            case "status":
            case "list":
                EnsureWatcherStarted();
                _boost.Refresh();
                return Latest();
            case "boost.start":
                return StartBoost(args);
            case "boost.gain":
                lock (_stateGate)
                {
                    _boost.SetGain(ReadGain(args));
                    return PublishLatestLocked();
                }
            case "boost.stop":
                lock (_stateGate)
                {
                    _boost.Stop();
                    return PublishLatestLocked();
                }
            case "outputEffects.apply":
                return ApplyOutputEffects(args);
            case "connect":
                if (!args.TryGetProperty("deviceId", out var value) || value.ValueKind != JsonValueKind.String ||
                    string.IsNullOrWhiteSpace(value.GetString()))
                    throw new BridgeException("invalid_arguments", "请选择一个蓝牙播放设备");
                return await ConnectAsync(value.GetString()!, cancellationToken);
            case "disconnect":
                try
                {
                    CloseSession();
                    return SetState("idle");
                }
                catch (Exception exception)
                {
                    return SetState("failed", error: $"关闭蓝牙连接失败。{exception.Message}");
                }
            default:
                throw new BridgeException("unknown_method", "未知的蓝牙播放命令");
        }
    }

    private Snapshot StartBoost(JsonElement args)
    {
        var sourceId = ReadDeviceId(args, "sourceId");
        var outputId = ReadDeviceId(args, "outputId");
        var gainDb = ReadGain(args);
        lock (_stateGate)
        {
            if (_state != "connected" || _session is not { } session
                || session.Connection.State != AudioPlaybackConnectionState.Opened)
                throw new BridgeException("boost_playback_required", "请先开始接收蓝牙播放。");
            if (!StringComparer.OrdinalIgnoreCase.Equals(session.OpenedRenderId, sourceId))
                throw new BridgeException("boost_route_changed", "Windows 输出已变更，请停止并重新开始接收后开启放大。");
            var outputEffects = _outputEffects.Snapshot(_boost.Snapshot().Outputs);
            if (outputEffects.Outputs.Any(output => StringComparer.OrdinalIgnoreCase.Equals(output.Id, outputId)
                && output.State == "ready" && output.GainDb > 0))
                throw new BridgeException("output_effects_conflict", "此播放设备已配置 Equalizer APO 增益，请先调回 0 dB。");
            _boost.Start(sourceId, outputId, gainDb);
            return PublishLatestLocked();
        }
    }

    private Snapshot ApplyOutputEffects(JsonElement args)
    {
        var outputId = ReadDeviceId(args, "outputId");
        var gainDb = ReadGain(args);
        lock (_stateGate)
        {
            _boost.Refresh();
            var boost = _boost.Snapshot();
            var output = boost.Outputs.FirstOrDefault(output => StringComparer.OrdinalIgnoreCase.Equals(output.Id, outputId));
            if (output is null)
                throw new BridgeException("output_effects_device_unavailable", "请选择仍在使用的实体 Windows 播放设备。");
            if (gainDb > 0 && boost.Active && StringComparer.OrdinalIgnoreCase.Equals(boost.OutputId, output.Id))
                throw new BridgeException("output_effects_conflict", "此播放设备正在使用 BlueEar 播放增强，请先停止增强。");
            _outputEffects.Apply(output.Id, gainDb);
            return PublishLatestLocked();
        }
    }

    private static string ReadDeviceId(JsonElement args, string key) =>
        args.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(value.GetString())
            ? value.GetString()!
            : throw new BridgeException("invalid_boost_route", "请选择有效的播放增益输入和输出。");

    private static double ReadGain(JsonElement args) =>
        args.TryGetProperty("gainDb", out var value) && value.ValueKind == JsonValueKind.Number
            && value.TryGetDouble(out var gainDb)
            ? gainDb
            : throw new BridgeException("invalid_boost_gain", "请提供有效的播放增益。");

    private async Task<Snapshot> ConnectAsync(string id, CancellationToken cancellationToken)
    {
        string? previousId;
        lock (_stateGate)
        {
            if (!_devices.ContainsKey(id))
                throw new BridgeException("device_unavailable", "蓝牙设备已离线，可在 Windows 设置中重新连接");
            if (_state == "connected" && _activeDeviceId == id)
                return Latest();

            previousId = _state == "connected" ? _activeDeviceId : null;
        }

        try
        {
            CloseSession();
            await OpenSessionAsync(id, cancellationToken);
            return Latest();
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            string failure = Describe(exception);
            CloseAfterFailure();
            if (previousId is not null)
            {
                try
                {
                    await OpenSessionAsync(previousId, cancellationToken);
                    lock (_stateGate)
                    {
                        _error = _state == "connected"
                            ? $"切换失败，已恢复原设备。{failure}"
                            : $"切换失败，原设备也未能保持连接。{failure}";
                        return PublishLatestLocked();
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    throw;
                }
                catch
                {
                    CloseAfterFailure();
                }
            }

            return SetState("failed", error: failure);
        }
    }

    private async Task OpenSessionAsync(string id, CancellationToken cancellationToken)
    {
        SetState("connecting", id);
        var connection = AudioPlaybackConnection.TryCreateFromId(id)
            ?? throw new BridgeException("device_unavailable", "Windows 无法为该设备创建播放连接");
        var session = new Session(connection);
        lock (_stateGate)
        {
            _session = session;
        }

        connection.StateChanged += OnConnectionStateChanged;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(12));
        var startingRenderId = SystemOutput().Id;

        // AudioPlaybackConnection.Close can crash on build 22000 before Start completes.
        await connection.StartAsync().AsTask(deadline.Token);
        session.Started = true;

        var result = await connection.OpenAsync().AsTask(deadline.Token);
        if (result.Status != AudioPlaybackConnectionOpenResultStatus.Success)
            throw new BridgeException("a2dp_open_failed", result.Status switch
            {
                AudioPlaybackConnectionOpenResultStatus.RequestTimedOut => "蓝牙播放连接超时",
                AudioPlaybackConnectionOpenResultStatus.DeniedBySystem => "Windows 拒绝打开蓝牙播放连接",
                _ => $"蓝牙播放连接失败 ({result.Status})"
            });

        // Windows can return Success before publishing the Opened state.
        if (connection.State == AudioPlaybackConnectionState.Opened)
            session.Opened.TrySetResult();
        await session.Opened.Task.WaitAsync(deadline.Token);

        lock (_stateGate)
        {
            deadline.Token.ThrowIfCancellationRequested();
            if (!ReferenceEquals(_session, session) || connection.State != AudioPlaybackConnectionState.Opened)
                throw new BridgeException("a2dp_open_failed", "蓝牙播放连接在打开时中断，可重新连接");
            var openedRenderId = SystemOutput().Id;
            if (StringComparer.OrdinalIgnoreCase.Equals(startingRenderId, openedRenderId))
                session.OpenedRenderId = openedRenderId;
            ChangeState("connected", id);
            PublishLatestLocked();
        }
    }

    private void OnConnectionStateChanged(AudioPlaybackConnection sender, object args)
    {
        lock (_stateGate)
        {
            if (_session is not { } session || session.Connection != sender)
                return;
            var state = sender.State;
            if (state == AudioPlaybackConnectionState.Opened)
                session.Opened.TrySetResult();
            else if (state == AudioPlaybackConnectionState.Closed && _state == "connected")
            {
                ChangeState("failed", error: "蓝牙播放连接已中断，可重新连接");
                PublishLatestLocked();
            }
        }
    }

    private static string Describe(Exception exception) =>
        exception is OperationCanceledException ? "蓝牙播放连接超时" : exception.Message;

    private void CloseAfterFailure()
    {
        try
        {
            CloseSession();
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"A2DP cleanup: {exception.GetType().Name}");
        }
    }

    private void CloseSession()
    {
        Session? closing;
        lock (_stateGate)
        {
            _boost.Stop();
            closing = _session;
            _session = null;
        }
        if (closing is null)
            return;

        closing.Connection.StateChanged -= OnConnectionStateChanged;
        if (closing.Started)
            closing.Connection.Dispose();
    }

    private void EnsureWatcherStarted()
    {
        if (_watcher.Status is DeviceWatcherStatus.Created or DeviceWatcherStatus.Stopped or DeviceWatcherStatus.Aborted)
            _watcher.Start();
    }

    private void OnAdded(DeviceWatcher sender, DeviceInformation device)
    {
        lock (_stateGate)
        {
            _devices[device.Id] = device;
            PublishLatestLocked();
        }
    }

    private void OnUpdated(DeviceWatcher sender, DeviceInformationUpdate update)
    {
        lock (_stateGate)
        {
            if (!_devices.TryGetValue(update.Id, out var device))
                return;
            device.Update(update);
            PublishLatestLocked();
        }
    }

    private void OnRemoved(DeviceWatcher sender, DeviceInformationUpdate update)
    {
        lock (_stateGate)
        {
            _devices.Remove(update.Id);
            if (_activeDeviceId == update.Id && _state == "connected")
                ChangeState("failed", error: "蓝牙播放设备已离线");
            PublishLatestLocked();
        }
    }

    private void OnStopped(DeviceWatcher sender, object args)
    {
        lock (_stateGate)
        {
            _devices.Clear();
            ChangeState("failed", error: "Windows 蓝牙设备监视已停止，可刷新重试");
            PublishLatestLocked();
        }
    }

    private Snapshot SetState(string state, string? id = null, string? error = null)
    {
        lock (_stateGate)
        {
            ChangeState(state, id, error);
            return PublishLatestLocked();
        }
    }

    private void ChangeState(string state, string? id = null, string? error = null)
    {
        if (_state == "connected" && (state != "connected" || _activeDeviceId != id))
            _boost.Stop();
        _state = state;
        _activeDeviceId = id;
        _error = error;
    }

    private Snapshot Latest()
    {
        lock (_stateGate)
        {
            return LatestLocked();
        }
    }

    private Snapshot LatestLocked()
    {
        var boost = _boost.Snapshot();
        var systemOutput = SystemOutput();
        return new(
            _devices.Values
                .Select(device => new PlaybackDevice(device.Id, device.Name))
                .OrderBy(device => device.Name, StringComparer.CurrentCultureIgnoreCase)
                .ToArray(),
            _activeDeviceId,
            _state,
            _error,
            systemOutput.Id,
            systemOutput.Name,
            _revision,
            boost,
            _outputEffects.Snapshot(boost.Outputs));
    }

    private static (string? Id, string? Name) SystemOutput()
    {
        try
        {
            using var enumerator = new MMDeviceEnumerator();
            using var output = enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            return (output.ID, output.FriendlyName);
        }
        catch (Exception exception) when (exception is System.Runtime.InteropServices.COMException or InvalidOperationException)
        {
            return (null, null);
        }
    }

    private Snapshot PublishLatestLocked()
    {
        _revision++;
        var snapshot = LatestLocked();
        _emit("a2dp", snapshot);
        return snapshot;
    }

    private void PublishBoostChange()
    {
        lock (_stateGate)
        {
            if (!_disposed)
                PublishLatestLocked();
        }
    }

    public ValueTask DisposeAsync()
    {
        lock (_stateGate)
            _disposed = true;
        _watcher.Added -= OnAdded;
        _watcher.Updated -= OnUpdated;
        _watcher.Removed -= OnRemoved;
        _watcher.Stopped -= OnStopped;
        if (_watcher.Status is DeviceWatcherStatus.Started or DeviceWatcherStatus.EnumerationCompleted)
            _watcher.Stop();
        CloseAfterFailure();
        _boost.Dispose();
        return ValueTask.CompletedTask;
    }
}
