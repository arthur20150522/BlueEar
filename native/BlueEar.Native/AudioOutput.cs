using System.Diagnostics;
using System.Runtime.InteropServices;
using Concentus;
using Microsoft.Win32;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace BlueEar.Native;

internal sealed record AudioEndpoint(string Id, string Name);
internal sealed record CableEndpoint(string Id, string Name, string Direction, string State, bool IsDefault, bool Managed);
internal sealed record CableStatus(bool Installed, IReadOnlyList<CableEndpoint> Endpoints);

internal sealed class AudioOutput : IDisposable
{
    private const int SampleRate = 48_000;
    private const int SamplesPerFrame = SampleRate / 50;
    private static readonly WaveFormat InputFormat = new(SampleRate, 16, 1);
    private readonly object _gate = new();
    private readonly IOpusDecoder _decoder;
    private readonly AudioEffectProcessor _effects = new(SampleRate, 1);
    private readonly short[] _samples = new short[SamplesPerFrame];
    private readonly float[] _effectSamples = new float[SamplesPerFrame];
    private readonly byte[] _sampleBytes = new byte[SamplesPerFrame * sizeof(short)];
    private readonly RenderTarget _cable = new(IsCompatibleCable, "虚拟音频线");
    private readonly RenderTarget _monitor = new(PlaybackAmplifier.IsSpeakerOrHeadphones, "本机试听设备");
    private double _level;
    private long _lastFrame;
    private bool _disposed;

    internal AudioOutput()
    {
        OpusCodecFactory.AttemptToUseNativeLibrary = false;
        _decoder = OpusCodecFactory.CreateDecoder(SampleRate, 1);
    }

    internal double Level
    {
        get
        {
            lock (_gate)
            {
                return _lastFrame != 0 && Stopwatch.GetElapsedTime(_lastFrame) < TimeSpan.FromMilliseconds(250)
                    ? _level
                    : 0;
            }
        }
    }

    internal string? MonitorOutputId { get { lock (_gate) return _monitor.Id; } }
    internal string? MonitorError { get { lock (_gate) return _monitor.Error; } }
    internal string? CableError { get { lock (_gate) return _cable.Error; } }
    internal bool MonitorActive { get { lock (_gate) return _monitor.Active; } }
    internal bool HasOutput { get { lock (_gate) return _cable.Ready || _monitor.Ready; } }

