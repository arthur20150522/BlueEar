import {
  useEffect, useId, useMemo, useRef, useState,
  type FormEvent, type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
  AudioLines, Bluetooth, Cable, ChevronRight, CircleAlert, FileDown, Headphones, Link2, Mic,
  MicOff, MonitorSpeaker, Pencil, Plus, RadioTower, RefreshCw, Settings2, SlidersHorizontal, Smartphone, Volume2, Wifi, X,
} from "lucide-react";
import QRCode from "qrcode";
import { DEFAULT_EFFECT_PROFILE, EFFECT_FREQUENCIES, OUTPUT_EFFECTS_SETUP_BLOCK } from "./shared";
import type {
  BridgeRole, Command, CommandResult, DesktopSnapshot, Device, EffectProfile, OutputEffectsSnapshot, Pairing, PairingTransport, Peer, Transport,
} from "./shared";
import "./styles.css";

type Run = <T extends Command>(command: T) => Promise<CommandResult<T>>;
type WorkspaceView = "devices" | "outputEffects" | "diagnostics";
interface DeviceRow {
  key: string;
  name: string;
  originalName: string;
  media?: Device;
  peer?: Peer;
}
type WindowsPlaybackSource = NonNullable<DesktopSnapshot["a2dp"]["windowsPlayback"]>[number];

const transportName = (transport: Transport) => transport === "bluetooth" ? "纯蓝牙" : "局域网";
const peerTransportName = (peer: Peer) => peer.direct ? "Wi‑Fi 直连" : transportName(peer.transport);
const bridgeName = { ready: "运行中", starting: "正在启动", offline: "不可用" } as const;

function listDevices(snapshot: DesktopSnapshot): DeviceRow[] {
  const { a2dp, microphone, settings } = snapshot;
  const assigned = new Set<string>();
  const rows = microphone.peers.map<DeviceRow>((peer) => {
    const media = a2dp.devices.find(({ id }) => id === settings.aliases[peer.id] && !assigned.has(id));
    if (media) assigned.add(media.id);
    const key = "peer:" + peer.id;
    return {
      key, peer, media, originalName: peer.name,
      name: settings.names[key] ?? (media ? settings.names["a2dp:" + media.id] : undefined) ?? peer.name,
    };
  });
  for (const media of a2dp.devices) {
    if (assigned.has(media.id)) continue;
    const key = "a2dp:" + media.id;
    rows.push({ key, media, originalName: media.name, name: settings.names[key] ?? media.name });
  }
  return rows;
}

function playbackByDevice({ devices, windowsPlayback }: DesktopSnapshot["a2dp"]): Map<string, WindowsPlaybackSource[]> {
  const sources = new Map<string, WindowsPlaybackSource[]>();
  if (!windowsPlayback?.length) return sources;
  const nameKey = (name: string) => name.trim().normalize().toLowerCase();
  const deviceIds = new Map<string, string | null>();
  for (const device of devices) {
    const name = nameKey(device.name);
    if (name) deviceIds.set(name, deviceIds.has(name) ? null : device.id);
  }
  for (const source of windowsPlayback) {
    const id = source.sourceName ? deviceIds.get(nameKey(source.sourceName)) : undefined;
    if (!id) continue;
    const existing = sources.get(id);
    if (existing) existing.push(source);
    else sources.set(id, [source]);
  }
  return sources;
}

function humanError(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
    : "操作失败，请重试。";
}

function Modal({ title, close, children, issue }: {
  title: string; close(): void; children: ReactNode; issue?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="modal-heading">
        <h2>{title}</h2>
        <button className="button icon-button" aria-label="关闭对话框" onClick={close}><X size={18} /></button>
      </div>
      {issue && <p className="modal-error" role="alert">{issue}</p>}
      {children}
    </dialog>
  );
}

function PairDialog({ snapshot, run, close, initialMode, media, onPaired }: {
  snapshot: DesktopSnapshot; run: Run; close(): void; initialMode: "media" | "microphone";
  media?: Device; onPaired(peerId: string): void;
}) {
  const [mode, setMode] = useState(initialMode);
  const [transport, setTransport] = useState<PairingTransport>(snapshot.settings.preferredTransport);
  const [address, setAddress] = useState("");
  const [pairing, setPairing] = useState<Pairing>();
  const [qrImage, setQrImage] = useState("");
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const beforePairing = useRef<Map<string, Transport>>(new Map());
  const startedDirect = useRef(false);
  const seconds = pairing ? Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - now) / 1000)) : 0;
  const currentProgress = snapshot.microphone.pairing;
  const progress = pairing?.pairingId && currentProgress?.id === pairing.pairingId ? currentProgress : undefined;
  const pairedPeerId = progress?.stage === "connected" ? progress.peerId : pairing && !pairing.pairingId
    ? snapshot.microphone.peers.find((peer) => peer.connected && peer.transport === pairing.transport
      && beforePairing.current.get(peer.id) !== peer.transport)?.id : undefined;
  const showQr = pairing && !pairedPeerId && seconds > 0 && progress?.failure !== "host-stopped";
  const authenticating = showQr && progress?.stage === "authenticating";
  const mediaToLink = media && !Object.values(snapshot.settings.aliases).includes(media.id) ? media : undefined;
  const directActive = snapshot.microphone.directActive;
  const switchingToLan = transport === "lan" && directActive;
  const switchingToDirect = transport === "direct" && !directActive
    && snapshot.microphone.peers.some((peer) => peer.connected && peer.transport === "lan");
  const available = transport === "direct" ? snapshot.bridges.microphone === "ready"
    : transport === "bluetooth" ? snapshot.microphone.bluetoothAvailable : snapshot.microphone.lanAvailable;
  useEffect(() => {
    if (!pairing) return;
    let current = true;
    void QRCode.toDataURL(pairing.qr, {
      width: 224, margin: 2, errorCorrectionLevel: "M",
    }).then((url) => { if (current) setQrImage(url); })
      .catch(() => { if (current) setIssue("无法生成二维码，请重试。"); });
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { current = false; window.clearInterval(timer); };
  }, [pairing]);
  useEffect(() => {
    if (mode === "microphone" && transport === "direct" && available && !busy
      && !switchingToDirect && !startedDirect.current) {
      startedDirect.current = true;
      void generate();
    }
  }, [mode, transport, available, busy, switchingToDirect]);
  function changeTransport(next: PairingTransport) {
    setPairing(undefined);
    setQrImage("");
    setIssue("");
    setTransport(next);
    startedDirect.current = false;
    void run({ type: "preferences.set", preferredTransport: next }).catch(() => {});
  }
  async function generate() {
    if (busy) return;
    setBusy(true);
    setIssue("");
    if (transport === "direct") startedDirect.current = true;
    setPairing(undefined);
    setQrImage("");
    beforePairing.current = new Map(snapshot.microphone.peers.filter((peer) => peer.connected).map((peer) => [peer.id, peer.transport]));
    try {
      if (switchingToLan) await run({ type: "direct.stop" });
      const result = await run({
        type: "pair.create", transport, listenAddress: transport === "lan" && address ? address : undefined,
      });
      setPairing(result);
      setNow(Date.now());
    } catch (reason) {
      setIssue(humanError(reason));
    } finally {
      setBusy(false);
    }
  }
  function complete(peerId: string, deviceId?: string) {
    if (!deviceId) { onPaired(peerId); return; }
    setBusy(true);
    void run({ type: "alias.set", peerId, deviceId }).then(() => onPaired(peerId)).catch((reason) => {
      setIssue(humanError(reason));
      setBusy(false);
    });
  }
  return (
    <Modal title="添加设备" close={close} issue={issue}>
      <div className="segmented" aria-label="添加设备功能">
        <button aria-pressed={mode === "media"} disabled={busy} onClick={() => setMode("media")}><Bluetooth size={16} />蓝牙播放</button>
        <button aria-pressed={mode === "microphone"} disabled={busy} onClick={() => setMode("microphone")}><Mic size={16} />手机麦克风</button>
      </div>
      {mode === "media" ? (
        <div className="modal-body">
          <p>先在 Windows 蓝牙设置中配对音频设备。支持发送媒体音频的设备会自动出现在左侧。</p>
          <div className="actions">
            <button className="button primary" onClick={() => void run({ type: "open", target: "bluetooth" }).catch(() => {})}>打开蓝牙设置</button>
            <button className="button" onClick={() => void run({ type: "refresh" }).catch(() => {})}>刷新设备</button>
          </div>
        </div>
      ) : (
        <div className="modal-body">
          <label className="field">连接方式
            <select value={transport} disabled={busy} onChange={(event) => changeTransport(event.target.value as PairingTransport)}>
              <option value="bluetooth">纯蓝牙</option>
              <option value="lan">局域网</option>
              <option value="direct">Wi‑Fi 直连（实验）</option>
            </select>
          </label>
          {transport === "lan" && snapshot.addresses.length > 1 && (
            <label className="field">网络接口
              <select disabled={busy} value={address} onChange={(event) => {
                setAddress(event.target.value); setPairing(undefined); setQrImage(""); setIssue("");
              }}>
                <option value="">自动选择</option>
                {snapshot.addresses.map(({ name, address }) => <option key={address} value={address}>{name} · {address}</option>)}
              </select>
            </label>
          )}
          <p>{transport === "direct"
            ? "电脑会自动启动直连。用新版 BlueEar 安卓伴侣扫码，手机弹出连接请求时确认即可，无需在 WLAN 设置里手动切换。"
            : transport === "bluetooth"
              ? "先在系统中配对手机与电脑。打开 BlueEar 安卓伴侣并扫描二维码，然后选择这台电脑。"
              : "让手机和电脑连接同一个局域网。打开 BlueEar 安卓伴侣并扫描二维码。"}</p>
          {showQr && (
            <div className="qr-area">
              {qrImage && <img width={224} height={224} src={qrImage} alt="请用 BlueEar 安卓伴侣扫描的配对二维码" />}
              <span className="quiet">二维码剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
            </div>
          )}
          {pairing && !pairedPeerId && <p className="callout" role="status">
            {progress?.failure === "host-stopped" ? "Wi‑Fi 直连已停止。请重新启动直连并扫码。"
              : seconds === 0 || progress?.failure === "expired" ? "二维码已过期。电脑尚未完成绑定，请重新生成。"
                : progress?.failure === "handshake" ? "手机已到达电脑，但配对验证失败。请查看手机端提示后重试。"
                  : authenticating ? "已收到手机连接，正在验证配对…"
                    : "等待手机连接。若手机已提示失败，请按手机端的错误提示检查。"}
          </p>}
          {pairedPeerId && <p className="callout success" role="status">手机已绑定。返回设备页后可以开启麦克风。</p>}
          {!pairing && (switchingToLan || switchingToDirect) && <p className="quiet">切换连接方式会断开正在使用原网络的手机麦克风。</p>}
          <div className="actions">
            {pairedPeerId
              ? <>
                  {mediaToLink && <button className="button primary" disabled={busy} onClick={() => complete(pairedPeerId, mediaToLink.id)}>
                    完成并关联 {mediaToLink.name}
                  </button>}
                  <button className={mediaToLink ? "button" : "button primary"} disabled={busy} onClick={() => complete(pairedPeerId)}>完成</button>
                </>
              : <button className="button primary" disabled={busy || !available || authenticating} onClick={() => void generate()}>
                {busy ? transport === "direct" ? "正在启动 Wi‑Fi 直连…" : "正在生成…"
                  : switchingToLan ? "停止直连并生成局域网码" : switchingToDirect ? "切换到直连并生成二维码"
                    : pairing ? "重新生成二维码" : transport === "direct" ? "启动直连并生成二维码" : "生成配对二维码"}
              </button>}
            {transport === "bluetooth" && <button className="button" onClick={() => void run({ type: "open", target: "bluetooth" }).catch(() => {})}>系统配对</button>}
          </div>
          {!available && <p className="quiet">当前连接方式不可用，可在诊断面板检查服务。</p>}
        </div>
      )}
    </Modal>
  );
}

