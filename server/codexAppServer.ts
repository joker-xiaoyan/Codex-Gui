import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface CodexAppServerExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface CodexAppServerHandlers {
  onNotification: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (method: string, params: Record<string, unknown>) => unknown;
  onExit?: (info: CodexAppServerExitInfo) => void;
}

export interface CodexAppServerOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  handlers: CodexAppServerHandlers;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function killProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (!child.pid) {
    return;
  }
  try {
    if (process.platform === "win32") {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process has already exited.
    }
  }
}

export class CodexAppServerSession {
  readonly ready: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly handlers: CodexAppServerHandlers;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private intentionallyClosed = false;

  constructor(options: CodexAppServerOptions) {
    this.handlers = options.handlers;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.child = spawn(options.executable, ["app-server", ...(options.args ?? [])], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        this.handleLine(line);
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-8_000);
    });

    this.child.stdin.on("error", () => undefined);

    this.child.once("error", (error) => {
      this.failPending(new Error(`无法启动 Codex CLI：${error.message}`));
      this.handleExit(null, null);
    });
    this.child.once("close", (code, signal) => {
      if (this.stdoutBuffer.trim()) {
        this.handleLine(this.stdoutBuffer);
        this.stdoutBuffer = "";
      }
      this.handleExit(code, signal);
    });

    this.ready = this.initialize();
    this.ready.catch(() => undefined);
  }

  get isClosed() {
    return this.closed;
  }

  get stderr() {
    return this.stderrTail;
  }

  private async initialize() {
    await this.request(
      "initialize",
      {
        clientInfo: { name: "codex-gui", title: "Codex GUI", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      this.requestTimeoutMs,
    );
    this.notify("initialized");
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.closed || this.child.killed) {
      return Promise.reject(new Error("Codex app-server 已退出。"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server 请求超时（${method}）。`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    this.write(params === undefined ? { method } : { method, params });
  }

  close() {
    if (this.intentionallyClosed) {
      return;
    }
    this.intentionallyClosed = true;
    this.closed = true;
    this.failPending(new Error("Codex app-server 已关闭。"));
    killProcessTree(this.child, "SIGTERM");
    const child = this.child;
    setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          killProcessTree(child, "SIGKILL");
        }
      } catch {
        // Already exited.
      }
    }, 1_500).unref();
  }

  private write(message: Record<string, unknown>) {
    if (this.intentionallyClosed) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The exit handler will surface the failure.
    }
  }

  private handleLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (message.id !== undefined) {
      if (typeof message.method === "string") {
        const id = message.id;
        const method = message.method;
        const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
        let result: unknown;
        try {
          result = this.handlers.onServerRequest?.(method, params);
        } catch (error) {
          this.write({ id, error: { code: -32601, message: errorMessage(error) } });
          return;
        }
        if (result && typeof (result as Promise<unknown>).then === "function") {
          void (result as Promise<unknown>)
            .then((resolved) => this.write({ id, result: resolved ?? {} }))
            .catch((error: unknown) => this.write({ id, error: { code: -32601, message: errorMessage(error) } }));
        } else {
          this.write({ id, result: result ?? {} });
        }
        return;
      }

      if (typeof message.id === "number") {
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          const errorRecord = message.error as Record<string, unknown>;
          pending.reject(new Error(typeof errorRecord.message === "string" ? errorRecord.message : JSON.stringify(errorRecord)));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }

    if (typeof message.method === "string") {
      const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
      try {
        this.handlers.onNotification(message.method, params);
      } catch {
        // Keep the protocol reader alive even if a consumer throws.
      }
    }
  }

  private failPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.closed && this.intentionallyClosed) {
      return;
    }
    const wasClosed = this.closed;
    this.closed = true;
    this.failPending(new Error("Codex app-server 已退出。"));
    if (wasClosed) {
      return;
    }
    if (!this.intentionallyClosed) {
      this.handlers.onExit?.({
        code,
        signal,
        stderr: this.stderrTail,
      });
    }
  }
}
