using System.Diagnostics;
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;

namespace BlueEar.Native;

internal sealed record WindowsPlaybackSource(string SessionName, string? SourceName, string OutputId, string OutputName);

internal sealed class WindowsPlaybackTelemetry
{
    private static readonly TimeSpan QuietHold = TimeSpan.FromSeconds(2);
    private const float SignalThreshold = 0.0001f;
    private const string SinkSuffix = " A2DP SNK";
    private Dictionary<WindowsPlaybackSource, long> _lastSignal = [];

    internal WindowsPlaybackSource[] Sample()
    {
        var active = new Dictionary<WindowsPlaybackSource, long>();
        var now = Stopwatch.GetTimestamp();
        try
        {
            using var enumerator = new MMDeviceEnumerator();
            foreach (var output in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
            {
                using (output)
                {
                    ReadOutput(output, now, active);
                }
            }
        }
        catch (Exception exception) when (IsAudioQueryError(exception))
        {
            // A removed endpoint or unresponsive audio service must not stall the player's controls.
        }
        _lastSignal = active;
        return active.Keys.OrderBy(source => source.SourceName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(source => source.OutputName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(source => source.OutputId, StringComparer.Ordinal)
            .ThenBy(source => source.SessionName, StringComparer.Ordinal)
            .ToArray();
    }

    private void ReadOutput(MMDevice output, long now, Dictionary<WindowsPlaybackSource, long> active)
    {
        try
        {
            var sessions = output.AudioSessionManager.Sessions;
            for (var index = 0; index < sessions.Count; index++)
            {
                try
                {
                    using var session = sessions[index];
                    if (session.State != AudioSessionState.AudioSessionStateActive)
                        continue;
                    var name = session.DisplayName?.Trim();
                    if (string.IsNullOrEmpty(name) || !IsSinkSession(name))
                        continue;
                    var source = new WindowsPlaybackSource(name, ExtractSourceName(name), output.ID, output.FriendlyName);
                    if (session.AudioMeterInformation.MasterPeakValue > SignalThreshold)
                        active[source] = now;
                    else if (!active.ContainsKey(source) && _lastSignal.TryGetValue(source, out long last)
                        && Stopwatch.GetElapsedTime(last, now) <= QuietHold)
                        active[source] = last;
                }
                catch (Exception exception) when (IsAudioQueryError(exception))
                {
                    // A single session can disappear while the endpoint is still usable.
                }
            }
        }
        catch (Exception exception) when (IsAudioQueryError(exception))
        {
        }
    }

    private static bool IsSinkSession(string name) =>
        name.TrimEnd(')').EndsWith(SinkSuffix, StringComparison.OrdinalIgnoreCase);

    private static string? ExtractSourceName(string sessionName)
    {
        // The Windows display string is often localized as "Microphone (device name A2DP SNK)".
        // Retain the original label separately and never infer a BlueEar device ID from it.
        int end = sessionName.TrimEnd(')').Length - SinkSuffix.Length;
        int open = sessionName.EndsWith(')') ? sessionName.IndexOf('(') : -1;
        var candidate = sessionName[(open + 1)..end].Trim();
        return candidate.Length == 0 ? null : candidate;
    }

    private static bool IsAudioQueryError(Exception exception) =>
        exception is COMException or InvalidOperationException or ArgumentException;
}
