export type Transport = "bluetooth" | "lan";
export type PairingTransport = Transport | "direct";
export type BridgeRole = "a2dp" | "microphone";
export type BridgeState = "starting" | "ready" | "offline";

export interface EffectProfile {
  enabled: boolean;
  gainDb: number;
  bands: number[];
  reverb?: number;
  spatial?: number;
}

export const EFFECT_FREQUENCIES = [100, 300, 1000, 3000, 10000] as const;
export const DEFAULT_EFFECT_PROFILE: EffectProfile = {
  enabled: false,
  gainDb: 0,
  bands: EFFECT_FREQUENCIES.map(() => 0),
  reverb: 0,
  spatial: 0,
};

export const OUTPUT_EFFECTS_SETUP_BLOCK = [
  "# BEGIN BLUEEAR OUTPUT EFFECTS",
  "Device: all",
  "Include: BlueEar-managed.txt",
  "# END BLUEEAR OUTPUT EFFECTS",
].join("\n");

export interface Device {
  id: string;
  name: string;
}

export interface CableEndpoint extends Device {
  direction: "playback" | "recording";
  state: "active" | "disabled" | "not-present" | "unplugged";
  isDefault: boolean;
  managed: boolean;
}

export interface CableStatus {
  installed: boolean;
  endpoints: CableEndpoint[];
}

export interface CableSnapshot extends CableStatus {
  inUse: boolean;
  removalBlock?: string;
}

export interface PlaybackBoostSnapshot {
  inputs: (Device & { group: string })[];
  outputs: Device[];
  sourceId: string | null;
  activeSourceId: string | null;
  outputId: string | null;
  gainDb: number;
  active: boolean;
  error?: string;
}

export interface OutputEffectsSnapshot {
  provider: string;
  state: "unavailable" | "setup-required" | "ready";
  outputs: Array<Device & {
    state: "ready" | "setup-required" | "enhancements-disabled";
    gainDb: number;
  }>;
  error?: string | null;
}

export interface A2dpSnapshot {
  revision?: number;
  devices: Device[];
  activeDeviceId: string | null;
  failedDeviceId?: string | null;
  state: "idle" | "connecting" | "connected" | "failed";
  windowsPlayback?: Array<{
    sessionName: string;
    sourceName: string | null;
    outputId: string;
    outputName: string;
  }>;
  systemOutputId?: string | null;
  systemOutputName?: string | null;
  sessionOutputId?: string | null;
  connection?: {
    protocol: "A2DP";
    connectedAt: string;
    deviceAddress?: string | null;
    output?: (Device & {
      mixFormat?: {
        sampleRate: number;
        channels: number;
        bitsPerSample: number;
        encoding: "pcm" | "float" | "unknown";
        bytesPerSecond: number;
      } | null;
    }) | null;
  } | null;
  cable?: CableStatus;
  boost?: PlaybackBoostSnapshot;
  outputEffects?: OutputEffectsSnapshot;
  error?: string;
}

export interface Peer extends Device {
  transport: Transport;
  direct?: boolean;
  connected: boolean;
  connectedAt?: string | null;
  roundTripTimeMs?: number | null;
}

export interface MicrophoneSnapshot {
  peers: Peer[];
  state: "idle" | "requesting" | "live" | "muted" | "failed";
  activePeerId: string | null;
  muted: boolean;
  level: number;
  outputId: string | null;
  outputs: Device[];
  monitor?: {
    outputs: Device[];
    outputId: string | null;
    active: boolean;
    error?: string | null;
  };
  stream?: {
    codec: "Opus";
    sampleRate: number;
    channels: number;
    packetDurationMs: number;
    payloadBitrateBps: number | null;
    framedBitrateBps: number | null;
    packetsPerSecond: number | null;
    windowSeconds: number | null;
  } | null;
  bluetoothAvailable: boolean;
  lanAvailable: boolean;
  directActive?: boolean;
  pairing?: PairingProgress | null;
  addresses?: NetworkAddress[];
  error?: string;
}

export interface DesktopSettings {
  aliases: Record<string, string>;
  names: Record<string, string>;
  preferredTransport: PairingTransport;
  closeToTray: boolean;
  effects?: { playback: EffectProfile; microphone: EffectProfile };
}

export interface NetworkAddress {
  name: string;
  address: string;
}

export interface DesktopSnapshot {
  version: string;
  windowsRelease: string;
  bridges: Record<BridgeRole, BridgeState>;
  a2dp: A2dpSnapshot;
  microphone: MicrophoneSnapshot;
  cable?: CableSnapshot;
  settings: DesktopSettings;
  addresses: NetworkAddress[];
}

export interface Pairing {
  qr: string;
  expiresAt: string;
  transport: Transport;
  pairingId?: string;
}

export interface PairingProgress {
  id: string;
  stage: "waiting" | "authenticating" | "connected" | "failed";
  failure?: "handshake" | "host-stopped" | "expired" | null;
  peerId?: string | null;
}

export type Command =
  | { type: "refresh" }
  | { type: "effects.set"; role: BridgeRole; profile: EffectProfile }
  | { type: "a2dp.connect"; deviceId: string }
  | { type: "a2dp.disconnect" }
  | { type: "a2dp.boost.start"; sourceId: string; outputId: string; gainDb: number }
  | { type: "a2dp.boost.gain"; gainDb: number }
  | { type: "a2dp.boost.stop" }
  | { type: "outputEffects.apply"; outputId: string; gainDb: number }
  | { type: "outputEffects.copySetup" }
  | { type: "outputEffects.openSelector" }
  | { type: "cable.install" }
  | { type: "cable.uninstall" }
  | { type: "mic.request"; peerId: string }
  | { type: "mic.mute"; muted: boolean }
  | { type: "mic.stop" }
  | { type: "peer.remove"; peerId: string }
  | { type: "output.set"; id: string | null }
  | { type: "monitor.set"; id: string | null }
  | { type: "pair.create"; transport: PairingTransport; listenAddress?: string }
  | { type: "direct.stop" }
  | { type: "alias.set"; peerId: string; deviceId: string | null }
  | { type: "device.rename"; id: string; name: string }
  | { type: "preferences.set"; preferredTransport?: PairingTransport; closeToTray?: boolean }
  | { type: "open"; target: "bluetooth" | "sound" | "cable" | "apo" }
  | { type: "diagnostics.export" };

export type CommandResult<T extends Command> =
  T extends { type: "pair.create" } ? Pairing :
  T extends { type: "cable.install" | "cable.uninstall" } ? { message: string } :
  T extends { type: "diagnostics.export" } ? boolean : undefined;

export interface BlueEarApi {
  getSnapshot(): Promise<DesktopSnapshot>;
  command<T extends Command>(command: T): Promise<CommandResult<T>>;
  subscribe(listener: (snapshot: DesktopSnapshot) => void): () => void;
}

declare global {
  interface Window {
    blueear: BlueEarApi;
  }
}

export const channels = {
  getSnapshot: "blueear:get-snapshot",
  command: "blueear:command",
  snapshot: "blueear:snapshot",
} as const;
