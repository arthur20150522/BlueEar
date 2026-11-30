using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;
using NAudio.Wave;

namespace BlueEar.Native;

internal sealed record PlaybackBoostInput(string Id, string Name, string Group);
internal sealed record PlaybackBoostOutput(string Id, string Name);
internal sealed record PlaybackBoostSnapshot(
    IReadOnlyList<PlaybackBoostInput> Inputs,
    IReadOnlyList<PlaybackBoostOutput> Outputs,
    string? SourceId,
    string? ActiveSourceId,
    string? OutputId,
    double GainDb,
    bool Active,
    string? Error);

internal sealed class PlaybackAmplifier : IMMNotificationClient, IDisposable
{
    private readonly object _gate = new();
    private readonly Action _changed;
    private MMDeviceEnumerator? _devices;
    private IReadOnlyList<PlaybackBoostInput> _inputs = [];
    private IReadOnlyList<PlaybackBoostOutput> _outputs = [];
    private string? _sourceId;
    private string? _outputId;
    private string? _error;
    private double _gainDb;
    private Pipeline? _pipeline;
    private bool _notificationRegistered;
    private bool _disposed;
    private int _refreshQueued;

    internal PlaybackAmplifier(Action changed)
    {
        _changed = changed;
    }

    internal PlaybackBoostSnapshot Snapshot()
    {
        lock (_gate)
        {
            return new(
                _inputs, _outputs, _sourceId, _pipeline?.SourceId, _outputId,
                _gainDb, _pipeline is not null, _error);
        }
    }

