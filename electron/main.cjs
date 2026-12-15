const { app, BrowserWindow, dialog, shell } = require("electron");
const { fork } = require("node:child_process");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

let mainWindow = null;
let backend = null;
let backendPort = null;
let shuttingDown = false;

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(start).catch(showFatalError);

  app.on("window-all-closed", () => {
    if (!shuttingDown) app.quit();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    shuttingDown = true;
    event.preventDefault();
    void stopBackend().finally(() => app.quit());
  });
}

async function start() {
  createWindow();
  try {
    const port = await findFreePort();
    backendPort = port;
    startBackend(port);
    await waitForBackend(port);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  } catch (error) {
    showFatalError(error);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Codex GUI",
    backgroundColor: "#0f1115",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });

  if (backendPort) {
    mainWindow.loadURL(`http://127.0.0.1:${backendPort}/`).catch(showFatalError);
  } else {
    mainWindow
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml())}`)
      .catch(() => {});
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function loadingHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Codex GUI</title>
<style>
  html,body{margin:0;height:100%;background:#0f1115;color:#e6e8eb;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  main{height:100%;display:grid;place-items:center;text-align:center}
  .dot{display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:#7aa2f7;animation:pulse 1s infinite alternate}
  @keyframes pulse{from{opacity:.3}to{opacity:1}}
</style></head>
<body><main><div><span class="dot"></span>正在启动 Codex GUI…</div></main></body></html>`;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
}

function desktopPath() {
  const home = os.homedir();
  const preferred = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set([...preferred, ...(process.env.PATH || "").split(path.delimiter)])]
    .filter(Boolean)
    .join(path.delimiter);
}

function startBackend(port) {
  const serverEntry = path.join(app.getAppPath(), "dist-server", "index.mjs");

  backend = fork(serverEntry, [], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      PORT: String(port),
      HOST: "127.0.0.1",
      PATH: desktopPath(),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  backend.stdout?.on("data", (chunk) => process.stdout.write(`[backend] ${chunk}`));
  backend.stderr?.on("data", (chunk) => process.stderr.write(`[backend] ${chunk}`));
  backend.once("exit", (code, signal) => {
    if (shuttingDown || !mainWindow || mainWindow.isDestroyed()) return;
    showFatalError(new Error(`后端服务已退出（${signal || code}）。`));
  });
}

async function waitForBackend(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (backend && (backend.exitCode !== null || backend.signalCode !== null)) {
      throw new Error(`后端服务启动失败（${backend.signalCode || backend.exitCode}）。`);
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_000);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
          signal: controller.signal,
        });
        if (response.ok) return;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // The backend may still be starting.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error("后端服务启动超时。");
}

function stopBackend() {
  if (!backend || backend.exitCode !== null || backend.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        backend.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish();
    }, 3_000);

    backend.once("exit", finish);
    try {
      backend.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

function showFatalError(error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(error);

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Codex GUI</title>
<style>
  html,body{margin:0;height:100%;background:#0f1115;color:#e6e8eb;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  main{height:100%;display:grid;place-items:center;padding:32px;text-align:center}
  code{display:block;margin-top:16px;padding:12px 16px;border-radius:8px;background:#1b1e24;color:#ff9e9e;text-align:left}
</style></head>
<body><main><div><h1>启动失败</h1><p>Codex GUI 没能启动后端服务。</p><code>${escapeHtml(message)}</code></div></main></body></html>`;

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch(() => dialog.showErrorBox("Codex GUI 启动失败", message));
  } else {
    dialog.showErrorBox("Codex GUI 启动失败", message);
  }
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
