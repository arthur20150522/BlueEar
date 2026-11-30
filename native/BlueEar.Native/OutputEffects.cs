using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security;
using System.Text;
using Microsoft.Win32;

namespace BlueEar.Native;

internal sealed record OutputEffectEndpoint(string Id, string Name, string State, double GainDb);
internal sealed record OutputEffectsSnapshot(
    string Provider,
    string State,
    IReadOnlyList<OutputEffectEndpoint> Outputs,
    string? Error);

internal interface IOutputEffectsProvider
{
    OutputEffectsSnapshot Snapshot(IReadOnlyList<PlaybackBoostOutput> outputs);
    void Apply(string outputId, double gainDb);
    void OpenDeviceSelector();
}

internal sealed class EqualizerApoOutputEffects : IOutputEffectsProvider
{
    private const string Provider = "equalizer-apo";
    private const string MainFile = "config.txt";
    private const string ManagedFile = "BlueEar-managed.txt";
    private const string ProfileHeader = "# BlueEar managed output effects v1";
    private const string BeginMarker = "# BEGIN BLUEEAR OUTPUT EFFECTS";
    private const string EndMarker = "# END BLUEEAR OUTPUT EFFECTS";
    private const string Include = "Include: " + ManagedFile;
    private const string FxSlot = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},";
    private const string DisableEffects = "{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5";
    private const string ApoSettingsKey = @"SOFTWARE\EqualizerAPO";
    private const string RenderKeys = @"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render";
    private static readonly Guid PreMix = new("eacd2258-fcac-4ff4-b36d-419e924a6d79");
    private static readonly Guid PostMix = new("ec1cc9ce-faed-4822-828a-82a81a6f018f");
    private static readonly string[] OptInBlock = [BeginMarker, "Device: all", Include, EndMarker];
    private static readonly int[] ModernSlots = [5, 6, 7];
    private static readonly int[] AllModernSlots = [5, 6, 7, 13, 14, 15];
    private static readonly int[] LegacySlots = [1, 2];

    public OutputEffectsSnapshot Snapshot(IReadOnlyList<PlaybackBoostOutput> outputs)
    {
        try
        {
            using var registry = OpenRegistry();
            var installation = FindInstallation(registry);
            if (installation is null)
                return Status(outputs, "unavailable", "未检测到已注册的 64 位 Equalizer APO。");

            var optedIn = HasOptedIn(installation.ConfigDirectory);
            var managed = ReadManaged(installation.ConfigDirectory);
            var stageChanged = false;
            var endpoints = outputs.Select(output =>
            {
                if (!TryGetEndpointGuid(output.Id, out var endpoint))
                    return new OutputEffectEndpoint(output.Id, output.Name, "setup-required", 0);
                var registration = ReadRegistration(registry, installation, endpoint);
                var state = registration is null ? "setup-required"
                    : registration.Disabled ? "enhancements-disabled"
                    : optedIn ? "ready" : "setup-required";
                var profile = managed.Profiles.GetValueOrDefault(endpoint);
                stageChanged |= state == "ready" && profile is not null && profile.Stage != registration?.Stage;
                return new OutputEffectEndpoint(output.Id, output.Name, state, profile?.GainDb ?? 0);
            }).ToArray();
            var ready = endpoints.Any(endpoint => endpoint.State == "ready");
            var message = !optedIn ? "请检查 config.txt 末尾唯一的 BlueEar 顶层授权块，以及 If 块内是否切换了 Device。"
                : stageChanged ? "播放设备的 Equalizer APO 处理阶段已更改，请为该设备重新应用增益。"
                : ready ? null : "请在 Equalizer APO 中为需要放大的播放设备启用音频增强。";
            return new(Provider, ready ? "ready" : "setup-required", endpoints, message);
        }
        catch (Exception exception) when (IsProfileAccessError(exception))
        {
            return Status(outputs, "setup-required", "无法安全读取 Equalizer APO 配置或注册信息。");
        }
    }

    public void Apply(string outputId, double gainDb)
    {
        if (!TryGetEndpointGuid(outputId, out var endpoint) || !double.IsFinite(gainDb) || gainDb is < 0 or > 12)
            throw new BridgeException("invalid_output_effect", "请选择有效的 Windows 播放设备和 0 至 12 dB 增益。");

        try
        {
            using var registry = OpenRegistry();
            var installation = FindInstallation(registry);
            if (installation is null)
                throw new BridgeException("output_effects_unavailable", "请先安装并注册 64 位 Equalizer APO。");

            var managed = ReadManaged(installation.ConfigDirectory);
            if (gainDb == 0)
            {
                if (!managed.Profiles.Remove(endpoint))
                    return;
            }
            else
            {
                var registration = ReadRegistration(registry, installation, endpoint);
                if (registration is null)
                    throw new BridgeException("output_effects_setup_required", "请先使用 Equalizer APO 为此播放设备启用处理。");
                if (registration.Disabled)
                    throw new BridgeException("output_effects_disabled", "此播放设备已关闭 Windows 音频增强。");
                if (!HasOptedIn(installation.ConfigDirectory))
                    throw new BridgeException("output_effects_setup_required", "请将 BlueEar 授权块放在 config.txt 末尾的顶层，并检查 If 块内是否切换了 Device。");
                var profile = new Profile(registration.Stage, gainDb);
                if (managed.Profiles.GetValueOrDefault(endpoint) == profile)
                    return;
                managed.Profiles[endpoint] = profile;
            }

            WriteManaged(installation.ConfigDirectory, managed);
        }
        catch (Exception exception) when (IsProfileAccessError(exception))
        {
            throw new BridgeException("output_effects_config_error", "无法安全更新 BlueEar 增益配置。请检查 Equalizer APO 配置文件和写入权限。");
        }
    }

    public void OpenDeviceSelector()
    {
        using var registry = OpenRegistry();
        var installation = FindInstallation(registry)
            ?? throw new BridgeException("output_effects_unavailable", "请先安装 64 位 Equalizer APO。");
        var selector = new[] { "DeviceSelector.exe", "Configurator.exe" }
            .Select(name => Path.Combine(installation.InstallDirectory, name)).FirstOrDefault(File.Exists)
            ?? throw new BridgeException("selector_missing", "安装目录中缺少设备选择器，请检查 Equalizer APO 安装。");
        try
        {
            using var process = Process.Start(new ProcessStartInfo(selector) { UseShellExecute = true, Verb = "runas" });
        }
        catch (Win32Exception exception) when (exception.NativeErrorCode == 1223)
        {
            throw new BridgeException("selector_cancelled", "已取消打开设备选择器。");
        }
    }

    private static OutputEffectsSnapshot Status(IReadOnlyList<PlaybackBoostOutput> outputs, string state, string message) =>
        new(Provider, state, outputs.Select(output => new OutputEffectEndpoint(output.Id, output.Name, "setup-required", 0)).ToArray(), message);

    private static RegistryKey OpenRegistry() => RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);

    private static Installation? FindInstallation(RegistryKey registry)
    {
        using var settings = registry.OpenSubKey(ApoSettingsKey);
        if (settings?.GetValue("InstallPath") is not string installPath
            || settings.GetValue("ConfigPath") is not string configPath
            || !Path.IsPathFullyQualified(installPath) || !Path.IsPathFullyQualified(configPath))
            return null;
        var dll = Path.GetFullPath(Path.Combine(installPath, "EqualizerAPO.dll"));
        if (!File.Exists(dll) || !Directory.Exists(configPath))
            return null;

        var preRegistered = HasApoClass(registry, PreMix, dll);
        var postRegistered = HasApoClass(registry, PostMix, dll);
        return preRegistered || postRegistered ? new(Path.GetFullPath(installPath), Path.GetFullPath(configPath), preRegistered, postRegistered) : null;
    }

    private static bool HasApoClass(RegistryKey registry, Guid id, string dll)
    {
        using var server = registry.OpenSubKey($@"SOFTWARE\Classes\CLSID\{id:B}\InprocServer32");
        return server?.GetValue(null) is string serverPath && Path.IsPathFullyQualified(serverPath)
            && StringComparer.OrdinalIgnoreCase.Equals(Path.GetFullPath(serverPath), dll);
    }

    private static Registration? ReadRegistration(RegistryKey registry, Installation installation, Guid endpoint)
    {
        using var effects = registry.OpenSubKey($@"{RenderKeys}\{endpoint:B}\FxProperties");
        if (effects is null)
            return null;

        // Windows uses modern effect slots instead of legacy LFX/GFX when both are present.
        var activeSlots = AllModernSlots.Any(slot => effects.GetValue(FxSlot + slot) is not null) ? ModernSlots : LegacySlots;
        var installed = new HashSet<Guid>();
        foreach (var slot in activeSlots)
        {
            if (effects.GetValue(FxSlot + slot) is string value && Guid.TryParse(value, out var clsid))
                installed.Add(clsid);
        }
        var stage = installation.PostRegistered && installed.Contains(PostMix) ? "post-mix"
            : installation.PreRegistered && installed.Contains(PreMix) ? "pre-mix" : null;
        return stage is null ? null : new(stage, effects.GetValue(DisableEffects) is int disabled && disabled != 0);
    }

    private static bool TryGetEndpointGuid(string id, out Guid endpoint)
    {
        endpoint = Guid.Empty;
        return id.Length >= 38 && Guid.TryParseExact(id.AsSpan(id.Length - 38), "B", out endpoint) && endpoint != Guid.Empty;
    }

    internal static bool HasOptedIn(string directory)
    {
        var path = Path.Combine(directory, MainFile);
        if (!File.Exists(path))
            return false;
        var bytes = ReadFile(path, 4 * 1024 * 1024).AsSpan();
        if (bytes.Length >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf)
            bytes = bytes[3..];
        var lines = Encoding.Latin1.GetString(bytes)
            .Split('\n').Select(line => line.Trim()).Where(line => line.Length > 0).ToArray();
        if (lines.Length < OptInBlock.Length || !lines.AsSpan(^OptInBlock.Length).SequenceEqual(OptInBlock))
            return false;

        var includePath = Path.Combine(directory, ManagedFile);
        var conditionDepth = 0;
        foreach (var line in lines.AsSpan(0, lines.Length - OptInBlock.Length))
        {
            if (line is BeginMarker or EndMarker)
                return false;
            var separator = line.IndexOf(':');
            if (separator < 0 || line.StartsWith('#'))
                continue;
            var command = line.AsSpan(0, separator).Trim();
            var parameter = line.AsSpan(separator + 1).Trim();
            if (command.SequenceEqual("If"))
                conditionDepth++;
            else if (command.SequenceEqual("EndIf"))
            {
                if (--conditionDepth < 0)
                    return false;
            }
            else if (conditionDepth > 0 && command.SequenceEqual("Device"))
            {
                // The device filter can hide EndIf from the conditional parser.
                return false;
            }
            else if (command.SequenceEqual("Include") && !parameter.IsEmpty
                && parameter.EndsWith(ManagedFile, StringComparison.OrdinalIgnoreCase)
                && StringComparer.OrdinalIgnoreCase.Equals(Path.GetFullPath(parameter.ToString(), directory), includePath))
                return false;
        }
        return conditionDepth == 0;
    }

    private static Managed ReadManaged(string directory)
    {
        var path = Path.Combine(directory, ManagedFile);
        if (!File.Exists(path))
            return new(null, []);

        var bytes = ReadFile(path, 256 * 1024);
        var lines = Encoding.ASCII.GetString(bytes).Split('\n').Select(line => line.Trim())
            .Where(line => line.Length > 0).ToArray();
        if (lines.Length == 0 || lines[0] != ProfileHeader || (lines.Length - 1) % 4 != 0)
            throw new InvalidDataException("Existing managed file is not a BlueEar profile.");

        var profiles = new Dictionary<Guid, Profile>();
        for (var i = 1; i < lines.Length; i += 4)
        {
            const string device = "Device: ";
            const string preamp = "Preamp: ";
            const string db = " dB";
            var stage = lines[i + 1] switch { "Stage: pre-mix" => "pre-mix", "Stage: post-mix" => "post-mix", _ => null };
            var gain = lines[i + 3];
            if (!lines[i].StartsWith(device, StringComparison.Ordinal)
                || !Guid.TryParseExact(lines[i].AsSpan(device.Length), "B", out var endpoint) || endpoint == Guid.Empty
                || stage is null || lines[i + 2] != "Channel: all"
                || !gain.StartsWith(preamp, StringComparison.Ordinal) || !gain.EndsWith(db, StringComparison.Ordinal)
                || !double.TryParse(gain.AsSpan(preamp.Length, gain.Length - preamp.Length - db.Length),
                    NumberStyles.Float, CultureInfo.InvariantCulture, out var gainDb) || !double.IsFinite(gainDb)
                || gainDb is <= 0 or > 12 || !profiles.TryAdd(endpoint, new(stage, gainDb)))
                throw new InvalidDataException("Existing managed file contains unrecognized or duplicate settings.");
        }
        return new(bytes, profiles);
    }

    private static void WriteManaged(string directory, Managed managed)
    {
        var path = Path.Combine(directory, ManagedFile);
        var temporary = Path.Combine(directory, $".BlueEar-managed-{Guid.NewGuid():N}.tmp");
        try
        {
            var contents = new StringBuilder(ProfileHeader).AppendLine();
            foreach (var (endpoint, profile) in managed.Profiles.OrderBy(item => item.Key))
            {
                contents.AppendLine().AppendLine($"Device: {endpoint:B}").AppendLine($"Stage: {profile.Stage}")
                    .AppendLine("Channel: all").AppendLine($"Preamp: +{profile.GainDb.ToString("G", CultureInfo.InvariantCulture)} dB");
            }
            using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                file.Write(Encoding.ASCII.GetBytes(contents.ToString()));
                file.Flush(flushToDisk: true);
            }

            if (managed.Original is null)
                File.Move(temporary, path);
            else
            {
                if (!ReadFile(path, 256 * 1024).AsSpan().SequenceEqual(managed.Original))
                    throw new IOException("BlueEar profile changed while it was being updated.");
                File.Replace(temporary, path, null);
            }
        }
        finally
        {
            try { File.Delete(temporary); }
            catch (Exception exception) when (IsProfileAccessError(exception)) { }
        }
    }

    private static byte[] ReadFile(string path, int maximumLength)
    {
        if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
            throw new InvalidDataException("Configuration file is a link.");
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var length = file.Length;
        if (length > maximumLength)
            throw new InvalidDataException("Configuration file exceeds the supported length.");
        var bytes = new byte[(int)length];
        file.ReadExactly(bytes);
        if (file.ReadByte() != -1)
            throw new IOException("Configuration file changed while it was being read.");
        return bytes;
    }

    private static bool IsProfileAccessError(Exception exception) =>
        exception is IOException or InvalidDataException or UnauthorizedAccessException
            or SecurityException or ArgumentException or NotSupportedException;

    private sealed record Installation(string InstallDirectory, string ConfigDirectory, bool PreRegistered, bool PostRegistered);
    private sealed record Registration(string Stage, bool Disabled);
    private sealed record Profile(string Stage, double GainDb);
    private sealed record Managed(byte[]? Original, Dictionary<Guid, Profile> Profiles);
}