function DeviceNav({ rows, selected, view, snapshot, playing, select, onAdd, navigate }: {
  rows: DeviceRow[]; selected?: string; view: WorkspaceView; snapshot: DesktopSnapshot;
  playing: ReadonlyMap<string, WindowsPlaybackSource[]>;
  select(key: string): void; onAdd(): void; navigate(view: WorkspaceView): void;
}) {
  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="sidebar-heading">
          <h2>设备</h2>
          <button className="button icon-button sidebar-add" type="button" onClick={onAdd} aria-label="添加设备" title="添加设备"><Plus size={18} /></button>
        </div>
        {rows.length === 0 && <p className="sidebar-empty">已配对设备会显示在这里。</p>}
        <nav className="device-list" aria-label="设备列表">
          {rows.map((row) => {
            const mediaSelected = !!row.media && row.media.id === snapshot.a2dp.activeDeviceId;
            const mediaActive = mediaSelected && snapshot.a2dp.state === "connected";
            const mediaPlaying = !!row.media && playing.has(row.media.id);
            const microphoneActive = !!row.peer && row.peer.id === snapshot.microphone.activePeerId;
            const mediaStatus = mediaPlaying ? "正在播放" : mediaActive ? "BlueEar 接收已连接"
              : mediaSelected && snapshot.a2dp.state === "connecting" ? "正在打开蓝牙接收"
                : row.media && row.media.id === snapshot.a2dp.failedDeviceId ? "BlueEar 接收失败"
                  : row.media ? "蓝牙已配对" : "";
            const micStatus = microphoneActive
              ? snapshot.microphone.state === "requesting" ? "等待开麦" : snapshot.microphone.muted ? "麦克风静音" : "麦克风开启"
              : row.peer ? row.peer.connected ? "麦克风在线 · " + peerTransportName(row.peer) : "麦克风未连接" : "";
            return (
              <button key={row.key} className="device-row" type="button"
                aria-current={view === "devices" && row.key === selected ? "true" : undefined}
                onClick={() => select(row.key)}>
                <span className="device-icon">{row.peer ? <Smartphone size={18} /> : <Headphones size={18} />}</span>
                <span className="device-info"><strong>{row.name}</strong>
                  {mediaStatus && <small>{mediaStatus}</small>}
                  {micStatus && <small>{micStatus}</small>}
                </span>
                <span className={mediaPlaying || mediaActive || microphoneActive ? "device-dot active" : "device-dot"} aria-hidden="true" />
              </button>
            );
          })}
        </nav>
      </div>
      <nav className="workspace-nav" aria-label="工作台">
        <button className="nav-link" aria-current={view === "outputEffects" ? "page" : undefined} onClick={() => navigate("outputEffects")}>
          <SlidersHorizontal size={17} /> 输出设备音效 <ChevronRight size={15} className="nav-chevron" />
        </button>
        <button className="nav-link" aria-current={view === "diagnostics" ? "page" : undefined} onClick={() => navigate("diagnostics")}>
          <Settings2 size={17} /> 设置与诊断 <ChevronRight size={15} className="nav-chevron" />
        </button>
      </nav>
    </aside>
  );
}

function virtualLineMatches(boost: DesktopSnapshot["a2dp"]["boost"], left?: string | null, right?: string | null) {
  if (!left || !right) return false;
  if (left.toLowerCase() === right.toLowerCase()) return true;
  const group = boost?.inputs.find(({ id }) => id === left)?.group.toLowerCase();
  return !!group && !!boost?.inputs.some(({ id, group: candidate }) => id === right && candidate.toLowerCase() === group);
}

const connectionNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2, useGrouping: false });
const connectionDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

function formatBitrate(bitsPerSecond: number) {
  return bitsPerSecond >= 1_000_000
    ? `${connectionNumber.format(bitsPerSecond / 1_000_000)} Mb/s`
    : `${connectionNumber.format(bitsPerSecond / 1_000)} kb/s`;
}

function connectionTime(value?: string | null) {
  return value && Number.isFinite(Date.parse(value))
    ? <time dateTime={value}>{connectionDate.format(new Date(value))}</time>
    : "暂不可用";
}