    internal void Start(string sourceId, string outputId, double gainDb)
    {
        PlaybackGainLimiter.ValidateGain(gainDb);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            RefreshLocked();
            if (!IdEquals(sourceId, _sourceId))
                throw new BridgeException("boost_source_required", "请先在 Windows 声音设置中将支持的虚拟音频设备设为默认输出。");
            if (IdEquals(sourceId, outputId) || !_outputs.Any(output => IdEquals(output.Id, outputId)))
                throw new BridgeException("boost_output_required", "请选择另一台可用的实体扬声器或耳机。");

            MMDevice? source = null;
            MMDevice? output = null;
            try
            {
                var devices = _devices!;
                source = devices.GetDevice(sourceId);
                output = devices.GetDevice(outputId);
                if (source.State != DeviceState.Active || VirtualGroup(source) is null
                    || output.State != DeviceState.Active || !IsSpeakerOrHeadphones(output)
                    || !IdEquals(sourceId, DefaultRenderId(devices)))
                    throw new BridgeException("boost_route_changed", "Windows 声音输出已更改，请重新选择播放增益路径。");
                StopLocked(null);
                var pipeline = new Pipeline(source, output, gainDb, QueueFailure);
                source = null;
                output = null;
                _pipeline = pipeline;
                pipeline.Start();
                _outputId = outputId;
                _gainDb = gainDb;
            }
            catch (BridgeException)
            {
                throw;
            }
            catch (Exception exception)
            {
                Report("start", exception);
                StopLocked("无法启动播放增益，请检查虚拟音频设备和监听输出。");
            }
            finally
            {
                source?.Dispose();
                output?.Dispose();
            }
        }
    }

    internal void SetGain(double gainDb)
    {
        PlaybackGainLimiter.ValidateGain(gainDb);
        lock (_gate)
        {
            _gainDb = gainDb;
            _pipeline?.SetGain(gainDb);
        }
    }

    internal void Stop()
    {
        lock (_gate)
        {
            StopLocked(null);
        }
    }

    internal void Refresh()
    {
        lock (_gate)
        {
            if (!_disposed)
                RefreshLocked();
        }
    }

    private void RefreshLocked()
    {
        try
        {
            var devices = _devices ??= new MMDeviceEnumerator();
            if (!_notificationRegistered)
            {
                Marshal.ThrowExceptionForHR(devices.RegisterEndpointNotificationCallback(this));
                _notificationRegistered = true;
            }

            var inputs = new List<PlaybackBoostInput>();
            var outputs = new List<PlaybackBoostOutput>();
            foreach (var device in devices.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
            {
                using (device)
                {
                    var group = VirtualGroup(device);
                    if (group is not null)
                        inputs.Add(new(device.ID, device.FriendlyName, group));
                    else if (IsSpeakerOrHeadphones(device))
                        outputs.Add(new(device.ID, device.FriendlyName));
                }
            }

            _inputs = inputs.OrderBy(input => input.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
            _outputs = outputs.OrderBy(output => output.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
            var defaultId = DefaultRenderId(devices);
            _sourceId = _inputs.FirstOrDefault(input => IdEquals(input.Id, defaultId))?.Id;
            if (_pipeline is { } pipeline
                && (!IdEquals(pipeline.SourceId, _sourceId) || !_outputs.Any(output => IdEquals(output.Id, pipeline.OutputId))))
                StopLocked("Windows 默认输出或监听设备已更改，播放增益已停止。");
        }
        catch (Exception exception) when (exception is COMException or InvalidOperationException)
        {
            Report("enumerate", exception);
            _inputs = [];
            _outputs = [];
            _sourceId = null;
            StopLocked("无法读取 Windows 声音设备。");
        }
    }

    private static string? DefaultRenderId(MMDeviceEnumerator devices)
    {
        try
        {
            using var device = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            return device.ID;
        }
        catch (COMException)
        {
            return null;
        }
    }

    private static string? VirtualGroup(MMDevice device)
    {
        string driver = (device.DeviceFriendlyName ?? "").Trim();
        return (driver.Contains("VB-Audio", StringComparison.OrdinalIgnoreCase)
                && driver.Contains("Cable", StringComparison.OrdinalIgnoreCase))
            || driver.Contains("网易虚拟音频设备", StringComparison.Ordinal)
            ? driver
            : null;
    }

    private static bool IsSpeakerOrHeadphones(MMDevice device)
    {
        string driver = device.DeviceFriendlyName ?? "";
        if (VirtualGroup(device) is not null || driver.Contains("virtual", StringComparison.OrdinalIgnoreCase)
            || driver.Contains("voicemeeter", StringComparison.OrdinalIgnoreCase)
            || driver.Contains("broadcast", StringComparison.OrdinalIgnoreCase)
            || driver.Contains("虚拟", StringComparison.Ordinal))
            return false;

        var key = PropertyKeys.PKEY_AudioEndpoint_FormFactor;
        if (!device.Properties.Contains(key))
            return false;
        // Speakers, headphones, headsets, handsets, digital outputs and display speakers.
        return device.Properties[key].Value is uint formFactor && formFactor is 1 or 3 or 5 or 6 or 8 or 9;
    }

    private static bool IdEquals(string? first, string? second) =>
        StringComparer.OrdinalIgnoreCase.Equals(first, second);

    private void QueueRefresh()
    {
        if (Interlocked.Exchange(ref _refreshQueued, 1) != 0)
            return;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            Interlocked.Exchange(ref _refreshQueued, 0);
            lock (_gate)
            {
                if (_disposed)
                    return;
                RefreshLocked();
            }
            _changed();
        });
    }

    private void QueueFailure(Pipeline pipeline, Exception? exception)
    {
        ThreadPool.QueueUserWorkItem(_ =>
        {
            lock (_gate)
            {
                if (_pipeline != pipeline)
                    return;
                if (exception is not null)
                    Report("stream stopped", exception);
                StopLocked("虚拟音频捕获或监听输出已中断，播放增益已停止。");
            }
            _changed();
        });
    }

    private void StopLocked(string? error)
    {
        var pipeline = _pipeline;
        _pipeline = null;
        _error = error;
        if (pipeline is not null)
            pipeline.Dispose();
    }

    public void OnDeviceStateChanged(string id, DeviceState state) => QueueRefresh();
    public void OnDeviceAdded(string id) => QueueRefresh();
    public void OnDeviceRemoved(string id) => QueueRefresh();
    public void OnPropertyValueChanged(string id, PropertyKey key) => QueueRefresh();
    public void OnDefaultDeviceChanged(DataFlow flow, Role role, string id)
    {
        if (flow == DataFlow.Render && role == Role.Multimedia)
            QueueRefresh();
    }

    private static void Report(string action, Exception exception) =>
        Console.Error.WriteLine($"[playback gain] {action}: {exception.GetType().Name}");

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            _disposed = true;
            StopLocked(null);
            if (_devices is null)
                return;
            try
            {
                if (_notificationRegistered)
                    _devices.UnregisterEndpointNotificationCallback(this);
            }
            finally
            {
                _devices.Dispose();
            }
        }
    }

    private sealed class Pipeline : IDisposable
    {
        private readonly WasapiLoopbackCapture _capture;
        private readonly WasapiOut _render;
        private readonly MMDevice _source;
        private readonly MMDevice _output;
        private readonly BufferedWaveProvider _buffer;
        private readonly PlaybackGainLimiter _gain;
        private readonly Action<Pipeline, Exception?> _failed;

        internal Pipeline(MMDevice source, MMDevice output, double gainDb, Action<Pipeline, Exception?> failed)
        {
            SourceId = source.ID;
            OutputId = output.ID;
            _source = source;
            _output = output;
            _failed = failed;
            _capture = new WasapiLoopbackCapture(source);
            try
            {
                _buffer = new BufferedWaveProvider(_capture.WaveFormat)
                {
                    BufferDuration = TimeSpan.FromMilliseconds(150),
                    DiscardOnBufferOverflow = true,
                    ReadFully = true,
                };
                _gain = new PlaybackGainLimiter(_buffer.ToSampleProvider(), gainDb);
                _render = new WasapiOut(output, AudioClientShareMode.Shared, true, 40);
                try
                {
                    _render.Init(_gain.ToWaveProvider());
                }
                catch
                {
                    _render.Dispose();
                    throw;
                }
            }
            catch
            {
                _capture.Dispose();
                throw;
            }
        }

        internal string SourceId { get; }
        internal string OutputId { get; }

        internal void Start()
        {
            _capture.DataAvailable += OnAudio;
            _capture.RecordingStopped += OnStopped;
            _render.PlaybackStopped += OnStopped;
            _capture.StartRecording();
            _render.Play();
        }

        internal void SetGain(double gainDb) => _gain.SetGain(gainDb);

        private void OnAudio(object? sender, WaveInEventArgs args)
        {
            if (_buffer.BufferedDuration > TimeSpan.FromMilliseconds(100))
                _buffer.ClearBuffer();
            _buffer.AddSamples(args.Buffer, 0, args.BytesRecorded);
        }

        private void OnStopped(object? sender, StoppedEventArgs args) => _failed(this, args.Exception);

        public void Dispose()
        {
            _capture.DataAvailable -= OnAudio;
            _capture.RecordingStopped -= OnStopped;
            _render.PlaybackStopped -= OnStopped;
            try { _capture.Dispose(); }
            catch (Exception exception) { Report("close capture", exception); }
            try { _render.Dispose(); }
            catch (Exception exception) { Report("close renderer", exception); }
            try { _source.Dispose(); }
            catch (Exception exception) { Report("close source endpoint", exception); }
            try { _output.Dispose(); }
            catch (Exception exception) { Report("close output endpoint", exception); }
        }
    }
}

