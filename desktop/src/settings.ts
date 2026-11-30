import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DesktopSettings } from "./shared";

export const defaults: DesktopSettings = {
  aliases: {},
  names: {},
  preferredTransport: "bluetooth",
  closeToTray: true,
};

function strings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "string"));
}

export function readSettings(path: string): DesktopSettings {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (parsed.schema !== 1) return { ...defaults };
    return {
      aliases: strings(parsed.aliases),
      names: strings(parsed.names),
      preferredTransport: parsed.preferredTransport === "lan" ? "lan" : "bluetooth",
      closeToTray: parsed.closeToTray !== false,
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
