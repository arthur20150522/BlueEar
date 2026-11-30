using System.Text.Json;
using NAudio.Dsp;

namespace BlueEar.Native;

internal sealed record AudioEffectProfile(bool Enabled, double GainDb, double[] Bands, double Reverb = 0, double Spatial = 0)
{
    internal static readonly int[] Frequencies = [100, 300, 1_000, 3_000, 10_000];
    internal static readonly AudioEffectProfile Bypass = new(false, 0, new double[Frequencies.Length]);

    internal static AudioEffectProfile Read(JsonElement args)
    {
        if (!args.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || !args.TryGetProperty("gainDb", out var gain) || !args.TryGetProperty("bands", out var bands)
            || bands.ValueKind != JsonValueKind.Array || bands.GetArrayLength() != Frequencies.Length)
            throw InvalidProfile();
        return new(
            enabled.GetBoolean(),
            ReadGain(gain),
            bands.EnumerateArray().Select(ReadGain).ToArray(),
            ReadAmount(args, "reverb"),
            ReadAmount(args, "spatial"));
    }

    private static double ReadGain(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var gain)
            || !double.IsFinite(gain) || gain is < -12 or > 12)
            throw InvalidProfile();
        return gain;
    }

    private static double ReadAmount(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value))
            return 0;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var amount)
            || !double.IsFinite(amount) || amount is < 0 or > 100)
            throw InvalidProfile();
        return amount;
    }

    private static BridgeException InvalidProfile() =>
        new("invalid_effect_profile", "增益须在 -12 到 +12 dB 之间，混响和空间感须在 0% 到 100% 之间。");
}

internal sealed class AudioEffectProcessor(int sampleRate, int channels)
{
    private const float Ceiling = 0.98f;
    private readonly float _release = MathF.Exp(-1f / (.08f * sampleRate));
    private AudioEffectProfile _profile = AudioEffectProfile.Bypass;
    private PreparedEffect? _effect;
    private float _attenuation = 1f;

    private sealed record PreparedEffect(
        float Preamp,
        BiQuadFilter[][] Filters,
        RoomReverb[]? Reverb,
        float ReverbWet,
        HeadphoneSpatializer? Spatial,
        float SpatialAmount);

    internal bool Enabled => Volatile.Read(ref _effect) is not null;

    internal void SetProfile(AudioEffectProfile profile)
    {
        var previous = Volatile.Read(ref _effect);
        var filters = profile.Bands.SequenceEqual(_profile.Bands) ? previous?.Filters : null;
        _profile = profile;
        var bands = AudioEffectProfile.Frequencies
            .Select((frequency, index) => (Frequency: frequency, Gain: profile.Bands[index]))
            .Where(band => band.Gain != 0 && band.Frequency < sampleRate * .5f)
            .ToArray();
        PreparedEffect? effect = null;
        var stereoSpatial = channels == 2 && profile.Spatial != 0;
        if (profile.Enabled && (profile.GainDb != 0 || bands.Length > 0 || profile.Reverb != 0 || stereoSpatial))
        {
            filters ??= Enumerable.Range(0, channels).Select(_ => bands.Select(band =>
                BiQuadFilter.PeakingEQ(sampleRate, band.Frequency, 1f, (float)band.Gain)).ToArray()).ToArray();
            var reverb = profile.Reverb == 0 ? null : previous?.Reverb ?? Enumerable.Range(0, channels)
                .Select(channel => new RoomReverb(sampleRate, channel % 2)).ToArray();
            var spatial = stereoSpatial ? previous?.Spatial ?? new HeadphoneSpatializer(sampleRate) : null;
            effect = new((float)Math.Pow(10d, profile.GainDb / 20d), filters, reverb,
                (float)profile.Reverb * .004f, spatial, (float)profile.Spatial / 100f);
        }
        // The audio thread owns filter state, including the delay lines reused across live parameter changes.
        Volatile.Write(ref _effect, effect);
    }

    // The microphone calls this under its audio lock when discarding the old stream.
    internal void Reset()
    {
        _attenuation = 1f;
        Volatile.Write(ref _effect, null);
        SetProfile(_profile);
    }

