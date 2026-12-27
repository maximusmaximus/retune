// Zero-dependency headless Chrome/Edge E2E smoke test for the retune Web Studio (docs/).
// Uses Node 24 built-in http, fs, child_process, and WebSocket over Chrome DevTools Protocol.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = path.join(repoRoot, "docs");
const outDir = process.env.RETUNE_SMOKE_OUT || path.join(repoRoot, ".retune-smoke");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

function findBrowser() {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
        ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = path.join(docsDir, rel);
      if (!filePath.startsWith(docsDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function waitForJson(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {
      // Wait for browser remote debugging endpoint.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else {
        this.events.push(msg);
      }
    });
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result ? res.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

async function run() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log("[smoke_e2e] No Chrome/Chromium/Edge binary found; skipping browser smoke test.");
    return;
  }
  const { server, url } = await startStaticServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "retune-cdp-"));
  const debugPort = 9222 + Math.floor(Math.random() * 600);
  const proc = spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "--window-size=1440,960",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  let client = null;
  try {
    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === "page") || targets[0];
    assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, "No CDP page target found");

    client = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await client.open();
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await client.send("Page.navigate", { url });

    // Wait up to 10s for ES module bootstrap to populate presets (prevents slow-VM race).
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const count = await client.eval(`document.querySelectorAll(".preset-chip").length`).catch(() => 0);
      if (count >= 8) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    // Check title, core initial state, and no control clipping inside dial panel.
    const initial = await client.eval(`({
      title: document.title,
      dialFreq: document.getElementById("dialFreq")?.textContent,
      dialState: document.getElementById("dialState")?.textContent,
      presets: document.querySelectorAll(".preset-chip").length,
      canvasW: document.getElementById("spectrumCanvas")?.width || 0,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      selectFits: (() => {
        const panel = document.querySelector(".dial-panel")?.getBoundingClientRect();
        const sel = document.getElementById("modeSelect")?.getBoundingClientRect();
        return Boolean(panel && sel && sel.right <= panel.right + 0.5);
      })(),
    })`);
    assert.match(initial.title, /retune/i);
    assert.equal(initial.dialFreq, "432");
    assert.equal(initial.dialState, "ON");
    assert.ok(initial.presets >= 8, `expected >= 8 presets, got ${initial.presets}`);
    assert.ok(initial.canvasW > 0, "spectrum canvas failed to size");
    assert.equal(initial.overflowX, false, "unexpected horizontal overflow on desktop");
    assert.equal(initial.selectFits, true, "Engine select overflows .dial-panel");

    // Capture desktop screenshot before mutating state.
    if (process.env.RETUNE_SAVE_SCREENSHOTS === "1") {
      fs.mkdirSync(outDir, { recursive: true });
      const shot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.writeFileSync(path.join(outDir, "desktop.png"), Buffer.from(shot.data, "base64"));
    }

    // Exercise dial toggle ON -> OFF -> ON.
    await client.eval(`document.getElementById("dialBtn").click()`);
    assert.equal(await client.eval(`document.getElementById("dialState").textContent`), "OFF");
    await client.eval(`document.getElementById("dialBtn").click()`);
    assert.equal(await client.eval(`document.getElementById("dialState").textContent`), "ON");

    // Exercise + / - stepper, preset chip, and A4 <-> C4 anchor switch.
    await client.eval(`document.getElementById("stepUpBtn").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    assert.equal(await client.eval(`document.getElementById("dialFreq").textContent`), "433");
    await client.eval(`document.getElementById("stepUpBtn").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);

    await client.eval(`document.querySelector('.preset-chip[data-a4="415"]').click()`);
    assert.equal(await client.eval(`document.getElementById("dialFreq").textContent`), "415");

    await client.eval(`document.getElementById("anchorC4Btn").click()`);
    const c4Text = await client.eval(`document.getElementById("readoutLine").textContent`);
    assert.match(c4Text, /^C4 = /);
    await client.eval(`document.getElementById("anchorA4Btn").click()`);

    // Exercise Routing controls, Visualizer modes (Overlay/Split/Delta), Resource profiles & Download Center links.
    const apkHref = await client.eval(`document.querySelector('a[data-asset="retune-android.apk"]')?.getAttribute("href") || ""`);
    const exeHref = await client.eval(`document.querySelector('a[data-asset="retune-windows-x64.exe"]')?.getAttribute("href") || ""`);
    const appImageHref = await client.eval(`document.querySelector('a[data-asset="retune-x86_64.AppImage"]')?.getAttribute("href") || ""`);
    assert.match(apkHref, /retune-android\.apk$/);
    assert.match(exeHref, /retune-windows-x64\.exe$/);
    assert.match(appImageHref, /retune-x86_64\.AppImage$/);
    const hasBackendBadge = await client.eval(`Boolean(document.getElementById("renderBackendBadge"))`);
    assert.equal(hasBackendBadge, true);

    await client.eval(`document.querySelector('.view-btn[data-view="split"]').click()`);
    assert.equal(await client.eval(`document.querySelector('.view-btn[data-view="split"]').classList.contains("is-active")`), true);
    await client.eval(`document.querySelector('.view-btn[data-view="delta"]').click()`);
    assert.equal(await client.eval(`document.querySelector('.view-btn[data-view="delta"]').classList.contains("is-active")`), true);
    await client.eval(`document.querySelector('.view-btn[data-view="overlay"]').click()`);

    await client.eval(`document.querySelector('.profile-btn[data-profile="studio"]').click()`);
    assert.equal(await client.eval(`document.getElementById("resFftSelect").value`), "8192");
    assert.match(await client.eval(`document.getElementById("routeEngineMeta").textContent`), /FFT 8192/);
    await client.eval(`document.querySelector('.profile-btn[data-profile="eco"]').click()`);
    assert.equal(await client.eval(`document.getElementById("resFftSelect").value`), "1024");
    await client.eval(`document.querySelector('.profile-btn[data-profile="balanced"]').click()`);

    // Wait briefly for initial async device enumeration if needed, then verify routing dropdown.
    const routeCount = await client.eval(`document.getElementById("routeInputSelect")?.options.length || 0`);
    assert.ok(routeCount >= 3, `expected >= 3 routing input options, got ${routeCount}`);

    // Exercise Settings panel, OS tabs (incl. Android), Fullscreen toggle, and ABX guess scoring.
    await client.eval(`document.getElementById("settingsBtn").click()`);
    assert.equal(await client.eval(`document.getElementById("settingsPanel").hidden`), false);

    await client.eval(`document.querySelector('.os-tab[data-os="linux"]').click()`);
    assert.equal(await client.eval(`document.querySelector('.os-panel[data-os="linux"]').hidden`), false);
    await client.eval(`document.querySelector('.os-tab[data-os="android"]').click()`);
    assert.equal(await client.eval(`document.querySelector('.os-panel[data-os="android"]').hidden`), false);

    await client.eval(`document.getElementById("abxGuessA").click()`);
    assert.equal(await client.eval(`document.getElementById("abxScore").textContent.endsWith("/ 1")`), true);

    await client.eval(`document.getElementById("fullscreenBtn").click()`);
    assert.equal(await client.eval(`document.getElementById("studioGrid").classList.contains("is-fullscreen")`), true);
    await client.eval(`document.getElementById("fullscreenBtn").click()`);

    // Reset to 432 Hz via 'R' shortcut and check mobile viewport overflow.
    await client.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))`);
    assert.equal(await client.eval(`document.getElementById("dialFreq").textContent`), "432");

    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 250));
    const mobileOverflow = await client.eval(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    assert.equal(mobileOverflow, false, "unexpected horizontal overflow on 390px mobile viewport");

    if (process.env.RETUNE_SAVE_SCREENSHOTS === "1") {
      const mshot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      fs.writeFileSync(path.join(outDir, "mobile.png"), Buffer.from(mshot.data, "base64"));
    }

    // Check zero runtime JS exceptions or console errors.
    const runtimeErrors = client.events.filter(
      (e) => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params?.type === "error")
    );
    assert.equal(runtimeErrors.length, 0, `Browser runtime/console errors: ${JSON.stringify(runtimeErrors)}`);

    console.log("[smoke_e2e] PASS — desktop + mobile UI, controls, shortcuts, presets, ABX, and zero console errors.");
  } finally {
    if (client) client.close();
    proc.kill();
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock timing.
    }
  }
}

run().catch((err) => {
  console.error("[smoke_e2e] FAIL:", err);
  process.exit(1);
});
