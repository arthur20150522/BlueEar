using System.Diagnostics;
using System.Runtime.InteropServices;
using Concentus;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace BlueEar.Native;

internal sealed record AudioEndpoint(string Id, string Name);

internal sealed class AudioOutput : IDisposable
{
    private const int SampleRate = 48_000;
    private const int SamplesPerFrame = SampleRate / 50;
    private static readonly WaveFormat InputFormat = new(SampleRate, 16, 1);
    private readonly object _gate = new();
    private readonly IOpusDecoder _decoder;
    private readonly short[] _samples = new short[SamplesPerFrame];
    private readonly byte[] _sampleBytes = new byte[SamplesPerFrame * sizeof(short)];
    private string? _endpointId;
    private WasapiOut? _render;
    private MMDevice? _device;
    private BufferedWaveProvider? _buffer;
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

    internal IReadOnlyList<AudioEndpoint> List()
    {
        using var enumerator = new MMDeviceEnumerator();
        var endpoints = new List<AudioEndpoint>();
        foreach (var device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
        {
            using (device)
            {
                if (IsCompatibleCable(device))
                    endpoints.Add(new AudioEndpoint(device.ID, device.FriendlyName));
            }
        }
        return endpoints.OrderBy(endpoint => endpoint.Name, StringComparer.CurrentCultureIgnoreCase).ToArray();
    }

    internal void Select(string? endpointId)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (endpointId is not null)
            {
                using var device = FindCable(endpointId);
            }
            if (_endpointId == endpointId)
                return;

            StopRendering();
            _endpointId = endpointId;
            ResetDecoder();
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

            var peak = 0;
            for (var i = 0; i < count; i++)
                peak = Math.Max(peak, Math.Abs((int)_samples[i]));
            _level = peak / 32768d;
            _lastFrame = Stopwatch.GetTimestamp();

            if (_endpointId is null)
                return;
            if (_render is null)
                StartRendering(_endpointId);
            else if (_render.PlaybackState == PlaybackState.Stopped || _device?.State != DeviceState.Active)
            {
                StopRendering();
                throw new BridgeException("output_unavailable", "虚拟音频线已断开或停止，请重新选择输出");
            }

            // Prefer the most recent speech over packets that accumulated while Windows was busy.
            if (_buffer!.BufferedDuration > TimeSpan.FromMilliseconds(100))
                _buffer.ClearBuffer();
            MemoryMarshal.AsBytes(_samples.AsSpan(0, count)).CopyTo(_sampleBytes);
            _buffer.AddSamples(_sampleBytes, 0, count * sizeof(short));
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

    private static bool IsCompatibleCable(MMDevice device)
    {
        // Match the driver family as well as its endpoint, so a renamed physical speaker cannot become a route.
        string name = device.DeviceFriendlyName;
        return name.Contains("VB-Audio", StringComparison.OrdinalIgnoreCase) &&
               name.Contains("Cable", StringComparison.OrdinalIgnoreCase);
    }

    private static MMDevice FindCable(string id)
    {
        using var enumerator = new MMDeviceEnumerator();
        MMDevice? device = null;
        try
        {
            device = enumerator.GetDevice(id);
            if (device.DataFlow == DataFlow.Render && device.State == DeviceState.Active && IsCompatibleCable(device))
                return device;
        }
        catch (COMException)
        {
            // A previously selected endpoint may disappear between enumeration and selection.
        }
        device?.Dispose();
        throw new BridgeException("output_unavailable", "请选择 Windows 中已启用的 VB-Audio 虚拟音频线播放端");
    }

    private void StartRendering(string id)
    {
        var device = FindCable(id);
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
        catch (Exception exception)
        {
            render?.Dispose();
            device.Dispose();
            throw new BridgeException("output_unavailable", $"无法打开虚拟音频线。{exception.Message}");
        }
    }

    private void StopRendering()
    {
        var render = _render;
        var device = _device;
        _render = null;
        _device = null;
        _buffer = null;
        try
        {
            render?.Dispose();
        }
        finally
        {
            device?.Dispose();
        }
    }

    private void ResetDecoder()
    {
        _decoder.ResetState();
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
