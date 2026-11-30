import {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray,
  type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from "electron";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discardCableInstaller, openCableInstaller, prepareCableInstaller } from "./cable";
import { NativeBridge, NativeError } from "./native";
import { defaults, readEffectProfile, readSettings, saveSettings } from "./settings";
import {
  channels, DEFAULT_EFFECT_PROFILE, OUTPUT_EFFECTS_SETUP_BLOCK, type A2dpSnapshot, type BridgeRole, type Command, type DesktopSettings,
  type DesktopSnapshot, type MicrophoneSnapshot, type Pairing,
} from "./shared";

const roles = ["a2dp", "microphone"] as const;
const links = {
  bluetooth: "ms-settings:bluetooth",
  sound: "ms-settings:sound",
  cable: "https://vb-audio.com/Cable/",
  apo: "https://sourceforge.net/projects/equalizerapo/",
} as const;

const snapshot: DesktopSnapshot = {
  version: app.getVersion(),
  windowsRelease: release(),
  bridges: { a2dp: "starting", microphone: "starting" },
  a2dp: { devices: [], activeDeviceId: null, state: "idle" },
  microphone: {
    peers: [], state: "idle", activePeerId: null, muted: false, level: 0,
    outputId: null, outputs: [], bluetoothAvailable: false, lanAvailable: false,
  },
  settings: defaults,
  addresses: [],
};
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let trayKey = "";
let quitting = false;
let canQuit = false;
let publishTimer: NodeJS.Timeout | undefined;
let windowsPlaybackTimer: NodeJS.Timeout | undefined;
let observingWindowsPlayback = false;
let audioRouteChange = Promise.resolve();
let settingsPath: string;
const diagnostics: string[] = [];

function diagnostic(role: BridgeRole | "desktop", code: string): void {
  const safeCode = /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : "native_error";
  const timestamp = new Date().toISOString();
  diagnostics.push(`${timestamp} ${role} ${safeCode}`);
  if (diagnostics.length > 120) diagnostics.shift();
}

function findExecutable(): string | undefined {
  if (app.isPackaged) {
    const installed = join(process.resourcesPath, "native", "BlueEar.Native.exe");
    return existsSync(installed) ? installed : undefined;
  }
  const native = resolve(app.getAppPath(), "..", "native");
  const candidates = [
    process.env.BLUEEAR_NATIVE_EXE && resolve(process.env.BLUEEAR_NATIVE_EXE),
    join(native, "publish", "BlueEar.Native.exe"),
  ];
  for (const configuration of ["Debug", "Release"]) {
    for (const framework of ["net8.0-windows10.0.19041.0", "net10.0-windows10.0.19041.0"]) {
      candidates.push(join(native, "BlueEar.Native", "bin", configuration, framework, "BlueEar.Native.exe"));
    }
  }
  return candidates.find((candidate): candidate is string => !!candidate && existsSync(candidate));
}

function savePreferences(next: DesktopSettings): void {
  saveSettings(settingsPath, next);
  snapshot.settings = next;
  publish();
}

function setNativeSnapshot(role: BridgeRole, value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  if (role === "a2dp" && "devices" in value && Array.isArray(value.devices)) {
    const next = value as A2dpSnapshot;
    const previous = snapshot.a2dp.revision;
    if (next.revision !== undefined && previous !== undefined && next.revision < previous) return;
    snapshot.a2dp = next;
  } else if (role === "microphone" && "peers" in value && Array.isArray(value.peers)) {
    const microphone = value as MicrophoneSnapshot;
    snapshot.microphone = { ...microphone, level: Math.max(0, Math.min(1, microphone.level || 0)) };
    snapshot.addresses = microphone.addresses ?? [];
  } else {
    diagnostic(role, "invalid_snapshot");
    return;
  }
  updateCableStatus();
  publish();
}

