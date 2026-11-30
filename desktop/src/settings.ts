import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_EFFECT_PROFILE, EFFECT_FREQUENCIES, type DesktopSettings, type EffectProfile } from "./shared";

export const defaults: DesktopSettings = {
  aliases: {},
  names: {},
  preferredTransport: "direct",
  closeToTray: true,
};

function strings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "string"));
}

export function readEffectProfile(value: unknown): EffectProfile | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { enabled, gainDb, bands, reverb = 0, spatial = 0 } = value as Partial<EffectProfile>;
  const validGain = (gain: unknown): gain is number =>
    typeof gain === "number" && Number.isFinite(gain) && gain >= -12 && gain <= 12;
  const validAmount = (amount: unknown): boolean =>
    typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && amount <= 100;
  if (typeof enabled !== "boolean" || !validGain(gainDb) || !Array.isArray(bands) ||
      bands.length !== EFFECT_FREQUENCIES.length || ![...bands].every(validGain) ||
      !validAmount(reverb) || !validAmount(spatial)) return undefined;
  return { enabled, gainDb, bands: [...bands], reverb, spatial };
}

export function readSettings(path: string): DesktopSettings {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (parsed.schema !== 1) return { ...defaults };
    const effects = parsed.effects as Partial<NonNullable<DesktopSettings["effects"]>> | undefined;
    return {
      aliases: strings(parsed.aliases),
      names: strings(parsed.names),
      preferredTransport: parsed.preferredTransport === "lan" || parsed.preferredTransport === "direct"
        ? parsed.preferredTransport : "bluetooth",
      closeToTray: parsed.closeToTray !== false,
      effects: {
        playback: readEffectProfile(effects?.playback) ?? DEFAULT_EFFECT_PROFILE,
        microphone: readEffectProfile(effects?.microphone) ?? DEFAULT_EFFECT_PROFILE,
      },
    };
  } catch {
    return { ...defaults };
  }
}

export function saveSettings(path: string, settings: DesktopSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + ".new";
  writeFileSync(temporary, JSON.stringify({ schema: 1, ...settings }, null, 2) + "\n", "utf8");
  renameSync(temporary, path);
}