internal sealed class PlaybackGainLimiter : ISampleProvider
{
    private const float Ceiling = 0.98f;
    private readonly ISampleProvider _source;
    private readonly float _release;
    private float _gain;
    private float _attenuation = 1f;

    internal PlaybackGainLimiter(ISampleProvider source, double gainDb)
    {
        _source = source;
        _release = MathF.Exp(-1f / (.08f * source.WaveFormat.SampleRate));
        SetGain(gainDb);
    }

    public WaveFormat WaveFormat => _source.WaveFormat;

    internal static void ValidateGain(double gainDb)
    {
        if (!double.IsFinite(gainDb) || gainDb < 0 || gainDb > 12)
            throw new BridgeException("invalid_boost_gain", "播放增益须介于 0 与 12 dB。");
    }

    internal void SetGain(double gainDb)
    {
        ValidateGain(gainDb);
        Volatile.Write(ref _gain, (float)Math.Pow(10d, gainDb / 20d));
    }

    public int Read(float[] buffer, int offset, int count)
    {
        int end = offset + _source.Read(buffer, offset, count);
        int channels = WaveFormat.Channels;
        float gain = Volatile.Read(ref _gain);
        for (int frame = offset; frame < end; frame += channels)
        {
            int next = Math.Min(end, frame + channels);
            float peak = 0f;
            for (int i = frame; i < next; i++)
            {
                float sample = buffer[i] * gain;
                buffer[i] = float.IsFinite(sample) ? sample : 0f;
                peak = Math.Max(peak, Math.Abs(buffer[i]));
            }
            float required = peak > Ceiling ? Ceiling / peak : 1f;
            // Limit every channel by the same multiplier to preserve stereo balance.
            _attenuation = Math.Min(required, 1f - (1f - _attenuation) * _release);
            for (int i = frame; i < next; i++)
                buffer[i] *= _attenuation;
        }
        return end - offset;
    }
}