function setBridgeState(role: BridgeRole, state: DesktopSnapshot["bridges"][BridgeRole]): void {
  snapshot.bridges[role] = state;
  if (state === "offline" && role === "a2dp") {
    snapshot.a2dp = {
      ...snapshot.a2dp, revision: undefined, activeDeviceId: null, failedDeviceId: null, state: "idle", windowsPlayback: undefined,
      systemOutputId: undefined, systemOutputName: undefined,
      sessionOutputId: undefined, connection: undefined, cable: undefined, boost: undefined, outputEffects: undefined, error: undefined,
    };
  }
  if (state === "offline" && role === "microphone") {
    const microphone = snapshot.microphone;
    snapshot.microphone = {
      ...microphone, peers: microphone.peers.map((peer) => ({ ...peer, connected: false, connectedAt: null, roundTripTimeMs: null, direct: false })),
      state: "idle", activePeerId: null, muted: false, level: 0, error: undefined,
      bluetoothAvailable: false, lanAvailable: false,
      directActive: microphone.directActive === undefined ? undefined : false,
      pairing: undefined, stream: undefined, monitor: undefined,
    };
    snapshot.addresses = [];
  }
  updateCableStatus();
  publish();
}

function makeBridge(role: BridgeRole): NativeBridge {
  return new NativeBridge(role, {
    executable: findExecutable,
    onState: (state) => setBridgeState(role, state),
    onSnapshot: (value) => setNativeSnapshot(role, value),
    onDiagnostic: (code) => diagnostic(role, code),
  });
}

const bridges = { a2dp: makeBridge("a2dp"), microphone: makeBridge("microphone") };

async function nativeCommand(role: BridgeRole, method: string, params?: object): Promise<void> {
  try {
    setNativeSnapshot(role, await bridges[role].request(method, params));
  } catch (error) {
    diagnostic(role, error instanceof NativeError ? error.code : "request_failed");
    throw error;
  }
}

async function refresh(): Promise<void> {
  const requests: Promise<void>[] = [];
  for (const role of roles) {
    if (snapshot.bridges[role] === "offline") {
      bridges[role].start(true);
    } else if (snapshot.bridges[role] === "ready") {
      requests.push(nativeCommand(role, role === "a2dp" ? "list" : "outputs.list"));
    }
  }
  await Promise.all(requests);
  publish();
}

async function observeWindowsPlayback(): Promise<void> {
  if (observingWindowsPlayback || snapshot.bridges.a2dp !== "ready" || snapshot.a2dp.state === "connecting") return;
  observingWindowsPlayback = true;
  try {
    const sources = await bridges.a2dp.request<NonNullable<A2dpSnapshot["windowsPlayback"]>>("playback.observe");
    if (snapshot.bridges.a2dp !== "ready" || !Array.isArray(sources)) return;
    if (JSON.stringify(sources) !== JSON.stringify(snapshot.a2dp.windowsPlayback)) {
      snapshot.a2dp.windowsPlayback = sources;
      publish();
    }
  } catch {
    // Metering is independent of the ability to open the Bluetooth receiver.
  } finally {
    observingWindowsPlayback = false;
  }
}

function renderTray(): void {
  if (!tray) return;
  const { a2dp, microphone } = snapshot;
  const mediaName = a2dp.devices.find((device) => device.id === a2dp.activeDeviceId)?.name;
  const micName = microphone.peers.find((peer) => peer.id === microphone.activePeerId)?.name;
  const key = JSON.stringify([
    a2dp.state, a2dp.devices, a2dp.activeDeviceId, microphone.activePeerId, micName,
    microphone.state, microphone.muted, snapshot.bridges,
  ]);
  if (key === trayKey) return;
  trayKey = key;
  const usableMedia = snapshot.bridges.a2dp === "ready" && a2dp.state !== "connecting";
  const runningMic = microphone.state === "live" || microphone.state === "muted";
  const mediaOptions: MenuItemConstructorOptions[] = a2dp.devices.map((device) => ({
    label: device.name,
    type: "checkbox",
    checked: device.id === a2dp.activeDeviceId,
    enabled: usableMedia && device.id !== a2dp.activeDeviceId,
    click: () => { void trayAction({ type: "a2dp.connect", deviceId: device.id }); },
  }));
  if (!mediaOptions.length) mediaOptions.push({ label: "没有可用的配对设备", enabled: false });
  const items: MenuItemConstructorOptions[] = [
    { label: "打开 BlueEar", click: showWindow },
    { type: "separator" },
    { label: mediaName ? "BlueEar 接收 · " + mediaName : "BlueEar 未接收蓝牙播放", enabled: false },
    { label: "切换播放设备", submenu: mediaOptions },
    {
      label: "停止蓝牙播放", enabled: usableMedia && !!a2dp.activeDeviceId,
      click: () => { void trayAction({ type: "a2dp.disconnect" }); },
    },
    { type: "separator" },
    { label: micName ? "麦克风 · " + micName : "手机麦克风未开启", enabled: false },
    {
      label: microphone.muted ? "取消麦克风静音" : "静音手机麦克风", enabled: runningMic,
      click: () => { void trayAction({ type: "mic.mute", muted: !snapshot.microphone.muted }); },
    },
    {
      label: "关闭手机麦克风", enabled: !!microphone.activePeerId,
      click: () => { void trayAction({ type: "mic.stop" }); },
    },
    { type: "separator" },
    { label: "退出 BlueEar", click: () => { app.quit(); } },
  ];
  tray.setToolTip(["BlueEar", mediaName ? "播放 " + mediaName : "", micName ? "麦克风 " + micName : ""]
    .filter(Boolean).join("\n").slice(0, 120));
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function publish(): void {
  if (publishTimer || quitting) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    if (window && !window.webContents.isDestroyed()) window.webContents.send(channels.snapshot, snapshot);
    renderTray();
  }, 60);
}

