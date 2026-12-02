const { app, BrowserWindow, dialog, protocol, session } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");

const scheme = "starseeker";
const appHost = "app";
const appUrl = `${scheme}://${appHost}/`;
const root = path.dirname(process.execPath);
const run = path.join(root, "run");
const logs = path.join(root, "logs");
const temp = path.join(root, "temp");
const portFile = path.join(run, "server.port");
const tokenFile = path.join(run, "server.token");
const token = randomBytes(32).toString("hex");
const tokenHeader = "X-StarSeeker-Desktop-Token";
let backend;
let backendExit;
let window;
let closing = false;
let ownsInstance = false;

protocol.registerSchemesAsPrivileged([
  { scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

function preparePaths() {
  const paths = {
    userData: path.join(root, "profile"),
    sessionData: path.join(root, "profile", "session"),
    crashDumps: path.join(logs, "crash"),
    temp,
  };
  for (const [name, target] of Object.entries(paths)) {
    mkdirSync(target, { recursive: true });
    app.setPath(name, target);
  }
  mkdirSync(run, { recursive: true });
  app.setAppLogsPath(logs);
  process.env.TEMP = temp;
  process.env.TMP = temp;
}

function logError(error) {
  try {
    appendFileSync(path.join(logs, "desktop.log"), `${new Date().toISOString()} ${error.stack ?? error}\n`);
  } catch {
    // 安装目录不可写时，启动错误由弹窗提示。
  }
}

function launchBackend() {
  const frontend = path.join(__dirname, "frontend");
  const executable = path.join(__dirname, "backend", "StarSeekerServer.exe");
  rmSync(portFile, { force: true });
  writeFileSync(tokenFile, token, "utf8");
  const log = openSync(path.join(logs, "server.log"), "a");
  try {
    backend = spawn(executable, [
      "--root", root, "--frontend", frontend, "--port-file", portFile, "--token-file", tokenFile,
    ], { cwd: root, windowsHide: true, stdio: ["pipe", log, log], env: { ...process.env, PYTHONUTF8: "1" } });
  } finally {
    closeSync(log);
  }
  backend.stdin.on("error", () => {});
  backendExit = new Promise((resolve) => {
    backend.once("error", (error) => { logError(error); resolve(); });
    backend.once("close", resolve);
  });
  return backend;
}

const localConnection = new http.Agent({ keepAlive: true, proxyEnv: {} });

function localRequest(url, { method = "GET", contentType, body, signal }) {
  const headers = { [tokenHeader]: token };
  if (contentType) headers["Content-Type"] = contentType;
  if (body) headers["Content-Length"] = body.byteLength;
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, signal, agent: localConnection }, (response) => {
      const status = response.statusCode;
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (name === "connection" || name === "keep-alive" || name === "transfer-encoding") continue;
        if (typeof value === "string") responseHeaders.set(name, value);
      }
      if (method === "HEAD" || [204, 205, 304].includes(status)) {
        response.resume();
        resolve(new Response(null, { status, headers: responseHeaders }));
      } else {
        resolve(new Response(Readable.toWeb(response), { status, headers: responseHeaders }));
      }
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function waitForBackend(child) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (!closing && Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null) break;
    try {
      const port = Number(readFileSync(portFile, "utf8"));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("行情服务返回了无效端口");
      const baseUrl = `http://127.0.0.1:${port}`;
      const response = await localRequest(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok && (await response.json()).status === "ok") return baseUrl;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error("本地行情服务未能启动，请查看 logs/server.log。", { cause: lastError });
}

function registerAppProtocol(baseUrl) {
  protocol.handle(scheme, async (request) => {
    const url = new URL(request.url);
    if (url.host !== appHost || !["GET", "HEAD", "POST", "PUT", "DELETE"].includes(request.method)) {
      return new Response(null, { status: 403 });
    }
    let result;
    try {
      result = await localRequest(`${baseUrl}${url.pathname}${url.search}`, {
        method: request.method, contentType: request.headers.get("content-type"),
        body: request.body ? Buffer.from(await request.arrayBuffer()) : undefined,
        signal: request.signal,
      });
    } catch (error) {
      if (!request.signal.aborted) logError(error);
      return Response.json({ detail: "本地行情服务不可用。" }, { status: 503 });
    }
    const responseHeaders = new Headers(result.headers);
    responseHeaders.set("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    return new Response(result.body, { status: result.status, headers: responseHeaders });
  });
}

async function openWindow() {
  const baseUrl = await waitForBackend(launchBackend());
  if (closing) return;
  registerAppProtocol(baseUrl);
  const desktopSession = session.defaultSession;
  await desktopSession.setProxy({ mode: "direct" });
  desktopSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  desktopSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({
    title: "觅星量化",
    width: 1360,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: "#15171b",
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(appUrl)) event.preventDefault();
  });
  window.webContents.on("render-process-gone", (_event, details) => logError(new Error(`界面进程退出：${details.reason}`)));
  window.once("ready-to-show", () => window?.show());
  window.on("closed", () => { window = null; });
  await window.loadURL(appUrl);
}

app.on("window-all-closed", () => app.quit());
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => event.preventDefault());
});
app.on("second-instance", () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});
app.on("before-quit", (event) => {
  if (closing || !ownsInstance) return;
  event.preventDefault();
  closing = true;
  void (async () => {
    try {
      localConnection.destroy();
      if (backend?.exitCode === null) {
        backend.stdin.end();
        const stopped = await Promise.race([backendExit.then(() => true), delay(15_000, false, { ref: false })]);
        if (!stopped) {
          backend.kill();
          await Promise.race([backendExit, delay(3000, undefined, { ref: false })]);
        }
      }
      rmSync(portFile, { force: true });
      rmSync(tokenFile, { force: true });
    } catch (error) {
      logError(error);
    } finally {
      app.quit();
    }
  })();
});

try {
  preparePaths();
  ownsInstance = app.requestSingleInstanceLock();
  if (ownsInstance) {
    app.whenReady().then(openWindow).catch((error) => {
      if (closing) return;
      logError(error);
      dialog.showErrorBox("觅星量化启动失败", error.message);
      app.quit();
    });
  } else {
    app.quit();
  }
} catch (error) {
  logError(error);
  dialog.showErrorBox("觅星量化启动失败", `请将 App 放在有写入权限的目录后再启动。\n\n${error.message}`);
  app.quit();
}
