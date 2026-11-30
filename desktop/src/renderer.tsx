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
import { OUTPUT_EFFECTS_SETUP_BLOCK } from "./shared";
import type {
  Command, CommandResult, DesktopSnapshot, Device, OutputEffectsSnapshot, Pairing, PairingTransport, Peer, Transport,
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

const transportName = (transport: Transport) => transport === "bluetooth" ? "纯蓝牙" : "局域网";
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

function PairDialog({ snapshot, run, close, initialMode }: {
  snapshot: DesktopSnapshot; run: Run; close(): void; initialMode: "media" | "microphone";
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
  const seconds = pairing ? Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - now) / 1000)) : 0;
  const paired = pairing && snapshot.microphone.peers.some((peer) =>
    peer.connected && peer.transport === pairing.transport && beforePairing.current.get(peer.id) !== peer.transport);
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
  function changeTransport(next: PairingTransport) {
    setPairing(undefined);
    setQrImage("");
    setIssue("");
    setTransport(next);
    if (next !== "direct") void run({ type: "preferences.set", preferredTransport: next }).catch(() => {});
  }
  async function generate() {
    if (busy) return;
    setBusy(true);
    setIssue("");
    if (transport === "direct") {
      setPairing(undefined);
      setQrImage("");
    }
    beforePairing.current = new Map(snapshot.microphone.peers.filter((peer) => peer.connected).map((peer) => [peer.id, peer.transport]));
    try {
      const result = await run({
        type: "pair.create", transport, listenAddress: transport === "lan" && address ? address : undefined,
      });
      setQrImage("");
      setPairing(result);
      setNow(Date.now());
    } catch (reason) {
      setIssue(humanError(reason));
    } finally {
      setBusy(false);
    }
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
            ? "用新版 BlueEar 安卓伴侣扫码，手机会自动发起连接。如果出现系统提示，请确认连接。"
            : transport === "bluetooth"
              ? "先在系统中配对手机与电脑。打开 BlueEar 安卓伴侣并扫描二维码，然后选择这台电脑。"
              : "让手机和电脑连接同一个局域网。打开 BlueEar 安卓伴侣并扫描二维码。"}</p>
          {pairing && !paired && seconds > 0 && (
            <div className="qr-area">
              {qrImage && <img width={224} height={224} src={qrImage} alt="请用 BlueEar 安卓伴侣扫描的配对二维码" />}
              <span className="quiet">二维码剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
            </div>
          )}
          {pairing && !paired && seconds === 0 && <p className="callout">二维码已过期，请重新生成。</p>}
          {paired && <p className="callout success" aria-live="polite">手机已连接，可以在设备面板请求开启麦克风。</p>}
          <div className="actions">
            {paired
              ? <button className="button primary" onClick={close}>完成</button>
              : <button className="button primary" disabled={busy || !available} onClick={() => void generate()}>
                {busy ? transport === "direct" ? "正在启动 Wi‑Fi 直连…" : "正在生成…"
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

function DeviceNav({ rows, selected, view, snapshot, select, onAdd, navigate }: {
  rows: DeviceRow[]; selected?: string; view: WorkspaceView; snapshot: DesktopSnapshot;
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
            const microphoneActive = !!row.peer && row.peer.id === snapshot.microphone.activePeerId;
            const detail = [
              mediaActive ? "媒体已连接" : mediaSelected && snapshot.a2dp.state === "connecting" ? "媒体正在连接" : "",
              microphoneActive ? snapshot.microphone.state === "requesting" ? "等待开麦" : snapshot.microphone.muted ? "麦克风静音" : "麦克风开启" : "",
            ].filter(Boolean).join(" · ") || (row.peer ? row.peer.connected ? transportName(row.peer.transport) + "在线" : "手机未连接" : "已配对");
            return (
              <button key={row.key} className="device-row" type="button"
                aria-current={view === "devices" && row.key === selected ? "true" : undefined}
                onClick={() => select(row.key)}>
                <span className="device-icon">{row.peer ? <Smartphone size={18} /> : <Headphones size={18} />}</span>
                <span className="device-info"><strong>{row.name}</strong><small>{detail}</small></span>
                <span className={mediaActive || microphoneActive ? "device-dot active" : "device-dot"} aria-hidden="true" />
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

function Playback({ row, snapshot, run, busy, applyingEffect, onConfigureOutput, onSwitch, onAdd }: {
  row: DeviceRow; snapshot: DesktopSnapshot; run: Run; busy: boolean; onSwitch(media: Device): void; onAdd(): void;
  applyingEffect: boolean; onConfigureOutput(outputId?: string): void;
}) {
  const { a2dp, bridges } = snapshot;
  const advanced = useRef<HTMLDetailsElement>(null);
  const boostActive = a2dp.boost?.active === true;
  useEffect(() => {
    if (boostActive && advanced.current) advanced.current.open = true;
  }, [boostActive]);
  const active = !!row.media && a2dp.activeDeviceId === row.media.id;
  const connecting = a2dp.state === "connecting";
  const permitted = bridges.a2dp === "ready" && !connecting && !busy;
  const status = bridges.a2dp !== "ready" ? "播放服务" + bridgeName[bridges.a2dp] : active
    ? connecting ? "正在连接" : a2dp.state === "connected" ? "已连接" : "连接待确认"
    : row.media ? "可接收" : "未关联播放设备";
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
          <span className={active && a2dp.state === "connected" ? "track-status is-live" : "track-status"}><span />{status}</span>
        </div>
        {row.media
          ? <button className={active ? "button" : "button primary"} disabled={!permitted} onClick={click}>
            {connecting ? "正在连接…" : active ? "停止接收" : a2dp.activeDeviceId ? "切换播放" : "开始接收"}
          </button>
          : <button className="button" onClick={onAdd}><Link2 size={16} />关联设备</button>}
      </div>
      <div className="track-controls">
        <div className="setting-detail"><span>传输</span><strong><Bluetooth size={14} /> A2DP</strong></div>
        <div className="setting-detail"><span>Windows 默认输出</span><strong><MonitorSpeaker size={14} />{a2dp.systemOutputName || "未识别"}</strong></div>
        <button className="button subtle" onClick={() => void run({ type: "open", target: "sound" }).catch(() => {})}>声音设置 <ChevronRight size={15} /></button>
      </div>
      {a2dp.state === "failed" && a2dp.error && <p className="track-error">{a2dp.error}</p>}
      <CurrentOutputGain a2dp={a2dp} run={run} applying={applyingEffect} onConfigure={onConfigureOutput} />
      {a2dp.boost && (row.media || boostActive) && <details className="playback-advanced" ref={advanced}>
        <summary>高级设置{boostActive && <span className="advanced-active">虚拟路径增益已开启</span>}</summary>
        <PlaybackBoost boost={a2dp.boost} connected={active && a2dp.state === "connected"}
          busy={busy || bridges.a2dp !== "ready"} run={run} />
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
      <div className="boost-heading"><h3 id="current-output-gain-heading">当前 Windows 输出增益</h3></div>
      {output && <OutputGainControls output={output} ready={ready} applying={applying} run={run}>
        <div className="setting-detail"><span>Windows 默认输出</span><strong>{output.name}</strong></div>
      </OutputGainControls>}
      {routedThroughVirtual
        ? <p>{boost?.active ? "虚拟路径增益正在运行，可在高级设置调整或停止。"
          : "Windows 默认输出是虚拟设备。切换到耳机或扬声器后可在这里配置该设备的增益。"}</p>
        : !ready && <div className="actions">
          {!output && <p>{systemOutputId ? "当前默认输出未报告可配置的音效。"
            : "未识别 Windows 默认输出设备，可在音效页手动选择。"}</p>}
          <button className="button" onClick={() => onConfigure(systemOutputId ?? undefined)}>
            {systemOutputId ? "配置当前输出" : "打开输出设备音效"} <ChevronRight size={15} />
          </button>
        </div>}
      {ready && <p>配置针对该输出设备，实际音效取决于驱动和播放模式。较高增益可能导致削波。</p>}
      {!routedThroughVirtual && outputEffects?.error && <p className="boost-error" role="alert">{outputEffects.error}</p>}
    </section>
  );
}

function PlaybackBoost({ boost, connected, busy, run }: {
  boost: NonNullable<DesktopSnapshot["a2dp"]["boost"]>; connected: boolean; busy: boolean; run: Run;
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
  const canStart = connected && !!source && !!output;
  const gainLabel = `${draftGain > 0 ? "+" : ""}${draftGain} dB`;
  const appliedGain = `${boost.gainDb > 0 ? "+" : ""}${boost.gainDb} dB`;
  const availableInputs = boost.inputs.map(({ name }) => name).join("、");

  return (
    <section className="boost-panel" aria-labelledby="playback-boost-heading">
      <div className="boost-heading">
        <h3 id="playback-boost-heading">虚拟路径增益</h3>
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
          <label htmlFor="playback-boost-gain">增益</label>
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
            void run({ type: "a2dp.boost.stop" }).catch(() => {})}>停止增强</button>
        </> : <button className="button primary" disabled={busy || !canStart} onClick={() => {
          if (source && output) void run({ type: "a2dp.boost.start", sourceId: source.id, outputId: output.id, gainDb: draftGain }).catch(() => {});
        }}>开启增强</button>}
      </div>
      {!source && <p>{availableInputs
        ? `打开「声音设置」，将 Windows 默认输出切到 ${availableInputs}，再连接蓝牙播放。`
        : "需要兼容的虚拟音频设备才能开启增强。"}{!availableInputs &&
        <button className="text-button" onClick={() => void run({ type: "open", target: "cable" }).catch(() => {})}>获取 VB-CABLE</button>}
      </p>}
      {source && !boost.active && !connected && <p>先连接当前设备的蓝牙播放。</p>}
      <p>0 dB 保持原音量。增益作用于送入该虚拟端点的全部 Windows 声音。更改系统输出后请重新连接蓝牙播放，停用后可在声音设置切回扬声器或耳机。耳机和扬声器的音效可在「输出设备音效」独立配置。</p>
      {boost.error && <p className="boost-error" role="alert">{boost.error}</p>}
    </section>
  );
}

function Microphone({ row, snapshot, run, busy, onAdd, onGuide }: {
  row: DeviceRow; snapshot: DesktopSnapshot; run: Run; busy: boolean; onAdd(): void; onGuide(peer: Peer): void;
}) {
  const microphone = snapshot.microphone;
  const active = row.peer?.id === microphone.activePeerId;
  const requesting = active && microphone.state === "requesting";
  const live = active && (microphone.state === "live" || microphone.state === "muted");
  const muted = live && microphone.muted;
  const output = microphone.outputs.find(({ id }) => id === microphone.outputId);
  const hasAnother = !!microphone.activePeerId && !active;
  const micReady = snapshot.bridges.microphone === "ready";
  const status = !micReady ? "麦克风服务" + bridgeName[snapshot.bridges.microphone] : requesting ? "等待手机确认" : live ? muted ? "已静音" : "正在采集"
    : row.peer ? row.peer.connected ? "可请求开麦" : "手机未连接" : "未绑定手机";
  function click() {
    if (!row.peer) { onAdd(); return; }
    if (!row.peer.connected) { onGuide(row.peer); return; }
    if (live || requesting) void run({ type: "mic.stop" }).catch(() => {});
    else if (!hasAnother && output) void run({ type: "mic.request", peerId: row.peer.id }).catch(() => {});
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
          disabled={busy || (!!row.peer?.connected && (!micReady || hasAnother || (!output && !live && !requesting)))}>
          {requesting ? "取消请求" : live ? "关闭麦克风" : row.peer ? row.peer.connected ? "请求开麦" : "连接指引" : "绑定安卓手机"}
        </button>
      </div>
      <div className="track-controls microphone-controls">
        <div className="setting-detail"><span>当前传输</span>
          <strong>{row.peer?.transport === "lan" ? <Wifi size={14} /> : <Bluetooth size={14} />}
            {row.peer ? transportName(row.peer.transport) : "等待绑定"}
          </strong>
        </div>
        <label className="field track-output">虚拟音频播放端
          <select value={output?.id ?? ""} disabled={busy || !micReady || !microphone.outputs.length} onChange={(event) =>
            void run({ type: "output.set", id: event.target.value }).catch(() => {})}>
            <option value="" disabled>{microphone.outputs.length ? "选择音频线的播放端" : "未检测到兼容虚拟音频线"}</option>
            {microphone.outputs.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div className="setting-detail meter-setting"><span>输入电平</span>
          <meter min={0} max={1} low={0.2} high={0.9} optimum={0.65} value={level} aria-label="手机麦克风输入电平" />
        </div>
      </div>
      {hasAnother && <p className="track-note">当前使用另一台设备的麦克风。关闭后可在这里开麦。</p>}
      {requesting && <p className="track-note" role="status">请在 {row.name} 上确认开麦。</p>}
      {row.peer && !output && <p className="track-note">
        在会议软件里选择所用虚拟音频线的录音端。<button className="text-button" onClick={() => void run({ type: "open", target: "cable" }).catch(() => {})}>查看 VB-CABLE</button>
      </p>}
      {microphone.state === "failed" && microphone.error && <p className="track-error">{microphone.error}</p>}
    </section>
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
  const output = outputs.find(({ id }) => id === selectedId) ?? (!selectedId && outputs.length === 1 ? outputs[0] : undefined);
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
          <p>输出设备音效使用可选的 Equalizer APO。安装后在 Device Selector 中只勾选目标播放设备，按提示完成配置，再为该设备打开 Windows「音频增强」。</p>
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

function Diagnostics({ snapshot, run, pending }: { snapshot: DesktopSnapshot; run: Run; pending: Set<Command["type"]> }) {
  const mic = snapshot.microphone;
  const hasCable = mic.outputs.some(({ name }) => /CABLE|voicemeeter|虚拟/i.test(name));
  return (
    <div className="workspace-body diagnostic-view">
      <div className="workspace-heading"><div><h1>设置与诊断</h1><p>BlueEar {snapshot.version} · Windows {snapshot.windowsRelease}</p></div>
        <button className="button" disabled={pending.has("refresh")} onClick={() => void run({ type: "refresh" }).catch(() => {})}><RefreshCw size={16} />重新检测</button>
      </div>
      <section className="diagnostic-section">
        <h2>连接与音频</h2>
        <dl className="checks">
          <div><dt>蓝牙播放服务</dt><dd>{bridgeName[snapshot.bridges.a2dp]}</dd></div>
          <div><dt>麦克风服务</dt><dd>{bridgeName[snapshot.bridges.microphone]}</dd></div>
          <div><dt>纯蓝牙麦克风</dt><dd>{mic.bluetoothAvailable ? "可用" : "未就绪"}</dd></div>
          <div><dt>局域网麦克风</dt><dd>{mic.lanAvailable ? "可用" : "未就绪"}</dd></div>
          {mic.directActive !== undefined && <div><dt>Wi‑Fi 直连</dt><dd>{mic.directActive ? "已开启" : "已停止"}</dd></div>}
          <div><dt>虚拟音频线</dt><dd>{hasCable ? "已发现常用虚拟端点" : "请确认所需驱动已安装"}</dd></div>
          <div><dt>手机权限</dt><dd>在手机确认开麦时检查</dd></div>
        </dl>
        <div className="actions">
          {mic.directActive && <button className="button" disabled={pending.has("direct.stop")} onClick={() =>
            void run({ type: "direct.stop" }).catch(() => {})}>{pending.has("direct.stop") ? "正在停止直连…" : "停止 Wi‑Fi 直连"}</button>}
          <button className="button" onClick={() => void run({ type: "open", target: "cable" }).catch(() => {})}><Cable size={16} />获取 VB-CABLE</button>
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
  const [pairMode, setPairMode] = useState<"media" | "microphone">();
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
  const row = rows.find(({ key }) => key === selected)
    ?? rows.find(({ media, peer }) => (media && media.id === snapshot?.a2dp.activeDeviceId) || (peer && peer.id === snapshot?.microphone.activePeerId))
    ?? rows[0];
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
  const micBusy = pending.has("mic.request") || pending.has("mic.stop") || pending.has("mic.mute") || pending.has("output.set");
  const currentMedia = snapshot.a2dp.devices.find(({ id }) => id === snapshot.a2dp.activeDeviceId);
  const selectedAlias = rename?.peer ? snapshot.settings.aliases[rename.peer.id] : undefined;
  const availableAliases = snapshot.a2dp.devices.filter(({ id }) =>
    id === selectedAlias || !Object.values(snapshot.settings.aliases).includes(id));
  function navigate(next: WorkspaceView, outputId?: string) {
    setOutputEffectsTargetId(outputId);
    setView(next);
  }
  return (
    <div className="app">
      <header className="app-header">
        <div className="brand"><span className="brand-mark"><AudioLines size={22} /></span><strong>BlueEar</strong></div>
        <div className="header-actions">
          <span className={allReady ? "service-status ready" : "service-status"}><span />{allReady ? "音频服务就绪"
            : usable ? "部分音频服务可用" : servicesStarting ? "正在启动" : "音频服务不可用"}</span>
          <button className="button" disabled={pending.has("refresh")} onClick={() => void run({ type: "refresh" }).catch(() => {})} aria-label="重新检测设备" title="重新检测设备"><RefreshCw size={16} /></button>
        </div>
      </header>
      <div className="shell">
        <DeviceNav rows={rows} selected={row?.key} snapshot={snapshot} view={view} select={(key) => {
          setSelected(key); setView("devices");
        }} onAdd={() => setPairMode("microphone")} navigate={navigate} />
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
              <Playback row={row} snapshot={snapshot} run={run} busy={mediaBusy} applyingEffect={pending.has("outputEffects.apply")}
                onConfigureOutput={(outputId) => navigate("outputEffects", outputId)} onSwitch={setSwitchTarget} onAdd={() => {
                if (row.peer && availableAliases.length) { setAliasOnly(true); setRename(row); }
                else setPairMode("media");
              }} />
              <Microphone row={row} snapshot={snapshot} run={run} busy={micBusy} onAdd={() => setPairMode("microphone")} onGuide={setGuidePeer} />
            </div> : <div className="empty">
              <span className="empty-icon"><RadioTower size={34} /></span>
              <h1>连接一台设备</h1>
              <p>接收蓝牙媒体，或把安卓手机用作 Windows 麦克风。</p>
              <button className="button primary" onClick={() => setPairMode("microphone")}><Plus size={17} />添加设备</button>
              {!usable && !servicesStarting && <button className="text-button" onClick={() => setView("diagnostics")}>查看音频服务诊断</button>}
            </div>}
        </main>
      </div>
      {pairMode && <PairDialog snapshot={snapshot} run={run} close={() => setPairMode(undefined)} initialMode={pairMode} />}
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
            setGuidePeer(undefined); setPairMode("microphone");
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
