export type Transport = "bluetooth" | "lan";
export type PairingTransport = Transport | "direct";
export type BridgeRole = "a2dp" | "microphone";
export type BridgeState = "starting" | "ready" | "offline";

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
  state: "idle" | "connecting" | "connected" | "failed";
  systemOutputId?: string | null;
  systemOutputName?: string | null;
  boost?: PlaybackBoostSnapshot;
  outputEffects?: OutputEffectsSnapshot;
  error?: string;
}

export interface Peer extends Device {
  transport: Transport;
  connected: boolean;
}

export interface MicrophoneSnapshot {
  peers: Peer[];
  state: "idle" | "requesting" | "live" | "muted" | "failed";
  activePeerId: string | null;
  muted: boolean;
  level: number;
  outputId: string | null;
  outputs: Device[];
  bluetoothAvailable: boolean;
  lanAvailable: boolean;
  directActive?: boolean;
  addresses?: NetworkAddress[];
  error?: string;
}

export interface DesktopSettings {
  aliases: Record<string, string>;
  names: Record<string, string>;
  preferredTransport: Transport;
  closeToTray: boolean;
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
  settings: DesktopSettings;
  addresses: NetworkAddress[];
}

export interface Pairing {
  qr: string;
  expiresAt: string;
  transport: Transport;
}

export type Command =
  | { type: "refresh" }
  | { type: "a2dp.connect"; deviceId: string }
  | { type: "a2dp.disconnect" }
  | { type: "a2dp.boost.start"; sourceId: string; outputId: string; gainDb: number }
  | { type: "a2dp.boost.gain"; gainDb: number }
  | { type: "a2dp.boost.stop" }
  | { type: "outputEffects.apply"; outputId: string; gainDb: number }
  | { type: "outputEffects.copySetup" }
  | { type: "mic.request"; peerId: string }
  | { type: "mic.mute"; muted: boolean }
  | { type: "mic.stop" }
  | { type: "peer.remove"; peerId: string }
  | { type: "output.set"; id: string }
  | { type: "pair.create"; transport: PairingTransport; listenAddress?: string }
  | { type: "direct.stop" }
  | { type: "alias.set"; peerId: string; deviceId: string | null }
  | { type: "device.rename"; id: string; name: string }
  | { type: "preferences.set"; preferredTransport?: Transport; closeToTray?: boolean }
  | { type: "open"; target: "bluetooth" | "sound" | "cable" }
  | { type: "diagnostics.export" };

export type CommandResult<T extends Command> =
  T extends { type: "pair.create" } ? Pairing :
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