    internal (IReadOnlyList<AudioEndpoint> Cables, IReadOnlyList<AudioEndpoint> Monitors) ListOutputs()
    {
        using var enumerator = new MMDeviceEnumerator();
        var cables = new List<AudioEndpoint>();
        var monitors = new List<AudioEndpoint>();
        foreach (var device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
        {
            using (device)
            {
                if (IsCompatibleCable(device))
                    cables.Add(new(device.ID, device.FriendlyName));
                else if (PlaybackAmplifier.IsSpeakerOrHeadphones(device))
                    monitors.Add(new(device.ID, device.FriendlyName));
            }
        }
        return (cables.OrderBy(endpoint => endpoint.Name, StringComparer.CurrentCultureIgnoreCase).ToArray(),
            monitors.OrderBy(endpoint => endpoint.Name, StringComparer.CurrentCultureIgnoreCase).ToArray());
    }

    internal static CableStatus GetCableStatus()
    {
        const string basicCableName = "VB-Audio Virtual Cable";
        using var service = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\VBAudioVACMME");
        using var enumerator = new MMDeviceEnumerator();
        var endpoints = new List<CableEndpoint>();
        foreach (var flow in new[] { DataFlow.Render, DataFlow.Capture })
        {
            HashSet<string> defaults = new(StringComparer.OrdinalIgnoreCase);
            foreach (var role in Enum.GetValues<Role>())
            {
                if (!enumerator.HasDefaultAudioEndpoint(flow, role)) continue;
                try
                {
                    using var endpoint = enumerator.GetDefaultAudioEndpoint(flow, role);
                    defaults.Add(endpoint.ID);
                }
                catch (COMException) { }
            }

            foreach (var device in enumerator.EnumerateAudioEndPoints(flow, DeviceState.All))
            {
                using (device)
                {
                    try
                    {
                        if (!IsCompatibleCable(device)) continue;
                        var state = device.State switch
                        {
                            DeviceState.Active => "active",
                            DeviceState.Disabled => "disabled",
                            DeviceState.Unplugged => "unplugged",
                            _ => "not-present",
                        };
                        endpoints.Add(new(device.ID, device.FriendlyName,
                            flow == DataFlow.Render ? "playback" : "recording", state,
                            defaults.Contains(device.ID),
                            string.Equals(device.DeviceFriendlyName, basicCableName, StringComparison.OrdinalIgnoreCase)));
                    }
                    catch (COMException) { }
                }
            }
        }
        return new(service is not null || endpoints.Any(endpoint => endpoint.Managed && endpoint.State == "active"), endpoints);
    }

    internal void Select(string? endpointId, string? error = null)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var previous = _cable.Id;
            _cable.Select(endpointId, error);
            if (_monitor.Id is null && _cable.Id != previous)
                ResetDecoder();
        }
    }

    internal void SelectMonitor(string? endpointId, string? error = null)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _monitor.Select(endpointId, error);
        }
    }

    internal void RetryOutputs()
    {
        lock (_gate)
        {
            _cable.Retry();
            _monitor.Retry();
        }
    }

    internal void Play(ReadOnlySpan<byte> opusPacket)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            int count;
            try
            {
                count = _decoder.Decode(opusPacket, _samples, SamplesPerFrame, false);
            }
            catch (Exception exception) when (exception is ArgumentException or OpusException)
            {
                throw new InvalidDataException("收到无法解码的 Opus 音频帧", exception);
            }
            if (count != SamplesPerFrame)
                throw new InvalidDataException("Opus 音频帧必须包含 20 毫秒音频");

            if (_effects.Enabled)
            {
                var effectSamples = _effectSamples.AsSpan(0, count);
                for (var i = 0; i < count; i++)
                    effectSamples[i] = _samples[i] / 32768f;
                _effects.Process(effectSamples);
                for (var i = 0; i < count; i++)
                    _samples[i] = (short)MathF.Round(effectSamples[i] * 32768f);
            }

            var peak = 0;
            for (var i = 0; i < count; i++)
                peak = Math.Max(peak, Math.Abs((int)_samples[i]));
            _level = peak / 32768d;
            _lastFrame = Stopwatch.GetTimestamp();

            if (_cable.Id is null && _monitor.Id is null)
                return;
            MemoryMarshal.AsBytes(_samples.AsSpan(0, count)).CopyTo(_sampleBytes);
            _cable.Write(_sampleBytes, count * sizeof(short));
            _monitor.Write(_sampleBytes, count * sizeof(short));
            if (!_cable.Ready && !_monitor.Ready)
                throw new BridgeException("output_unavailable", _cable.Error ?? _monitor.Error ?? "手机麦克风没有可用的输出。");
        }
    }

    internal void Flush()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            try { StopRendering(); }
            finally { ResetDecoder(); }
        }
    }

    internal void SetEffects(AudioEffectProfile profile)
    {
        lock (_gate)
            _effects.SetProfile(profile);
    }

    private static bool IsCompatibleCable(MMDevice device)
    {
        // Match the driver family as well as its endpoint, so a renamed physical speaker cannot become a route.
        string name = device.DeviceFriendlyName;
        return name.Contains("VB-Audio", StringComparison.OrdinalIgnoreCase) &&
               name.Contains("Cable", StringComparison.OrdinalIgnoreCase);
    }

    private sealed class RenderTarget(Func<MMDevice, bool> accepts, string label)
    {
        private WasapiOut? _render;
        private MMDevice? _device;
        private BufferedWaveProvider? _buffer;

        internal string? Id { get; private set; }
        internal string? Error { get; private set; }
        internal bool Ready => Id is not null && Error is null;
        internal bool Active => _render?.PlaybackState == PlaybackState.Playing;

        internal void Retry()
        {
            if (Id is not null)
                Error = null;
        }

        internal void Select(string? id, string? error = null)
        {
            if (id is not null)
            {
                using var device = Find(id);
            }
            if (Id != id || Error != error)
                Stop();
            Id = id;
            Error = error;
        }

        internal void Write(byte[] samples, int count)
        {
            if (Id is not { } id || Error is not null)
                return;
            try
            {
                if (_render is null)
                    Start(id);
                else if (_render.PlaybackState == PlaybackState.Stopped || _device?.State != DeviceState.Active)
                    throw new InvalidOperationException("音频输出已停止。");

                // Prefer recent speech if Windows fell behind.
                var buffer = _buffer!;
                if (buffer.BufferedDuration > TimeSpan.FromMilliseconds(100))
                    buffer.ClearBuffer();
                buffer.AddSamples(samples, 0, count);
            }
            catch (Exception exception)
            {
                Error = $"{label}不可用，请重新选择。";
                Console.Error.WriteLine($"[microphone] rendering '{label}': {exception.GetType().Name}");
                Stop();
            }
        }

        private MMDevice Find(string id)
        {
            using var enumerator = new MMDeviceEnumerator();
            MMDevice? device = null;
            try
            {
                device = enumerator.GetDevice(id);
                if (device.DataFlow == DataFlow.Render && device.State == DeviceState.Active && accepts(device))
                    return device;
            }
            catch (COMException)
            {
                // The endpoint may disappear while switching outputs.
            }
            device?.Dispose();
            throw new BridgeException("output_unavailable", $"请选择可用的{label}。");
        }

        private void Start(string id)
        {
            var device = Find(id);
            WasapiOut? render = null;
            try
            {
                var buffer = new BufferedWaveProvider(InputFormat)
                {
                    BufferDuration = TimeSpan.FromMilliseconds(120),
                    DiscardOnBufferOverflow = true,
                    ReadFully = true,
                };
                render = new WasapiOut(device, AudioClientShareMode.Shared, true, 40);
                render.Init(buffer);
                render.Play();
                _device = device;
                _buffer = buffer;
                _render = render;
            }
            catch
            {
                try { render?.Dispose(); }
                finally { device.Dispose(); }
                throw;
            }
        }

        internal void Stop()
        {
            var render = _render;
            var device = _device;
            _render = null;
            _device = null;
            _buffer = null;
            try
            {
                try { render?.Dispose(); }
                finally { device?.Dispose(); }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[microphone] closing '{label}': {ex.GetType().Name}");
            }
        }
    }

    private void StopRendering()
    {
        _cable.Stop();
        _monitor.Stop();
    }

    private void ResetDecoder()
    {
        _decoder.ResetState();
        _effects.Reset();
        _level = 0;
        _lastFrame = 0;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            _disposed = true;
            try
            {
                StopRendering();
            }
            finally
            {
                _decoder.Dispose();
            }
        }
    }
}
