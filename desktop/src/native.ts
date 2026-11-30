import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { BridgeRole, BridgeState } from "./shared";

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class NativeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

interface BridgeCallbacks {
  executable(): string | undefined;
  onState(state: BridgeState): void;
  onSnapshot(payload: unknown): void;
  onDiagnostic(code: string): void;
}

export class NativeBridge {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, Pending>();
  private retry?: NodeJS.Timeout;
  private startedAt = 0;
  private restartCount = 0;
  private stopping = false;

  constructor(readonly role: BridgeRole, private readonly callbacks: BridgeCallbacks) {}

  start(manual = false): void {
    if (this.stopping || this.child) return;
    clearTimeout(this.retry);
    if (manual) this.restartCount = 0;
    const executable = this.callbacks.executable();
    if (!executable) {
      this.callbacks.onDiagnostic("native_missing");
      this.callbacks.onState("offline");
      return;
    }

    this.callbacks.onState("starting");
    this.startedAt = Date.now();
    const child = spawn(executable, [`--${this.role}`], {
      windowsHide: true,
      env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    this.child = child;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.handleLine(child, line));
    child.stdin.on("error", () => this.callbacks.onDiagnostic("native_stdin_error"));
    child.stderr.once("data", () => this.callbacks.onDiagnostic("native_stderr"));
    child.stderr.resume();
    child.on("error", () => this.callbacks.onDiagnostic("native_spawn_error"));
    child.on("close", (code) => {
      lines.close();
      if (this.child !== child) return;
      this.child = undefined;
      this.rejectAll();
      this.callbacks.onState("offline");
      if (this.stopping) return;
      this.callbacks.onDiagnostic(`native_exit_${code ?? "unknown"}`);
      if (Date.now() - this.startedAt > 30_000) this.restartCount = 0;
      if (this.restartCount < 3) {
        this.restartCount += 1;
        this.retry = setTimeout(() => this.start(), 800 * this.restartCount);
      }
    });
    child.on("spawn", () => {
      void this.request("status").then(
        (payload) => {
          if (this.child !== child) return;
          this.callbacks.onSnapshot(payload);
          this.callbacks.onState("ready");
        },
        () => {
          if (this.child !== child || this.stopping) return;
          this.callbacks.onDiagnostic("native_startup_error");
          child.kill();
        },
      );
    });
  }

  request<T = unknown>(method: string, params: object = {}): Promise<T> {
    const child = this.child;
    if (!child?.stdin.writable || this.stopping) {
      return Promise.reject(new NativeError("bridge_offline", "原生音频服务不可用，请重新检测。"));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const fail = (error: Error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new NativeError("request_timeout", "音频操作超时，请重新检测设备。")), 35_000);
      this.pending.set(id, { resolve: (result) => resolve(result as T), reject, timer });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n", "utf8", (error) => {
        if (error) fail(new NativeError("bridge_offline", "原生音频服务已断开。"));
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.retry);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill(), 1_500);
      const release = setTimeout(resolve, 2_500);
      child.once("close", () => {
        clearTimeout(kill);
        clearTimeout(release);
        resolve();
      });
      child.stdin.end();
    });
  }

  private handleLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.child !== child || !line) return;
    if (line.length > 1_048_576) {
      this.callbacks.onDiagnostic("native_line_too_large");
      return;
    }
    let message: Record<string, unknown> | null;
    try {
      message = JSON.parse(line);
    } catch {
      this.callbacks.onDiagnostic("native_invalid_json");
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.event === this.role) {
      this.callbacks.onSnapshot(message.data);
      return;
    }
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    const error = message.error as { code?: string; message?: string } | undefined;
    if (error) {
      pending.reject(new NativeError(
        typeof error.code === "string" ? error.code : "native_error",
        typeof error.message === "string" ? error.message : "音频操作失败。",
      ));
      return;
    }
    pending.resolve(message.result);
  }

  private rejectAll(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new NativeError("bridge_offline", "原生音频服务已断开。"));
    }
    this.pending.clear();
  }
}