    internal void Process(Span<float> samples, float gain = 1f)
    {
        var effect = Volatile.Read(ref _effect);
        gain *= effect?.Preamp ?? 1f;
        for (var frame = 0; frame < samples.Length; frame += channels)
        {
            var next = Math.Min(samples.Length, frame + channels);
            for (var i = frame; i < next; i++)
            {
                var sample = float.IsFinite(samples[i]) ? samples[i] : 0f;
                if (effect is not null)
                {
                    foreach (var filter in effect.Filters[i - frame])
                        sample = filter.Transform(sample);
                }
                sample *= gain;
                if (!float.IsFinite(sample))
                    sample = 0f;
                samples[i] = effect?.Reverb is { } reverb ? reverb[i - frame].Process(sample, effect.ReverbWet) : sample;
            }
            if (effect?.Spatial is { } spatial && next - frame == 2)
                spatial.Process(ref samples[frame], ref samples[frame + 1], effect.SpatialAmount);

            var peak = 0f;
            for (var i = frame; i < next; i++)
            {
                if (!float.IsFinite(samples[i]))
                    samples[i] = 0f;
                peak = Math.Max(peak, Math.Abs(samples[i]));
            }
            var required = peak > Ceiling ? Ceiling / peak : 1f;
            // Apply one limiter multiplier per frame to preserve stereo balance.
            _attenuation = Math.Min(required, 1f - (1f - _attenuation) * _release);
            for (var i = frame; i < next; i++)
                samples[i] *= _attenuation;
        }
    }

    private sealed class RoomReverb
    {
        private readonly DampedComb[] _combs;
        private readonly DelayLine _firstDiffuser;
        private readonly DelayLine _secondDiffuser;
        internal RoomReverb(int sampleRate, int stereoChannel)
        {
            // Damped combs set the room decay. Short all-pass stages diffuse their reflections.
            double spread = stereoChannel * 1.1;
            _combs = [new(sampleRate, 29.7 + spread), new(sampleRate, 34.3 + spread),
                new(sampleRate, 39.1 + spread), new(sampleRate, 43.7 + spread)];
            _firstDiffuser = new(sampleRate, 5.1 + spread);
            _secondDiffuser = new(sampleRate, 1.7 + spread);
        }

        internal float Process(float input, float wet)
        {
            var reflections = 0f;
            foreach (var comb in _combs)
                reflections += comb.Process(input);
            var diffuse = Diffuse(_secondDiffuser, Diffuse(_firstDiffuser, reflections / _combs.Length));
            return input * (1f - wet) + diffuse * wet;
        }

        private static float Diffuse(DelayLine line, float input)
        {
            const float feedback = 0.5f;
            var delayed = line.Peek();
            var next = input + delayed * feedback;
            line.Push(next);
            return delayed - next * feedback;
        }
    }

    private sealed class DampedComb(int sampleRate, double delayMs)
    {
        private readonly DelayLine _delay = new(sampleRate, delayMs);
        private readonly float _damping = MathF.Exp(-2f * MathF.PI * 4300f / sampleRate);
        private readonly float _feedback = (float)Math.Pow(0.001, delayMs / 560);
        private float _damped;

        internal float Process(float input)
        {
            var delayed = _delay.Peek();
            _damped = delayed * (1f - _damping) + _damped * _damping;
            _delay.Push(input + _damped * _feedback);
            return delayed;
        }
    }

    private sealed class HeadphoneSpatializer(int sampleRate)
    {
        private readonly DelayLine _reflection = new(sampleRate, 8.7);
        private readonly float _smoothing = MathF.Exp(-2f * MathF.PI * 3300f / sampleRate);
        private float _filteredSide;

        internal void Process(ref float left, ref float right, float amount)
        {
            // Widen the stereo difference and add a filtered early reflection, keeping the center fixed.
            var side = (left - right) * 0.5f;
            _filteredSide = side * (1f - _smoothing) + _filteredSide * _smoothing;
            var reflectedSide = _reflection.Peek();
            _reflection.Push(_filteredSide);
            var width = amount * (0.34f * side + 0.19f * reflectedSide);
            left += width;
            right -= width;
        }
    }

    private sealed class DelayLine(int sampleRate, double delayMs)
    {
        private readonly float[] _samples = new float[Math.Max(1, (int)Math.Round(sampleRate * delayMs / 1000))];
        private int _position;

        internal float Peek() => _samples[_position];

        internal void Push(float value)
        {
            _samples[_position++] = value;
            if (_position == _samples.Length)
                _position = 0;
        }
    }
}