async function trayAction(command: Command): Promise<void> {
  try {
    await execute(command);
  } catch (error) {
    await dialog.showMessageBox({
      type: "warning", title: "BlueEar", message: "音频操作失败",
      detail: error instanceof Error ? error.message : "请打开 BlueEar 检查设备状态。",
    });
  }
}

async function exportDiagnostics(): Promise<boolean> {
  if (!window) return false;
  const result = await dialog.showSaveDialog(window, {
    title: "导出 BlueEar 诊断",
    defaultPath: `BlueEar-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (result.canceled || !result.filePath) return false;
  const data = {
    appVersion: snapshot.version,
    windowsBuild: snapshot.windowsRelease,
    bridges: snapshot.bridges,
    playback: {
      state: snapshot.a2dp.state, devices: snapshot.a2dp.devices.length,
      outputEffectsState: snapshot.a2dp.outputEffects?.state,
    },
    microphone: {
      state: snapshot.microphone.state, pairedDevices: snapshot.microphone.peers.length,
      outputCount: snapshot.microphone.outputs.length, outputConfigured: !!snapshot.microphone.outputId,
      bluetoothAvailable: snapshot.microphone.bluetoothAvailable, lanAvailable: snapshot.microphone.lanAvailable,
      directActive: snapshot.microphone.directActive,
      pairingStage: snapshot.microphone.pairing?.stage,
      pairingFailure: snapshot.microphone.pairing?.failure,
    },
    events: diagnostics,
  };
  await writeFile(result.filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
  return true;
}

function requireKnownId(value: unknown, items: { id: string }[]): string {
  if (typeof value !== "string" || !items.some((item) => item.id === value)) throw new Error("设备已经不可用。");
  return value;
}

function changeAudioRoute(change: () => Promise<void>): Promise<void> {
  const pending = audioRouteChange.then(change);
  audioRouteChange = pending.catch(() => {});
  return pending;
}

function sameCable(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left.toLowerCase() === right.toLowerCase()) return true;
  const inputs = snapshot.a2dp.boost?.inputs;
  const leftGroup = inputs?.find((device) => device.id === left)?.group;
  const rightGroup = inputs?.find((device) => device.id === right)?.group;
  return !!leftGroup && !!rightGroup && leftGroup.toLowerCase() === rightGroup.toLowerCase();
}

function requireGain(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 12)
    throw new Error("声音放大范围是 0 至 +12 dB。");
  return value;
}

function assertMicCableAvailable(outputId: string | null): void {
  const { a2dp } = snapshot;
  const { boost } = a2dp;
  if (boost?.active && sameCable(boost.activeSourceId, outputId))
    throw new Error("这条虚拟音频线正在用于播放放大。请先关闭放大，或为手机麦克风选择另一条音频线。");
  if (sameCable(a2dp.systemOutputId, outputId) ||
      (a2dp.state === "connected" && sameCable(a2dp.sessionOutputId, outputId)))
    throw new Error("这条虚拟音频线正在接收 Windows 或蓝牙播放。请切换播放输出，或为麦克风选择另一条线。");
}

function microphoneInUse(): boolean {
  const state = snapshot.microphone.state;
  return state === "requesting" || state === "live" || state === "muted";
}

function updateCableStatus(): void {
  const { a2dp, microphone } = snapshot;
  const cable = a2dp.cable;
  if (!cable) {
    snapshot.cable = undefined;
    return;
  }
  const isManaged = (id: string | null | undefined) => !!id && cable.endpoints.some(endpoint =>
    endpoint.managed && endpoint.id.toLowerCase() === id.toLowerCase());
  const inUse = (microphoneInUse() && isManaged(microphone.outputId)) ||
    (!!a2dp.boost?.active && isManaged(a2dp.boost.activeSourceId)) ||
    (a2dp.state === "connected" && isManaged(a2dp.sessionOutputId));
  const isDefault = cable.endpoints.some(endpoint => endpoint.managed && endpoint.isDefault);
  snapshot.cable = {
    ...cable,
    inUse,
    removalBlock: inUse ? "请先停止正在使用 VB-CABLE 的蓝牙播放、增强或手机麦克风。" :
      isDefault ? "请先在 Windows 声音设置中把默认输出或输入切换到其他设备。" : undefined,
  };
}

async function checkCableInstaller(uninstall: boolean): Promise<void> {
  await nativeCommand("a2dp", "list");
  const cable = snapshot.cable;
  if (!cable) throw new Error("无法读取 Windows 虚拟音频线状态，请重新检测。");
  if (uninstall && !cable.installed) throw new Error("未检测到已注册的基础版 VB-CABLE 驱动。");
  if (!uninstall && cable.installed) throw new Error("已检测到基础版 VB-CABLE 驱动。请重新检测端点状态。");
  if (uninstall && cable.removalBlock) throw new Error(cable.removalBlock);
}

async function execute(command: Command): Promise<Pairing | { message: string } | boolean | void> {
  if (!command || typeof command !== "object") throw new Error("未知操作。");
  switch (command.type) {
    case "refresh":
      return refresh();
    case "effects.set":
      return changeAudioRoute(async () => {
        const { role } = command;
        const profile = readEffectProfile(command.profile);
        if ((role !== "a2dp" && role !== "microphone") || !profile) throw new Error("无效的均衡器设置。");
        const key = role === "a2dp" ? "playback" : "microphone";
        const previous = snapshot.settings.effects ?? { playback: DEFAULT_EFFECT_PROFILE, microphone: DEFAULT_EFFECT_PROFILE };
        const ready = snapshot.bridges[role] === "ready";
        if (ready) await nativeCommand(role, "effects.set", profile);
        try {
          savePreferences({ ...snapshot.settings, effects: { ...previous, [key]: profile } });
        } catch (error) {
          if (ready) await nativeCommand(role, "effects.set", previous[key]).catch(() => {});
          throw error;
        }
      });
    case "a2dp.connect":
      return changeAudioRoute(async () => {
        if (microphoneInUse()) {
          await nativeCommand("a2dp", "list");
          if (sameCable(snapshot.a2dp.systemOutputId, snapshot.microphone.outputId))
            throw new Error("Windows 默认输出正在用于手机麦克风。开始接收前，请在声音设置中选择其他播放设备。");
        }
        return nativeCommand("a2dp", "connect", { deviceId: requireKnownId(command.deviceId, snapshot.a2dp.devices) });
      });
    case "a2dp.disconnect":
      return nativeCommand("a2dp", "disconnect");
    case "a2dp.boost.start":
      return changeAudioRoute(async () => {
        const boost = snapshot.a2dp.boost;
        if (!boost || snapshot.a2dp.state !== "connected") throw new Error("请先开始接收蓝牙播放。");
        const sourceId = requireKnownId(command.sourceId, boost.inputs);
        if (sourceId !== boost.sourceId) throw new Error("请在 Windows 声音设置中选择这条虚拟音频线。");
        const outputId = requireKnownId(command.outputId, boost.outputs);
        if (microphoneInUse() && sameCable(sourceId, snapshot.microphone.outputId))
          throw new Error("这条虚拟音频线正在用于手机麦克风。请先关闭麦克风，或选择另一条音频线。");
        const profile = snapshot.settings.effects?.playback;
        if (profile?.enabled) await nativeCommand("a2dp", "effects.set", profile);
        return nativeCommand("a2dp", "boost.start", { sourceId, outputId, gainDb: requireGain(command.gainDb) });
      });
    case "a2dp.boost.gain":
      return nativeCommand("a2dp", "boost.gain", { gainDb: requireGain(command.gainDb) });
    case "a2dp.boost.stop":
      return changeAudioRoute(() => nativeCommand("a2dp", "boost.stop"));
    case "outputEffects.apply":
      return changeAudioRoute(() => {
        const effects = snapshot.a2dp.outputEffects;
        const output = effects?.outputs.find((endpoint) => endpoint.id === command.outputId);
        if (!output) throw new Error("设备已经不可用。");
        const gainDb = requireGain(command.gainDb);
        const bypass = gainDb === 0 && output.gainDb > 0;
        if (!bypass && (effects?.state !== "ready" || output.state !== "ready"))
          throw new Error("请先在目标设备上配置音效并开启音频增强。");
        return nativeCommand("a2dp", "outputEffects.apply", { outputId: output.id, gainDb });
      });
    case "outputEffects.copySetup":
      clipboard.writeText(OUTPUT_EFFECTS_SETUP_BLOCK);
      return;
    case "outputEffects.openSelector":
      return nativeCommand("a2dp", "outputEffects.openSelector");
    case "cable.install":
    case "cable.uninstall": {
      const uninstall = command.type === "cable.uninstall";
      await checkCableInstaller(uninstall);
      const directory = await prepareCableInstaller();
      try {
        await changeAudioRoute(async () => {
          await checkCableInstaller(uninstall);
          await openCableInstaller(directory);
        });
      } catch (error) {
        await discardCableInstaller(directory);
        throw error;
      }
      const action = uninstall ? "Remove Driver" : "Install Driver";
      return { message: `已打开官方安装器。请选择 ${action}，完成后重启 Windows 再重新检测。` };
    }
    case "mic.request":
      return changeAudioRoute(async () => {
        if (snapshot.bridges.a2dp === "ready") await nativeCommand("a2dp", "list");
        assertMicCableAvailable(snapshot.microphone.outputId);
        const peerId = requireKnownId(command.peerId, snapshot.microphone.peers);
        const profile = snapshot.settings.effects?.microphone;
        if (profile?.enabled) await nativeCommand("microphone", "effects.set", profile);
        return nativeCommand("microphone", "mic.request", { peerId });
      });
    case "mic.mute":
      if (typeof command.muted !== "boolean") throw new Error("无效的静音状态。");
      return nativeCommand("microphone", "mic.mute", { muted: command.muted });
    case "mic.stop":
      return nativeCommand("microphone", "mic.stop");
    case "peer.remove": {
      const peerId = requireKnownId(command.peerId, snapshot.microphone.peers);
      await nativeCommand("microphone", "peer.remove", { peerId });
      const aliases = { ...snapshot.settings.aliases };
      const names = { ...snapshot.settings.names };
      delete aliases[peerId];
      delete names[`peer:${peerId}`];
      savePreferences({ ...snapshot.settings, aliases, names });
      return;
    }
    case "output.set":
      return changeAudioRoute(async () => {
        const id = command.id === null ? null : requireKnownId(command.id, snapshot.microphone.outputs);
        if (id && microphoneInUse()) {
          if (snapshot.bridges.a2dp === "ready") await nativeCommand("a2dp", "list");
          assertMicCableAvailable(id);
        }
        return nativeCommand("microphone", "output.set", { id });
      });
    case "monitor.set":
      return changeAudioRoute(() => {
        const id = command.id === null ? null : requireKnownId(command.id, snapshot.microphone.monitor?.outputs ?? []);
        return nativeCommand("microphone", "monitor.set", { id });
      });
    case "pair.create": {
      if (command.transport !== "lan" && command.transport !== "bluetooth" && command.transport !== "direct")
        throw new Error("无效的连接方式。");
      const listenAddress = command.listenAddress;
      if (listenAddress !== undefined && (command.transport !== "lan" ||
        !snapshot.addresses.some(({ address }) => address === listenAddress))) throw new Error("该网络接口已不可用。");
      return bridges.microphone.request<Pairing>("pair.create", { transport: command.transport, listenAddress });
    }
    case "direct.stop":
      return changeAudioRoute(() => nativeCommand("microphone", "direct.stop"));
    case "alias.set": {
      const peerId = requireKnownId(command.peerId, snapshot.microphone.peers);
      const aliases = { ...snapshot.settings.aliases };
      if (command.deviceId === null) {
        delete aliases[peerId];
      } else {
        const id = requireKnownId(command.deviceId, snapshot.a2dp.devices);
        if (Object.entries(aliases).some(([peer, device]) => peer !== peerId && device === id))
          throw new Error("这个播放设备已关联到另一部手机。");
        aliases[peerId] = id;
      }
      savePreferences({ ...snapshot.settings, aliases });
      return;
    }
    case "device.rename": {
      const ids = [
        ...snapshot.a2dp.devices.map((device) => "a2dp:" + device.id),
        ...snapshot.microphone.peers.map((peer) => "peer:" + peer.id),
      ];
      if (!ids.includes(command.id) || typeof command.name !== "string" || command.name.length > 60)
        throw new Error("设备名称无效。");
      const names = { ...snapshot.settings.names };
      const name = command.name.trim();
      if (name) names[command.id] = name;
      else delete names[command.id];
      savePreferences({ ...snapshot.settings, names });
      return;
    }
    case "preferences.set": {
      if (command.preferredTransport !== undefined && command.preferredTransport !== "bluetooth"
        && command.preferredTransport !== "lan" && command.preferredTransport !== "direct")
        throw new Error("无效的连接方式。");
      if (command.closeToTray !== undefined && typeof command.closeToTray !== "boolean")
        throw new Error("无效的托盘设置。");
      savePreferences({
        ...snapshot.settings,
        preferredTransport: command.preferredTransport ?? snapshot.settings.preferredTransport,
        closeToTray: command.closeToTray ?? snapshot.settings.closeToTray,
      });
      return;
    }
    case "open":
      if (!Object.hasOwn(links, command.target)) throw new Error("未知的设置链接。");
      return shell.openExternal(links[command.target]);
    case "diagnostics.export":
      return exportDiagnostics();
    default:
      throw new Error("未知操作。");
  }
}

function validateSender(event: IpcMainInvokeEvent): void {
  const url = pathToFileURL(join(__dirname, "index.html")).href;
  if (!window || event.sender !== window.webContents || event.senderFrame?.url !== url || event.senderFrame.parent)
    throw new Error("无法从当前页面调用 BlueEar。");
}

function createWindow(): void {
  const backgroundColor = nativeTheme.shouldUseDarkColors ? "#151a24" : "#f5f7fc";
  window = new BrowserWindow({
    width: 1100, height: 760, minWidth: 760, minHeight: 590, show: false, backgroundColor,
    autoHideMenuBar: true,
    icon: join(__dirname, "icon.png"),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"), contextIsolation: true,
      nodeIntegration: false, sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.once("ready-to-show", () => window?.show());
  window.on("close", (event) => {
    if (!quitting && snapshot.settings.closeToTray) {
      event.preventDefault();
      window?.hide();
    }
  });
  window.on("closed", () => { window = undefined; });
  void window.loadFile(join(__dirname, "index.html"));
}

function showWindow(): void {
  if (!window || window.isDestroyed()) {
    createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId("app.blueear.desktop");
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("window-all-closed", () => { if (!snapshot.settings.closeToTray) app.quit(); });
  app.on("before-quit", (event) => {
    if (canQuit) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearTimeout(publishTimer);
    clearInterval(windowsPlaybackTimer);
    void Promise.all(roles.map((role) => bridges[role].stop())).finally(() => {
      canQuit = true;
      app.quit();
    });
  });
  void app.whenReady().then(() => {
    settingsPath = join(app.getPath("userData"), "settings.json");
    snapshot.settings = readSettings(settingsPath);
    ipcMain.handle(channels.getSnapshot, (event) => { validateSender(event); return snapshot; });
    ipcMain.handle(channels.command, (event, command: Command) => {
      validateSender(event);
      return execute(command);
    });
    const image = nativeImage.createFromPath(join(__dirname, "icon.png")).resize({ width: 24, height: 24 });
    tray = new Tray(image);
    tray.on("click", showWindow);
    renderTray();
    createWindow();
    for (const role of roles) bridges[role].start();
    windowsPlaybackTimer = setInterval(() => { void observeWindowsPlayback(); }, 1_000);
  });
}