function ConnectionMetrics({ metrics }: { metrics: [string, ReactNode][] }) {
  return <dl className="connection-metrics">
    {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

function WindowsPlayback({ a2dp }: { a2dp: DesktopSnapshot["a2dp"] }) {
  const playing = a2dp.windowsPlayback;
  if (!playing) return null;
  return (
    <section className="track windows-playback" aria-labelledby="windows-playback-heading">
      <h2 id="windows-playback-heading"><Volume2 size={17} aria-hidden="true" /> Windows 蓝牙播放</h2>
      {playing.length ? (
        <ul>
          {playing.map((session) => <li key={JSON.stringify([session.outputId, session.sessionName])}>
            <strong>{session.sourceName || session.sessionName}</strong>
            <span>正在播放到 {session.outputName}</span>
          </li>)}
        </ul>
      ) : <p className="quiet">暂未检测到蓝牙播放信号</p>}
      {a2dp.state === "failed" && !a2dp.failedDeviceId && a2dp.error && <p className="windows-playback-error">{a2dp.error}</p>}
    </section>
  );
}

function playbackOutputName(sources: readonly WindowsPlaybackSource[] = []): string {
  return [...new Set(sources.map(({ outputName }) => outputName))].join("、");
}

function ConnectionDetails({ row, snapshot, systemPlayback }: {
  row: DeviceRow; snapshot: DesktopSnapshot; systemPlayback?: WindowsPlaybackSource[];
}) {
  const { a2dp, microphone } = snapshot;
  const mediaConnected = !!row.media && row.media.id === a2dp.activeDeviceId && a2dp.state === "connected";
  const mediaPlaying = !!systemPlayback?.length;
  const phone = row.peer?.connected ? row.peer : undefined;
  if (!mediaConnected && !mediaPlaying && !phone) return null;

  const audio = mediaConnected ? a2dp.connection : undefined;
  const mix = audio?.output?.mixFormat;
  const micState = phone?.id === microphone.activePeerId ? microphone.state : "idle";
  const stream = micState === "live" || micState === "muted" ? microphone.stream : undefined;
  const measuring = micState === "live";
  const micStatus = micState === "live" ? "正在采集" : micState === "muted" ? "已静音"
    : micState === "requesting" ? "等待开麦确认" : "已连接，未开麦";
  const micBitrate = measuring && stream?.payloadBitrateBps != null ? formatBitrate(stream.payloadBitrateBps)
    : measuring ? "等待统计" : micStatus;
  const micBandwidth = measuring && stream?.framedBitrateBps != null ? formatBitrate(stream.framedBitrateBps)
    : measuring ? "等待统计" : micStatus;
  const micProtocol = phone?.transport === "bluetooth" ? "经典蓝牙 · RFCOMM"
    : phone?.direct ? "Wi‑Fi 直连 · WSS" : "局域网 · WSS";
  const micOutput = microphone.outputs.find(({ id }) => id === microphone.outputId);
  const systemUnavailable = "系统未提供";

  return (
    <section className="track connection-details" aria-labelledby="connection-heading">
      <h2 id="connection-heading"><Link2 size={17} aria-hidden="true" />连接详情</h2>
      {(mediaConnected || mediaPlaying) && <div className="connection-reading">
        <h3>蓝牙播放</h3>
        <ConnectionMetrics metrics={[
          ["传输协议", `经典蓝牙 · ${audio?.protocol ?? "A2DP"}`],
          ["蓝牙编码", systemUnavailable],
          ["无线码率", systemUnavailable],
          ["链路带宽", systemUnavailable],
        ]} />
      </div>}
      {phone && <div className="connection-reading">
        <h3>手机麦克风</h3>
        <ConnectionMetrics metrics={[
          ["传输协议", micProtocol],
          ["音频编码", stream?.codec ?? (measuring || micState === "muted" ? "暂不可用" : "开麦后可查看")],
          ["接收码率（Opus）", micBitrate],
          ["带宽占用（含帧头）", micBandwidth],
        ]} />
      </div>}
      <details className="connection-extra">
        <summary>更多连接参数</summary>
        {(mediaConnected || mediaPlaying) && <div className="connection-reading">
          <h3>蓝牙播放</h3>
          <ConnectionMetrics metrics={[
            ["连接时间", connectionTime(audio?.connectedAt)],
            ...(audio?.deviceAddress ? [["蓝牙设备地址", audio.deviceAddress] as [string, ReactNode]] : []),
            [mediaPlaying ? "Windows A2DP 输出" : "接收时的 Windows 输出",
              playbackOutputName(systemPlayback) || audio?.output?.name || "暂不可用"],
            ["Windows 共享模式混音", mix ? [
              `${connectionNumber.format(mix.sampleRate / 1_000)} kHz`,
              `${mix.channels} 声道`,
              `${mix.bitsPerSample} 位${mix.encoding === "float" ? "浮点" : mix.encoding === "pcm" ? " PCM" : ""}`,
            ].join(" · ") : "暂不可用"],
            ["Windows 混音数据率", mix ? formatBitrate(mix.bytesPerSecond * 8) : "暂不可用"],
          ]} />
          <p className="quiet">混音参数来自 Windows 输出端点。Windows 的 A2DP 接收接口未公开蓝牙协商编码、无线码率及链路带宽。</p>
        </div>}
        {phone && <div className="connection-reading">
          <h3>手机麦克风</h3>
          <ConnectionMetrics metrics={[
            ["连接时间", connectionTime(phone.connectedAt)],
            ["采集状态", micStatus],
            ["连接往返时延", phone.roundTripTimeMs != null ? `${connectionNumber.format(phone.roundTripTimeMs)} ms` : "等待心跳"],
            ["虚拟音频播放端", micOutput?.name ?? "未选择"],
            ["音频格式", stream ? `${stream.codec} · ${connectionNumber.format(stream.sampleRate / 1_000)} kHz · ${stream.channels} 声道` : "开麦后可查看"],
            ["每帧时长", stream ? `${stream.packetDurationMs} ms` : "开麦后可查看"],
            ["物理链路带宽", systemUnavailable],
            ["接收包速率", measuring && stream?.packetsPerSecond != null ? `${connectionNumber.format(stream.packetsPerSecond)} 包/秒` : "暂无统计"],
            ["统计窗口", measuring && stream?.windowSeconds != null ? `${connectionNumber.format(stream.windowSeconds)} 秒` : "暂无统计"],
          ]} />
          <p className="quiet">Opus 码率按电脑收到的编码数据测量。带宽占用额外计入每包 37 字节的 BlueEar 帧头，不含底层网络开销。往返时延来自 BlueEar 心跳。</p>
        </div>}
      </details>
    </section>
  );
}

function Playback({ row, snapshot, systemPlayback, run, busy, applyingEffect, applyingEq, onConfigureOutput, onSwitch, onAdd, onManageCable }: {
  row: DeviceRow; snapshot: DesktopSnapshot; run: Run; busy: boolean; onSwitch(media: Device): void; onAdd(): void;
  systemPlayback?: WindowsPlaybackSource[];
  applyingEffect: boolean; applyingEq: boolean; onConfigureOutput(outputId?: string): void; onManageCable(): void;
}) {
  const { a2dp, bridges, microphone } = snapshot;
  const advanced = useRef<HTMLDetailsElement>(null);
  const boostActive = a2dp.boost?.active === true;
  useEffect(() => {
    if (boostActive && advanced.current) advanced.current.open = true;
  }, [boostActive]);
  const active = !!row.media && a2dp.activeDeviceId === row.media.id;
  const mediaPlaying = !!systemPlayback?.length;
  const failed = !mediaPlaying && !!row.media && row.media.id === a2dp.failedDeviceId;
  const outputChanged = !!a2dp.sessionOutputId && !!a2dp.systemOutputId && a2dp.sessionOutputId !== a2dp.systemOutputId;
  const connecting = a2dp.state === "connecting";
  const permitted = bridges.a2dp === "ready" && !connecting && !busy;
  const status = mediaPlaying ? "正在播放" : bridges.a2dp !== "ready" ? "播放服务" + bridgeName[bridges.a2dp] : active
    ? connecting ? "BlueEar 正在连接" : a2dp.state === "connected" ? "BlueEar 接收已连接" : "连接待确认"
    : failed ? "BlueEar 接收失败" : row.media ? "BlueEar 未开始接收" : "未关联播放设备";
  function click() {
    if (!row.media) return;
    if (active) void run({ type: "a2dp.disconnect" }).catch(() => {});
    else if (a2dp.activeDeviceId) onSwitch(row.media);
    else void run({ type: "a2dp.connect", deviceId: row.media.id }).catch(() => {});
  }
  return (
    <section className="track media-track" aria-labelledby="playback-heading">
      <div className="track-main">
        <div className="track-icon"><Volume2 size={22} /></div>
        <div className="track-info">
          <h2 id="playback-heading">蓝牙播放</h2>
          <span className={mediaPlaying || (active && a2dp.state === "connected") ? "track-status is-live" : "track-status"}><span />{status}</span>
        </div>
        {row.media
          ? <button className={active ? "button" : "button primary"} disabled={!permitted} onClick={click}>
            {connecting ? "正在连接…" : active ? "停止接收" : a2dp.activeDeviceId ? "切换 BlueEar 接收"
              : mediaPlaying ? "通过 BlueEar 接收" : "开始接收"}
          </button>
          : <button className="button" onClick={onAdd}><Link2 size={16} />关联设备</button>}
      </div>
      <div className="track-controls">
        <div className="setting-detail"><span>传输</span><strong><Bluetooth size={14} /> A2DP</strong></div>
        <div className="setting-detail">
          <span>{mediaPlaying ? "Windows A2DP 输出" : "Windows 默认输出"}</span>
          <strong><MonitorSpeaker size={14} />{playbackOutputName(systemPlayback) || a2dp.systemOutputName || "未识别"}</strong>
        </div>
        <button className="button subtle" onClick={() => void run({ type: "open", target: "sound" }).catch(() => {})}>声音设置 <ChevronRight size={15} /></button>
      </div>
      {active && a2dp.state === "connected" && outputChanged && <p className="track-note" role="status">
        Windows 默认输出已更换。停止并重新接收后，这路播放会使用新输出及其增益。
      </p>}
      {mediaPlaying && !active && <p className="track-note">Windows 正在接收这台设备的蓝牙音频。</p>}
      {failed && a2dp.error && <p className="track-error">{a2dp.error}</p>}
      {(row.media || boostActive) && <TrackEqualizer role="a2dp" profile={snapshot.settings.effects?.playback}
        processing={boostActive} applying={applyingEq} run={run}
        onConfigureRoute={a2dp.boost && !boostActive ? () => {
          if (!advanced.current) return;
          advanced.current.open = true;
          advanced.current.querySelector("summary")?.focus();
        } : undefined} />}
      <CurrentOutputGain a2dp={a2dp} run={run} applying={applyingEffect} onConfigure={onConfigureOutput} />
      {a2dp.boost && (row.media || boostActive) && <details className="playback-advanced" ref={advanced}>
        <summary>高级设置 · 虚拟音频中转{boostActive && <span className="advanced-active">已开启</span>}</summary>
        <PlaybackBoost boost={a2dp.boost} connected={active && a2dp.state === "connected"}
          busy={busy || bridges.a2dp !== "ready"} run={run} onManageCable={onManageCable} outputChanged={outputChanged}
          micOutputId={microphone.activePeerId ? microphone.outputId : null} />
      </details>}
    </section>
  );
}

function CurrentOutputGain({ a2dp, applying, run, onConfigure }: {
  a2dp: DesktopSnapshot["a2dp"]; applying: boolean; run: Run; onConfigure(outputId?: string): void;
}) {
  const { outputEffects, systemOutputId, boost } = a2dp;
  const virtualOutput = !!systemOutputId && boost?.inputs.some(({ id }) => id === systemOutputId);
  const routedThroughVirtual = boost?.active || virtualOutput;
  const output = !routedThroughVirtual && systemOutputId
    ? outputEffects?.outputs.find(({ id }) => id === systemOutputId) : undefined;
  const ready = outputEffects?.state === "ready" && output?.state === "ready";

  return (
    <section className="boost-panel" aria-labelledby="current-output-gain-heading">
      <div className="boost-heading"><h3 id="current-output-gain-heading">当前输出设备增益</h3></div>
      {output && <OutputGainControls output={output} ready={ready} applying={applying} run={run}>
        <div className="setting-detail"><span>Windows 默认输出</span><strong>{output.name}</strong></div>
      </OutputGainControls>}
      {routedThroughVirtual
        ? <p>{boost?.active ? "播放中转正在运行，可在高级设置调整或停止。"
          : "Windows 默认输出是虚拟设备。切换到耳机或扬声器后可在这里配置该设备的增益。"}</p>
        : !ready && <div className="actions">
          {!output && <p>{systemOutputId ? "当前默认输出未报告可配置的音效。"
            : "未识别 Windows 默认输出设备，可在音效页手动选择。"}</p>}
          <button className="button" onClick={() => onConfigure(systemOutputId ?? undefined)}>
            {systemOutputId ? "配置当前输出" : "打开输出设备音效"} <ChevronRight size={15} />
          </button>
        </div>}
      {!routedThroughVirtual && <p>{ready
        ? "增益应用到当前耳机或扬声器上的全部声音。"
        : "保留当前的 Windows 输出，在音效页配置 Equalizer APO 后即可调节这个设备的增益。"}</p>}
      {!routedThroughVirtual && outputEffects?.error && <p className="boost-error" role="alert">{outputEffects.error}</p>}
    </section>
  );
}

function PlaybackBoost({ boost, connected, busy, run, micOutputId, onManageCable, outputChanged }: {
  boost: NonNullable<DesktopSnapshot["a2dp"]["boost"]>; connected: boolean; busy: boolean; run: Run;
  micOutputId: string | null; onManageCable(): void; outputChanged: boolean;
}) {
  const [draftGain, setDraftGain] = useState(boost.gainDb);
  const [draftOutputId, setDraftOutputId] = useState(boost.outputId ?? "");
  useEffect(() => { setDraftGain(boost.gainDb); }, [boost.gainDb, boost.active]);
  useEffect(() => {
    if (boost.outputId) setDraftOutputId(boost.outputId);
  }, [boost.outputId]);

  const sourceId = boost.active ? boost.activeSourceId : boost.sourceId;
  const source = boost.inputs.find(({ id }) => id === sourceId);
  const outputId = boost.active ? boost.outputId : draftOutputId;
  const output = boost.outputs.find(({ id }) => id === outputId);
  const cableInUse = virtualLineMatches(boost, source?.id, micOutputId);
  const canStart = connected && !!source && !!output && !cableInUse && !outputChanged;
  const gainLabel = `${draftGain > 0 ? "+" : ""}${draftGain} dB`;
  const appliedGain = `${boost.gainDb > 0 ? "+" : ""}${boost.gainDb} dB`;

  return (
    <section className="boost-panel" aria-labelledby="playback-boost-heading">
      <div className="boost-heading">
        <h3 id="playback-boost-heading">播放中转</h3>
        <span className={boost.active ? "track-status is-live" : "track-status"}>
          <span />{boost.active ? `已开启 · ${appliedGain}` : "已关闭"}
        </span>
      </div>
      <div className="boost-controls">
        <div className="setting-detail">
          <span>Windows 虚拟输出</span><strong>{source?.name ?? "未选中兼容的虚拟端点"}</strong>
        </div>
        <label className="field">
          播放到
          <select value={output?.id ?? ""} disabled={busy || boost.active || !boost.outputs.length}
            onChange={(event) => setDraftOutputId(event.target.value)}>
            <option value="" disabled>{boost.outputs.length ? "选择扬声器或耳机" : "未检测到物理输出"}</option>
            {boost.outputs.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div className="field boost-gain">
          <label htmlFor="playback-boost-gain">中转增益</label>
          <output htmlFor="playback-boost-gain">{gainLabel}</output>
          <input id="playback-boost-gain" type="range" min={0} max={12} step={1} value={draftGain}
            disabled={busy} aria-valuetext={gainLabel} onChange={(event) => setDraftGain(event.target.valueAsNumber)} />
        </div>
      </div>
      <div className="actions">
        {boost.active ? <>
          <button className="button primary" disabled={busy || draftGain === boost.gainDb} onClick={() =>
            void run({ type: "a2dp.boost.gain", gainDb: draftGain }).catch(() => {})}>应用增益</button>
          <button className="button" disabled={busy} onClick={() =>
            void run({ type: "a2dp.boost.stop" }).catch(() => {})}>停止中转</button>
        </> : <button className="button primary" disabled={busy || !canStart} onClick={() => {
          if (source && output) void run({ type: "a2dp.boost.start", sourceId: source.id, outputId: output.id, gainDb: draftGain }).catch(() => {});
        }}>开启中转</button>}
      </div>
      {!boost.active && <p>{!source
        ? boost.inputs.length
          ? "如需使用此中转方式，请在声音设置中把兼容虚拟设备设为默认输出，再重连蓝牙播放。"
          : "当前没有可用于中转的虚拟播放端点。"
        : cableInUse ? "这条音频线正在用于手机麦克风。请为其中一路换一条音频线。"
          : !connected ? "请先连接当前设备的蓝牙播放。"
            : outputChanged ? "请停止并重新接收蓝牙播放，以便使用当前默认输出。"
              : !output ? "请选择中转后的播放设备。" : "可以开启中转。0 dB 会保留中转的原始音量，播放 EQ 可单独启用。"}</p>}
      <div className="actions">
        <button className="button" onClick={onManageCable}><Cable size={16} />管理虚拟音频线</button>
      </div>
      <p>中转会将流入虚拟设备的声音送到所选播放设备。停用中转后，可在声音设置中将默认输出切回耳机或扬声器。</p>
      {boost.error && <p className="boost-error" role="alert">{boost.error}</p>}
    </section>
  );
}

function Microphone({ row, snapshot, run, busy, applyingEq, onAdd, onGuide, onManageCable }: {
  row: DeviceRow; snapshot: DesktopSnapshot; run: Run; busy: boolean; applyingEq: boolean;
  onAdd(): void; onGuide(peer: Peer): void; onManageCable(): void;
}) {
  const microphone = snapshot.microphone;
  const active = row.peer?.id === microphone.activePeerId;
  const requesting = active && microphone.state === "requesting";
  const live = active && (microphone.state === "live" || microphone.state === "muted");
  const muted = live && microphone.muted;
  const output = microphone.outputs.find(({ id }) => id === microphone.outputId);
  const monitor = microphone.monitor;
  const monitorOutput = monitor?.outputs.find(({ id }) => id === monitor.outputId);
  const { a2dp } = snapshot;
  const { boost } = a2dp;
  const cableInBoost = boost?.active && virtualLineMatches(boost, boost.activeSourceId, output?.id);
  const cableInPlayback = virtualLineMatches(boost, a2dp.systemOutputId, output?.id)
    || virtualLineMatches(boost, a2dp.state === "connected" ? a2dp.sessionOutputId : null, output?.id);
  const cableInUse = cableInBoost || cableInPlayback;
  const mediaActive = !!row.media && row.media.id === a2dp.activeDeviceId && a2dp.state === "connected";
  const hasAnother = !!microphone.activePeerId && !active;
  const micReady = snapshot.bridges.microphone === "ready";
  const routeReady = !cableInUse && Boolean(output || monitorOutput);
  const routeControlsDisabled = busy || !micReady || hasAnother;
  const status = !micReady ? "麦克风服务" + bridgeName[snapshot.bridges.microphone] : requesting ? "等待手机确认" : live ? muted ? "已静音" : "正在采集"
    : !row.peer ? "未绑定手机" : !row.peer.connected ? "手机未连接" : hasAnother ? "另一台手机正在开麦"
      : cableInUse ? "录音输出被占用" : routeReady ? "可请求开麦" : "等待选择输出";
  function click() {
    if (!row.peer) { onAdd(); return; }
    if (!row.peer.connected) { onGuide(row.peer); return; }
    if (live || requesting) void run({ type: "mic.stop" }).catch(() => {});
    else if (!hasAnother && routeReady) void run({ type: "mic.request", peerId: row.peer.id }).catch(() => {});
  }
  const level = live && !muted ? microphone.level : 0;
  return (
    <section className="track mic-track" aria-labelledby="microphone-heading">
      <div className="track-main">
        <div className="track-icon">{muted ? <MicOff size={22} /> : <Mic size={22} />}</div>
        <div className="track-info">
          <h2 id="microphone-heading">手机麦克风</h2>
          <span className={live && !muted ? "track-status is-live" : "track-status"}><span />{status}</span>
        </div>
        {live && <button className="button" aria-pressed={muted} disabled={busy} onClick={() => void run({ type: "mic.mute", muted: !muted }).catch(() => {})}>
          {muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? "取消静音" : "静音"}
        </button>}
        <button className={live || requesting ? "button" : "button primary"} onClick={click}
          disabled={busy || (!!row.peer?.connected && (!micReady || hasAnother || (!routeReady && !live && !requesting)))}>
          {requesting ? "取消请求" : live ? "关闭麦克风" : row.peer ? row.peer.connected ? "请求开麦" : "连接指引" : "绑定安卓手机"}
        </button>
      </div>
      <div className="track-controls microphone-controls">
        <div className="setting-detail"><span>当前传输</span>
          <strong>{row.peer?.connected && (row.peer.transport === "lan" ? <Wifi size={14} /> : <Bluetooth size={14} />)}
            {row.peer?.connected ? peerTransportName(row.peer) : row.peer ? "未连接" : "等待绑定"}
          </strong>
        </div>
        <label className="field track-output">录音软件输出
          <select value={output?.id ?? ""} disabled={routeControlsDisabled || !microphone.outputs.length} onChange={(event) =>
            void run({ type: "output.set", id: event.target.value || null }).catch(() => {})}>
            <option value="">{microphone.outputs.length ? "关闭录音输出" : "未检测到虚拟音频线"}</option>
            {microphone.outputs.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {monitor && <label className="field track-output">本机监听
          <select value={monitorOutput?.id ?? ""} disabled={routeControlsDisabled || !monitor.outputs.length}
            onChange={(event) => void run({ type: "monitor.set", id: event.target.value || null }).catch(() => {})}>
            <option value="">{monitor.outputs.length ? "关闭监听" : "未检测到耳机或扬声器"}</option>
            {monitor.outputs.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>}
        <div className="setting-detail meter-setting"><span>输入电平</span>
          <meter min={0} max={1} low={0.2} high={0.9} optimum={0.65} value={level} aria-label="手机麦克风输入电平" />
        </div>
      </div>
      {hasAnother && <p className="track-note">当前使用另一台设备的麦克风。关闭后可在这里开麦。</p>}
      {requesting && <p className="track-note" role="status">请在 {row.name} 上确认开麦。</p>}
      {cableInUse && <p className="track-note">{cableInBoost
        ? "这条音频线正在用于播放中转。要同时录音，请为手机麦克风选择另一条线。"
        : "这条音频线正在接收 Windows 或蓝牙的播放声音。要同时录音，请分开两路。"}
        {monitor && "只在本机听时，可以关闭录音输出，再选择监听设备。"}
        <button className="text-button" onClick={() => void run({ type: "open", target: "sound" }).catch(() => {})}>声音设置</button>
      </p>}
      {monitor && !hasAnother && <p className="track-note">{!monitorOutput
        ? "想在耳机或扬声器听到手机麦克风，请选择本机监听设备，再开麦。"
        : muted ? "手机麦克风已静音，解除静音后可继续监听。"
          : monitor.active ? "正在本机监听，播放的是经过手机麦克风音效处理后的声音。"
            : live ? "正在等待手机麦克风信号。" : "开麦后，可以在所选设备听到音效处理后的声音。"}
      </p>}
      {row.peer && <p className="track-note">{output
        ? /\(VB-Audio Virtual Cable\)$/i.test(output.name)
          ? "会议或录音软件的麦克风选 CABLE Output。"
          : "会议或录音软件的麦克风选这条虚拟音频线对应的录音端。"
        : microphone.outputs.length ? "想让会议或录音软件接收声音，请选择录音输出。"
          : "想把声音送到会议或录音软件，可以安装虚拟音频线。"}
        <button className="text-button" onClick={onManageCable}>管理虚拟音频线</button>
      </p>}
      {mediaActive && row.peer && <p className="track-note">这台手机的蓝牙播放和麦克风可以分别开关。</p>}
      {!hasAnother && monitor?.error && <p className="track-error" role="status">{monitor.error}</p>}
      {!hasAnother && microphone.error && <p className="track-error" role="status">{microphone.error}</p>}
      <TrackEqualizer role="microphone" profile={snapshot.settings.effects?.microphone}
        processing={microphone.state === "live" && !microphone.muted} applying={applyingEq} run={run} />
    </section>
  );
}

const playbackPresets = [
  { name: "清晰人声", profile: { enabled: true, gainDb: -1, bands: [0, -1, 2, 3, 0], reverb: 0, spatial: 0 } },
  { name: "影院空间", profile: { enabled: true, gainDb: -3, bands: [2, 0, 0, 0, 1], reverb: 18, spatial: 45 } },
];

const microphonePresets = [
  { name: "清晰语音", profile: { enabled: true, gainDb: -1, bands: [-4, -2, 0, 3, 0], reverb: 0, spatial: 0 } },
  { name: "轻混响", profile: { enabled: true, gainDb: -2, bands: [-3, -1, 1, 1, 0], reverb: 14, spatial: 0 } },
];

function TrackEqualizer({ role, profile = DEFAULT_EFFECT_PROFILE, processing, applying, run, onConfigureRoute }: {
  role: BridgeRole; profile?: EffectProfile; processing: boolean; applying: boolean; run: Run; onConfigureRoute?(): void;
}) {
  const [draft, setDraft] = useState<EffectProfile>();
  const shown = draft ?? profile;
  const playback = role === "a2dp";
  const reverb = shown.reverb ?? 0;
  const spatial = playback ? shown.spatial ?? 0 : 0;
  const flat = shown.gainDb === 0 && shown.bands.every((gain) => gain === 0) && reverb === 0 && spatial === 0;
  const changed = shown.enabled !== profile.enabled || shown.gainDb !== profile.gainDb
    || shown.bands.some((gain, index) => gain !== profile.bands[index])
    || reverb !== (profile.reverb ?? 0) || (playback && spatial !== (profile.spatial ?? 0));
  const status = !profile.enabled ? "已关闭" : processing ? "生效中" : playback ? "等待播放中转" : "等待麦克风采集";

  return (
    <details className="track-eq">
      <summary>
        <span className="track-eq-label"><SlidersHorizontal size={15} aria-hidden="true" />
          {playback ? "蓝牙播放音效" : "手机麦克风音效"}
        </span>
        <span className="track-eq-features">{playback ? "EQ · 混响 · 耳机空间感" : "EQ · 混响"}</span>
        <span className={profile.enabled && processing ? "track-eq-status is-live" : "track-eq-status"}>{status}</span>
      </summary>
      <div className="track-eq-body">
        <p className="quiet">{playback
          ? "各播放设备共用这套参数。开启中转后，音效会处理 Windows 送入该虚拟输出的声音。"
          : "各手机共用这套参数。BlueEar 先处理手机传来的声音，再经虚拟音频线送给会议或录音软件。"}</p>
        <div className="actions track-eq-options">
          <label className="checkbox"><input type="checkbox" checked={shown.enabled} disabled={applying}
            onChange={(event) => setDraft({ ...shown, enabled: event.target.checked })} />启用音效</label>
          {onConfigureRoute && <button className="button subtle" onClick={onConfigureRoute}>配置播放中转</button>}
        </div>
        <div className="actions track-eq-presets" role="group" aria-label="音效预设">
          {(playback ? playbackPresets : microphonePresets).map(({ name, profile }) =>
            <button key={name} className="button" disabled={applying} onClick={() => setDraft(profile)}>{name}</button>
          )}
        </div>
        <div className="track-eq-controls" role="group" aria-label="均衡器和前级增益">
          <EffectSlider label="前级增益" value={shown.gainDb} disabled={applying}
            onValue={(gainDb) => setDraft({ ...shown, gainDb })} />
          {EFFECT_FREQUENCIES.map((frequency, index) =>
            <EffectSlider key={frequency} label={frequency < 1000 ? `${frequency} Hz` : `${frequency / 1000} kHz`}
              value={shown.bands[index]} disabled={applying}
              onValue={(gain) => setDraft({ ...shown, bands: shown.bands.map((current, band) => band === index ? gain : current) })} />
          )}
        </div>
        <div className="track-eq-controls track-space-controls" role="group" aria-label="混响和声场">
          <EffectSlider label="房间混响" value={reverb} unit="%" disabled={applying}
            onValue={(reverb) => setDraft({ ...shown, reverb })} />
          {playback && <EffectSlider label="耳机空间感（双声道）" value={spatial} unit="%" disabled={applying}
            onValue={(spatial) => setDraft({ ...shown, spatial })} />}
        </div>
        <div className="actions">
          <button className="button primary" disabled={!changed || applying} onClick={() =>
            void run({ type: "effects.set", role, profile: shown }).then(() => setDraft(undefined)).catch(() => {})}>
            {applying && changed ? "正在应用…" : "应用音效"}
          </button>
          <button className="button" disabled={applying || flat}
            onClick={() => setDraft({ ...DEFAULT_EFFECT_PROFILE, enabled: shown.enabled })}>重置参数</button>
        </div>
      </div>
    </details>
  );
}

function EffectSlider({ label, value, unit = "dB", disabled, onValue }: {
  label: string; value: number; unit?: "dB" | "%"; disabled: boolean; onValue(value: number): void;
}) {
  const id = useId();
  const level = unit === "dB";
  const valueLabel = level ? `${value > 0 ? "+" : ""}${value} dB` : `${value}%`;
  return (
    <div className="field boost-gain">
      <label htmlFor={id}>{label}</label>
      <output htmlFor={id}>{valueLabel}</output>
      <input id={id} type="range" min={level ? -12 : 0} max={level ? 12 : 100} step={1} value={value}
        aria-valuetext={valueLabel} disabled={disabled} onChange={(event) => onValue(event.target.valueAsNumber)} />
    </div>
  );
}

function OutputGainControls({ output, ready, applying, run, children }: {
  output?: OutputEffectsSnapshot["outputs"][number]; ready: boolean; applying: boolean; run: Run; children: ReactNode;
}) {
  const gainId = useId();
  const outputId = output?.id;
  const [draft, setDraft] = useState<{ outputId: string; gain: number }>();
  useEffect(() => { setDraft(undefined); }, [outputId]);
  const configuredGain = output?.gainDb ?? 0;
  const gain = draft && draft.outputId === outputId ? draft.gain : configuredGain;
  const gainLabel = `${gain > 0 ? "+" : ""}${gain} dB`;
  const configuredLabel = `${configuredGain > 0 ? "+" : ""}${configuredGain} dB`;
  const configuredText = `当前配置 ${configuredLabel}${configuredGain === 0 ? "（旁路）" : ""}`;
  const targetState = output?.state === "ready" ? configuredText
    : `${output?.state === "enhancements-disabled" ? "目标设备的音频增强已关闭" : "目标设备需要配置"} · ${configuredText}`;

  function apply(gainDb: number) {
    if (output && (ready || (gainDb === 0 && configuredGain > 0))) void run({ type: "outputEffects.apply", outputId: output.id, gainDb })
      .then(() => setDraft(undefined)).catch(() => {});
  }

  return <>
    <div className="boost-controls">
      {children}
      <div className="field boost-gain">
        <label htmlFor={gainId}>增益</label>
        <output htmlFor={gainId}>{gainLabel}</output>
        <input id={gainId} type="range" min={0} max={12} step={1} value={gain}
          aria-valuetext={gainLabel} disabled={!ready || applying} onChange={(event) => {
            if (outputId) setDraft({ outputId, gain: event.target.valueAsNumber });
          }} />
      </div>
    </div>
    {output && <p className="quiet" role="status">{targetState}</p>}
    <div className="actions">
      <button className="button primary" disabled={!ready || applying || (gain === 0 && configuredGain === 0)}
        onClick={() => apply(gain)}>{applying ? "正在应用…" : "应用配置"}</button>
      <button className="button" disabled={applying || configuredGain === 0} onClick={() => apply(0)}>旁路（0 dB）</button>
    </div>
  </>;
}

function OutputEffects({ snapshot, run, pending, initialOutputId }: {
  snapshot: DesktopSnapshot; run: Run; pending: Set<Command["type"]>; initialOutputId?: string;
}) {
  const effects = snapshot.a2dp.outputEffects;
  const outputs = effects?.outputs ?? [];
  const [selectedId, setSelectedId] = useState(initialOutputId ?? "");
  const [copied, setCopied] = useState(false);
  const defaultOutput = outputs.find(({ id }) => id === snapshot.a2dp.systemOutputId) ?? (outputs.length === 1 ? outputs[0] : undefined);
  const output = selectedId ? outputs.find(({ id }) => id === selectedId) : defaultOutput;
  const ready = effects?.state === "ready" && output?.state === "ready";
  const applying = pending.has("outputEffects.apply");
  const equalizerApo = !effects?.provider || effects.provider === "equalizer-apo";
  const mode = effects?.state === "ready" ? "可配置"
    : effects?.state === "setup-required" ? "等待设备配置"
      : snapshot.bridges.a2dp === "starting" ? "正在等待音频服务" : "音效服务不可用";

  return (
    <div className="workspace-body">
      <div className="workspace-heading">
        <div><h1>输出设备音效</h1><p>为 Windows 耳机或扬声器独立配置增益。</p></div>
        <button className="button" disabled={pending.has("refresh") || applying}
          onClick={() => void run({ type: "refresh" }).catch(() => {})}><RefreshCw size={16} />重新检测</button>
      </div>
      <section className="diagnostic-section output-effects-section" aria-labelledby="device-effects-heading">
        <div className="boost-heading">
          <h2 id="device-effects-heading">设备增益</h2>
          <span className="track-status"><span />{mode}</span>
        </div>
        <OutputGainControls output={output} ready={ready} applying={applying} run={run}>
          <label className="field">
            输出设备
            <select value={output?.id ?? ""} disabled={applying || !outputs.length}
              onChange={(event) => setSelectedId(event.target.value)}>
              <option value="" disabled>{outputs.length ? "选择耳机或扬声器" : "未检测到输出设备"}</option>
              {outputs.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
        </OutputGainControls>
        <p className="quiet">此配置针对整个输出设备，旁路撤销 BlueEar 应用到该设备的增益。实际音效取决于驱动和播放模式，较高增益可能导致削波。</p>
        {effects?.error && <p className="output-effects-error" role="alert">{effects.error}</p>}
      </section>
      <section className="diagnostic-section output-effects-section">
        <h2>设备设置</h2>
        {equalizerApo && <>
          <p>安装 Equalizer APO 后，在设备选择器里只勾选要调音的播放设备。按提示完成配置，再为该设备开启 Windows「音频增强」。</p>
          <div className="actions">
            {effects && effects.state !== "unavailable"
              ? <button className="button" disabled={pending.has("outputEffects.openSelector")}
                onClick={() => void run({ type: "outputEffects.openSelector" }).catch(() => {})}>打开设备选择器</button>
              : <button className="button" onClick={() => void run({ type: "open", target: "apo" }).catch(() => {})}>官方下载 Equalizer APO</button>}
          </div>
          <details className="output-effects-setup">
            <summary>Equalizer APO 配置块</summary>
            <p>Equalizer APO 的官方安装程序会修改 Windows 全局音频保护设置。将这四行原样追加到 Equalizer APO 配置目录下的 <code>config.txt</code> 末尾，只保留一份。保存后点击「重新检测」。</p>
            <pre>{OUTPUT_EFFECTS_SETUP_BLOCK}</pre>
            <button className="button" disabled={pending.has("outputEffects.copySetup")} onClick={() =>
              void run({ type: "outputEffects.copySetup" }).then(() => setCopied(true)).catch(() => {})}>
              {copied ? "已复制配置块" : "复制配置块"}
            </button>
          </details>
        </>}
        <div className="actions">
          <button className="button" onClick={() => void run({ type: "open", target: "sound" }).catch(() => {})}>打开声音设置 <ChevronRight size={15} /></button>
        </div>
      </section>
    </div>
  );
}

function CableSettings({ cable, run, pending }: { cable: DesktopSnapshot["cable"]; run: Run; pending: Set<Command["type"]> }) {
  const [message, setMessage] = useState("");
  const working = pending.has("cable.install") || pending.has("cable.uninstall");
  const refreshing = pending.has("refresh");
  const endpoints = cable?.endpoints ?? [];
  const endpointState = { active: "可用", disabled: "已禁用", "not-present": "未就绪", unplugged: "未连接" } as const;
  const directions = { playback: "播放端", recording: "录音端" } as const;
  const missingDirections = Object.entries(directions).filter(([direction]) =>
    !endpoints.some((endpoint) => endpoint.direction === direction && endpoint.state === "active"))
    .map(([, label]) => label).join("和");

  function openSetup(type: "cable.install" | "cable.uninstall") {
    setMessage("");
    void run({ type }).then((result) => setMessage(result.message)).catch(() => {});
  }

  return (
    <section className="diagnostic-section output-effects-section" aria-labelledby="cable-heading">
      <div className="boost-heading">
        <h2 id="cable-heading">虚拟音频线</h2>
        <span className={cable?.installed ? "track-status is-live" : "track-status"}><span />
          {cable ? cable.installed ? "VB-CABLE 基础版已安装" : "未检测到基础版驱动" : "等待 Windows 音频检测"}
        </span>
      </div>
      <p className="quiet">手机麦克风从播放端送入声音，会议和录音软件从同一条线的录音端接收。虚拟音频线也可用于播放中转。</p>
      {endpoints.length > 0 && <dl className="cable-endpoints">
        {endpoints.map(({ id, name, direction, state, isDefault, managed }) => <div key={id}>
          <dt>{directions[direction]} · {name}{!managed && "（扩展版）"}</dt>
          <dd>{endpointState[state]}{isDefault && " · Windows 默认"}</dd>
        </div>)}
      </dl>}
      {cable && missingDirections && <p className="quiet">未检测到可用的{missingDirections}。</p>}
      {cable?.removalBlock && <p className="quiet" role="status">{cable.removalBlock}</p>}
      {!cable?.removalBlock && cable?.inUse && <p className="quiet">VB-CABLE 正在被 BlueEar 使用。</p>}
      <div className="actions">
        <button className="button primary" disabled={!cable || cable.installed || working || refreshing}
          onClick={() => openSetup("cable.install")}><Cable size={16} />{pending.has("cable.install") ? "正在打开安装器…" : "安装 VB-CABLE"}</button>
        <button className="button" disabled={refreshing || working} onClick={() => void run({ type: "refresh" }).catch(() => {})}>
          <RefreshCw size={16} />{refreshing ? "正在检测…" : "重新检测"}
        </button>
        <button className="button danger" disabled={!cable?.installed || !!cable.removalBlock || working || refreshing}
          onClick={() => openSetup("cable.uninstall")}>{pending.has("cable.uninstall") ? "正在打开卸载程序…" : "卸载 VB-CABLE"}</button>
      </div>
      {message && <p className="callout" role="status">{message}</p>}
      <p className="quiet">安装和卸载会打开官方安装器，由你在 Windows 中确认。完成后请重启，再重新检测。
        <button className="text-button" onClick={() => void run({ type: "open", target: "cable" }).catch(() => {})}>官方页面</button>
        {cable?.removalBlock && <button className="text-button" onClick={() => void run({ type: "open", target: "sound" }).catch(() => {})}>打开声音设置</button>}
      </p>
    </section>
  );
}

function Diagnostics({ snapshot, run, pending }: { snapshot: DesktopSnapshot; run: Run; pending: Set<Command["type"]> }) {
  const mic = snapshot.microphone;
  return (
    <div className="workspace-body diagnostic-view">
      <div className="workspace-heading"><div><h1>设置与诊断</h1><p>BlueEar {snapshot.version} · Windows {snapshot.windowsRelease}</p></div>
      </div>
      <CableSettings cable={snapshot.cable} run={run} pending={pending} />
      <section className="diagnostic-section">
        <h2>连接与音频</h2>
        <dl className="checks">
          <div><dt>蓝牙播放服务</dt><dd>{bridgeName[snapshot.bridges.a2dp]}</dd></div>
          <div><dt>麦克风服务</dt><dd>{bridgeName[snapshot.bridges.microphone]}</dd></div>
          <div><dt>纯蓝牙麦克风</dt><dd>{mic.bluetoothAvailable ? "可用" : "未就绪"}</dd></div>
          <div><dt>局域网麦克风</dt><dd>{mic.lanAvailable ? "可用" : "未就绪"}</dd></div>
          {mic.directActive !== undefined && <div><dt>Wi‑Fi 直连</dt><dd>{mic.directActive ? "已开启" : "已停止"}</dd></div>}
          <div><dt>手机权限</dt><dd>在手机确认开麦时检查</dd></div>
        </dl>
        <div className="actions">
          {mic.directActive && <button className="button" disabled={pending.has("direct.stop")} onClick={() =>
            void run({ type: "direct.stop" }).catch(() => {})}>{pending.has("direct.stop") ? "正在停止直连…" : "停止 Wi‑Fi 直连"}</button>}
          <button className="button" disabled={pending.has("diagnostics.export")}
            onClick={() => void run({ type: "diagnostics.export" }).catch(() => {})}><FileDown size={16} />导出脱敏日志</button>
        </div>
      </section>
      <section className="diagnostic-section">
        <h2>窗口与托盘</h2>
        <label className="checkbox"><input type="checkbox" checked={snapshot.settings.closeToTray}
          onChange={(event) => void run({ type: "preferences.set", closeToTray: event.target.checked }).catch(() => {})} />
          关闭窗口时保留托盘</label>
      </section>
    </div>
  );
}

function App() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot>();
  const [selected, setSelected] = useState<string>();
  const [view, setView] = useState<WorkspaceView>("devices");
  const [outputEffectsTargetId, setOutputEffectsTargetId] = useState<string>();
  const [pairDialog, setPairDialog] = useState<{ mode: "media" | "microphone"; media?: Device }>();
  const [switchTarget, setSwitchTarget] = useState<Device>();
  const [rename, setRename] = useState<DeviceRow>();
  const [removePeer, setRemovePeer] = useState<Peer>();
  const [guidePeer, setGuidePeer] = useState<Peer>();
  const [aliasOnly, setAliasOnly] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(new Set<Command["type"]>());
  const inflight = useRef(new Set<Command["type"]>());
  useEffect(() => {
    if (!window.blueear) { setError("无法连接桌面服务，请从 BlueEar 应用启动。"); return; }
    let eventReceived = false;
    let current = true;
    const unsubscribe = window.blueear.subscribe((state) => { eventReceived = true; setSnapshot(state); });
    void window.blueear.getSnapshot().then((state) => { if (current && !eventReceived) setSnapshot(state); })
      .catch((reason: unknown) => { if (current) setError(humanError(reason)); });
    return () => { current = false; unsubscribe(); };
  }, []);
  const rows = useMemo(() => snapshot ? listDevices(snapshot) : [], [snapshot]);
  const playing = useMemo(() => snapshot ? playbackByDevice(snapshot.a2dp) : new Map<string, WindowsPlaybackSource[]>(), [snapshot]);
  const row = rows.find(({ key }) => key === selected)
    ?? rows.find(({ media }) => media && playing.has(media.id))
    ?? rows.find(({ media, peer }) => (media && media.id === snapshot?.a2dp.activeDeviceId) || (peer && peer.id === snapshot?.microphone.activePeerId))
    ?? rows[0];
  const selectedPlayback = row?.media ? playing.get(row.media.id) : undefined;
  async function run<T extends Command>(command: T): Promise<CommandResult<T>> {
    if (inflight.current.has(command.type)) throw new Error("操作正在进行。");
    inflight.current.add(command.type);
    setPending(new Set(inflight.current));
    setError("");
    try {
      return await window.blueear.command(command);
    } catch (reason) {
      setError(humanError(reason));
      throw reason;
    } finally {
      inflight.current.delete(command.type);
      setPending(new Set(inflight.current));
    }
  }
  if (!snapshot) return <div className="startup" role="status"><span className="brand-mark"><AudioLines size={22} /></span>
    <strong>BlueEar</strong><p>{error || "正在连接桌面服务…"}</p></div>;
  const usable = snapshot.bridges.a2dp === "ready" || snapshot.bridges.microphone === "ready";
  const allReady = snapshot.bridges.a2dp === "ready" && snapshot.bridges.microphone === "ready";
  const servicesStarting = snapshot.bridges.a2dp === "starting" || snapshot.bridges.microphone === "starting";
  const mediaBusy = pending.has("a2dp.connect") || pending.has("a2dp.disconnect")
    || pending.has("a2dp.boost.start") || pending.has("a2dp.boost.gain") || pending.has("a2dp.boost.stop");
  const micBusy = pending.has("mic.request") || pending.has("mic.stop") || pending.has("mic.mute")
    || pending.has("output.set") || pending.has("monitor.set");
  const currentMedia = snapshot.a2dp.devices.find(({ id }) => id === snapshot.a2dp.activeDeviceId);
  const selectedAlias = rename?.peer ? snapshot.settings.aliases[rename.peer.id] : undefined;
  const availableAliases = snapshot.a2dp.devices.filter(({ id }) =>
    id === selectedAlias || !Object.values(snapshot.settings.aliases).includes(id));
  function navigate(next: WorkspaceView, outputId?: string) {
    setOutputEffectsTargetId(outputId);
    setView(next);
  }
  function manageCable() {
    navigate("diagnostics");
    window.scrollTo(0, 0);
  }
  return (
    <div className="app">
      <header className="app-header">
        <div className="brand"><span className="brand-mark"><AudioLines size={22} /></span><strong>BlueEar</strong>
          <span className="brand-version">{snapshot.version}</span>
        </div>
        <div className="header-actions">
          <span className={allReady ? "service-status ready" : "service-status"}><span />{allReady ? "音频服务就绪"
            : usable ? "部分音频服务可用" : servicesStarting ? "正在启动" : "音频服务不可用"}</span>
          <button className="button" disabled={pending.has("refresh")} onClick={() => void run({ type: "refresh" }).catch(() => {})} aria-label="重新检测设备" title="重新检测设备"><RefreshCw size={16} /></button>
        </div>
      </header>
      <div className="shell">
        <DeviceNav rows={rows} selected={row?.key} snapshot={snapshot} view={view} playing={playing} select={(key) => {
          setSelected(key); setView("devices");
        }} onAdd={() => setPairDialog({ mode: "microphone" })} navigate={navigate} />
        <main className="workspace">
          {error && <div className="error-banner" role="alert"><CircleAlert size={18} /><span>{error}</span>
            <button className="button icon-button" onClick={() => setError("")} aria-label="关闭错误提示"><X size={16} /></button></div>}
          {view === "outputEffects" ? <OutputEffects snapshot={snapshot} run={run} pending={pending} initialOutputId={outputEffectsTargetId} />
            : view === "diagnostics" ? <Diagnostics snapshot={snapshot} run={run} pending={pending} />
            : row ? <div className="workspace-body">
              <div className="workspace-heading">
                <div><h1>{row.name}</h1><p>{[row.media && "Windows 蓝牙设备", row.peer && "安卓伴侣已绑定"].filter(Boolean).join(" · ")}</p></div>
                <button className="button icon-button" onClick={() => { setAliasOnly(false); setRename(row); }} aria-label="编辑设备" title="编辑设备"><Pencil size={16} /></button>
              </div>
              <WindowsPlayback a2dp={snapshot.a2dp} />
              <ConnectionDetails key={row.key} row={row} snapshot={snapshot} systemPlayback={selectedPlayback} />
              <Playback row={row} snapshot={snapshot} systemPlayback={selectedPlayback}
                run={run} busy={mediaBusy} applyingEffect={pending.has("outputEffects.apply")}
                applyingEq={pending.has("effects.set")}
                onConfigureOutput={(outputId) => navigate("outputEffects", outputId)} onManageCable={manageCable} onSwitch={setSwitchTarget} onAdd={() => {
                if (row.peer && availableAliases.length) { setAliasOnly(true); setRename(row); }
                else setPairDialog({ mode: "media" });
              }} />
              <Microphone row={row} snapshot={snapshot} run={run} busy={micBusy} applyingEq={pending.has("effects.set")} onManageCable={manageCable}
                onAdd={() => setPairDialog({ mode: "microphone", media: row.media })} onGuide={setGuidePeer} />
            </div> : <>
              {!!snapshot.a2dp.windowsPlayback?.length && <div className="workspace-body">
                <WindowsPlayback a2dp={snapshot.a2dp} />
              </div>}
              <div className="empty">
                <span className="empty-icon"><RadioTower size={34} /></span>
                <h1>连接一台设备</h1>
                <p>接收蓝牙媒体，或把安卓手机用作 Windows 麦克风。</p>
                <button className="button primary" onClick={() => setPairDialog({ mode: "microphone" })}><Plus size={17} />添加设备</button>
                {!usable && !servicesStarting && <button className="text-button" onClick={() => setView("diagnostics")}>查看音频服务诊断</button>}
              </div>
            </>}
        </main>
      </div>
      {pairDialog && <PairDialog snapshot={snapshot} run={run} close={() => setPairDialog(undefined)}
        initialMode={pairDialog.mode} media={pairDialog.media} onPaired={(peerId) => {
          setPairDialog(undefined);
          setSelected("peer:" + peerId);
          navigate("devices");
        }} />}
      {switchTarget && <Modal title="切换播放设备" close={() => setSwitchTarget(undefined)}>
        <div className="modal-body">
          <p>{currentMedia?.name ?? "当前设备"} 会停止接收，随后连接 {switchTarget.name}。</p>
          <div className="actions">
            <button className="button primary" disabled={mediaBusy} onClick={() => {
              const deviceId = switchTarget.id;
              setSwitchTarget(undefined);
              void run({ type: "a2dp.connect", deviceId }).catch(() => {});
            }}>切换播放</button>
            <button className="button" onClick={() => setSwitchTarget(undefined)}>取消</button>
          </div>
        </div>
      </Modal>}
      {guidePeer && <Modal title="连接手机麦克风" close={() => setGuidePeer(undefined)}>
        <div className="modal-body">
          <p>在 {guidePeer.name} 打开 BlueEar 伴侣，选择已绑定的这台电脑，点击「连接」。</p>
          <p>如果手机上已没有绑定记录，重新扫码绑定。</p>
          <div className="actions"><button className="button" onClick={() => {
            setGuidePeer(undefined); setPairDialog({ mode: "microphone" });
          }}>重新绑定</button><button className="button primary" onClick={() => setGuidePeer(undefined)}>知道了</button></div>
        </div>
      </Modal>}
      {rename && <Modal title={aliasOnly ? "关联播放设备" : "编辑设备"} close={() => setRename(undefined)} issue={error}>
        <form className="modal-body" onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const name = values.get("name");
          const target = values.get("a2dp");
          void (async () => {
            if (typeof name === "string" && name !== (snapshot.settings.names[rename.key] ?? ""))
              await run({ type: "device.rename", id: rename.key, name });
            if (rename.peer && typeof target === "string" && (target || undefined) !== selectedAlias)
              await run({ type: "alias.set", peerId: rename.peer.id, deviceId: target || null });
            setRename(undefined);
          })().catch(() => {});
        }}>
          {!aliasOnly && <label className="field">显示名称
            <input name="name" maxLength={60} placeholder={rename.originalName} defaultValue={snapshot.settings.names[rename.key] ?? ""} />
          </label>}
          {rename.peer && <label className="field">同一台手机的播放设备
            <select name="a2dp" defaultValue={selectedAlias ?? ""}>
              <option value="">未关联</option>
              {selectedAlias && !availableAliases.some(({ id }) => id === selectedAlias) && <option value={selectedAlias}>原设备暂不可用</option>}
              {availableAliases.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
          </label>}
          <div className="actions">
            <button className="button primary" type="submit" disabled={pending.has("device.rename") || pending.has("alias.set")}>保存</button>
            {!aliasOnly && rename.peer && <button className="button danger" type="button" onClick={() => { setRemovePeer(rename.peer); setRename(undefined); }}>解除手机绑定</button>}
          </div>
        </form>
      </Modal>}
      {removePeer && <Modal title="解除手机绑定" close={() => setRemovePeer(undefined)} issue={error}>
        <div className="modal-body">
          <p>{removePeer.name} 会断开麦克风。再次连接时需要重新扫码。</p>
          <div className="actions"><button className="button danger" onClick={() => {
            const peerId = removePeer.id;
            void run({ type: "peer.remove", peerId }).then(() => setRemovePeer(undefined)).catch(() => {});
          }} disabled={pending.has("peer.remove")}>解除绑定</button><button className="button" onClick={() => setRemovePeer(undefined)}>取消</button></div>
        </div>
      </Modal>}
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
