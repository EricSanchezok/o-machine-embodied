#!/usr/bin/env node
/**
 * Silky 30 FPS CFR 1x Real-Time Showcase Recorder for `@omachine/body-minecraft`.
 *
 * Captures the live 3D viewer via Chrome CDP `Page.startScreencast` with a drift-compensated
 * wall-clock accumulator so recorded clips maintain exact 1.000x real-time pacing at 30 FPS.
 * Injects a minimalist frosted-glass English HUD (live chat, plain-English action & vitals,
 * and automatic top-right "O-Machine's View" VLM picture-in-picture card) and exposes an
 * HTTP clip/camera controller on `127.0.0.1:<port>`.
 *
 * Usage:
 *   node record_showcase.mjs [--viewer http://127.0.0.1:3009] [--port 3099] [--fps 30]
 *                            [--hud-file /tmp/om-mc-demo/hud_state.json] [--camera first_person]
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../package.json", import.meta.url));
const WebSocket = require("ws");

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const VIEWER_BASE = getArg("--viewer", process.env.VIEWER_BASE || "http://127.0.0.1:3009");
const INITIAL_CAMERA = getArg("--camera", process.env.INITIAL_CAMERA || "first_person");
const HUD_STATE_FILE = getArg("--hud-file", process.env.HUD_STATE_FILE || "/tmp/om-mc-demo/hud_state.json");
const CONTROL_PORT = Number(getArg("--port", process.env.RECORDER_HTTP_PORT || "3099"));
const CDP_PORT = Number(getArg("--cdp-port", process.env.CDP_PORT || "9238"));
const FPS = Number(getArg("--fps", process.env.FPS || "30"));
const CLIENT_ID = "demo_director";

const DEFAULT_CHROME_BINS = [
  getArg("--chrome-bin", process.env.CHROME_BIN || ""),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const CHROME_BIN = DEFAULT_CHROME_BINS.find((p) => existsSync(p)) || DEFAULT_CHROME_BINS[0];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHttp(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry
    }
    await sleep(300);
  }
  return false;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl, { maxPayload: 50 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) {
          fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

const CLEAN_HUD_INIT_JS = `
(() => {
  if (document.getElementById('om-demo-hud')) return;
  const style = document.createElement('style');
  style.textContent = \`
    #om-demo-hud {
      position: fixed; inset: 0; pointer-events: none; z-index: 99999;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif;
      color: #f8fafc;
      -webkit-font-smoothing: antialiased;
    }
    .om-top-pill {
      position: absolute; top: 18px; left: 20px;
      display: inline-flex; align-items: center; gap: 10px;
      background: rgba(10, 15, 28, 0.62);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 999px;
      padding: 7px 14px;
      box-shadow: 0 6px 24px rgba(0,0,0,0.28);
    }
    .om-live-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #34d399; box-shadow: 0 0 8px #34d399;
    }
    .om-brand { font-size: 13.5px; font-weight: 700; letter-spacing: 0.2px; color: #ffffff; }
    .om-sep { color: rgba(255,255,255,0.28); font-size: 13px; }
    .om-scene { font-size: 13px; font-weight: 500; color: #e2e8f0; }
    .om-tag {
      font-size: 11px; font-weight: 600; letter-spacing: 0.3px;
      padding: 2px 8px; border-radius: 999px;
      background: rgba(255,255,255,0.10); color: #cbd5e1;
    }
    .om-tag.speed { background: rgba(56, 189, 248, 0.20); color: #7dd3fc; }

    .om-pip {
      position: absolute; top: 18px; right: 20px;
      width: 344px;
      background: rgba(10, 15, 28, 0.80);
      backdrop-filter: blur(12px);
      border: 1.5px solid rgba(56, 189, 248, 0.55);
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 12px 32px rgba(0,0,0,0.45);
      opacity: 0; transform: translateY(-10px) scale(0.97);
      transition: opacity 0.35s ease, transform 0.35s ease;
    }
    .om-pip.visible { opacity: 1; transform: translateY(0) scale(1); }
    .om-pip-hdr {
      display: flex; align-items: center; justify-content: space-between;
      padding: 6px 11px; font-size: 11.5px; font-weight: 600;
      background: rgba(15, 23, 42, 0.92); color: #7dd3fc;
      letter-spacing: 0.2px;
    }
    .om-pip-eye { display: inline-flex; align-items: center; gap: 6px; }
    .om-pip-img { display: block; width: 344px; height: 194px; object-fit: contain; background: #070b14; }

    @keyframes omChatIn {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .om-chat {
      position: absolute; bottom: 20px; left: 20px;
      width: 560px;
      display: flex; flex-direction: column; gap: 5px;
      opacity: 0; transition: opacity 0.28s ease;
    }
    .om-chat.has-msgs { opacity: 1; }
    .om-chat-line {
      background: rgba(10, 14, 24, 0.62);
      backdrop-filter: blur(8px);
      border-left: 3px solid rgba(148, 163, 184, 0.45);
      border-radius: 0 8px 8px 0;
      padding: 6px 11px;
      font-size: 13.5px; line-height: 1.38;
      color: #f1f5f9;
      text-shadow: 0 1px 2px rgba(0,0,0,0.7);
      box-shadow: 0 2px 10px rgba(0,0,0,0.22);
      animation: omChatIn 0.36s cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .om-chat-line.eric { border-left-color: #38bdf8; }
    .om-chat-line.bot { border-left-color: #fbbf24; }
    .om-chat-line.adv { border-left-color: #34d399; color: #a7f3d0; }
    .om-user { font-weight: 700; margin-right: 6px; }
    .om-user.eric { color: #7dd3fc; }
    .om-user.bot { color: #fcd34d; }

    .om-status-card {
      position: absolute; bottom: 20px; right: 20px;
      min-width: 260px; max-width: 360px;
      background: rgba(10, 15, 28, 0.64);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      padding: 10px 14px;
      box-shadow: 0 6px 24px rgba(0,0,0,0.28);
    }
    .om-act-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .om-act-left { display: flex; align-items: center; gap: 8px; }
    .om-act-dot { width: 9px; height: 9px; border-radius: 50%; background: #38bdf8; flex-shrink: 0; }
    .om-act-dot.combat { background: #ef4444; box-shadow: 0 0 8px #ef4444; }
    .om-act-dot.social { background: #c084fc; box-shadow: 0 0 8px #c084fc; }
    .om-act-dot.work { background: #34d399; box-shadow: 0 0 8px #34d399; }
    .om-act-dot.build { background: #fbbf24; box-shadow: 0 0 8px #fbbf24; }
    .om-act-dot.stop { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
    .om-act-label { font-size: 14px; font-weight: 600; color: #ffffff; }
    .om-vitals-row {
      margin-top: 6px; padding-top: 6px;
      border-top: 1px solid rgba(255,255,255,0.09);
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      font-size: 12px; color: #cbd5e1;
    }
    .om-hp { color: #fda4af; font-weight: 600; }
    .om-food { color: #fcd34d; font-weight: 600; }
    .om-gear { color: #94a3b8; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .om-crosshair {
      position: absolute; left: 50%; top: 50%; width: 14px; height: 14px;
      transform: translate(-50%, -50%); opacity: 0; transition: opacity 0.25s ease;
    }
    .om-crosshair.show { opacity: 0.68; }
    .om-crosshair::before, .om-crosshair::after {
      content: ""; position: absolute; background: rgba(255,255,255,0.9);
      box-shadow: 0 0 2px rgba(0,0,0,0.6);
    }
    .om-crosshair::before { left: 6px; top: 0; width: 2px; height: 14px; }
    .om-crosshair::after { left: 0; top: 6px; width: 14px; height: 2px; }
  \`;
  document.head.appendChild(style);

  const el = document.createElement('div');
  el.id = 'om-demo-hud';
  el.innerHTML = \`
    <div class="om-crosshair" id="om-xhair"></div>
    <div class="om-top-pill">
      <span class="om-live-dot"></span>
      <span class="om-brand">O-Machine</span>
      <span class="om-sep">·</span>
      <span class="om-scene" id="om-scene-title">Minecraft Companion</span>
      <span class="om-tag" id="om-cam-tag">First-Person</span>
      <span class="om-tag speed">1× Real-Time</span>
    </div>
    <div class="om-pip" id="om-pip">
      <div class="om-pip-hdr">
        <span class="om-pip-eye"><span>👁</span><span id="om-pip-label">O-Machine's View</span></span>
        <span>Live Vision</span>
      </div>
      <img class="om-pip-img" id="om-pip-img" alt="Vision Frame" />
    </div>
    <div class="om-chat" id="om-chat"></div>
    <div class="om-status-card">
      <div class="om-act-row">
        <div class="om-act-left">
          <span class="om-act-dot" id="om-act-dot"></span>
          <span class="om-act-label" id="om-act-label">Ready</span>
        </div>
      </div>
      <div class="om-vitals-row">
        <span><span class="om-hp" id="om-hp">♥ 20/20</span> &nbsp; <span class="om-food" id="om-food">🍗 20/20</span></span>
        <span class="om-gear" id="om-gear"></span>
      </div>
    </div>
  \`;
  document.body.appendChild(el);

  window.__omLastPipSeq = 0;
  window.__omPipHideTimer = null;
  window.__omLastSceneTitle = '';
  window.__omUpdateHud = function(d) {
    if (!d) return;
    if (d.sceneTitle && window.__omLastSceneTitle && d.sceneTitle !== window.__omLastSceneTitle) {
      const pip = document.getElementById('om-pip');
      if (pip) pip.className = 'om-pip';
      if (window.__omPipHideTimer) clearTimeout(window.__omPipHideTimer);
    }
    if (d.sceneTitle) window.__omLastSceneTitle = d.sceneTitle;

    const st = document.getElementById('om-scene-title');
    if (st && d.sceneTitle) st.textContent = d.sceneTitle;
    const ct = document.getElementById('om-cam-tag');
    if (ct && d.cameraLabel) ct.textContent = d.cameraLabel;
    const xh = document.getElementById('om-xhair');
    if (xh) xh.className = 'om-crosshair' + (d.showCrosshair ? ' show' : '');

    const al = document.getElementById('om-act-label');
    if (al && d.actionLabel) al.textContent = d.actionLabel;
    const ad = document.getElementById('om-act-dot');
    if (ad) ad.className = 'om-act-dot ' + (d.actionKind || '');
    const hp = document.getElementById('om-hp');
    if (hp && d.hp != null) hp.textContent = '♥ ' + d.hp + '/20';
    const fd = document.getElementById('om-food');
    if (fd && d.food != null) fd.textContent = '🍗 ' + d.food + '/20';
    const gr = document.getElementById('om-gear');
    if (gr) gr.textContent = d.gearSummary || '';

    const chatEl = document.getElementById('om-chat');
    if (chatEl && Array.isArray(d.chatLines)) {
      const visible = d.chatLines.slice(-5);
      if (visible.length === 0) {
        chatEl.className = 'om-chat';
        chatEl.innerHTML = '';
      } else {
        chatEl.className = 'om-chat has-msgs';
        const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
        const nextKeys = visible.map((m, idx) => String(m.ts || idx) + ':' + m.user + ':' + String(m.text).slice(0, 24));
        const nextSet = new Set(nextKeys);
        // Remove stale lines that scrolled out or were cleared on scene change.
        Array.from(chatEl.children).forEach(function(node) {
          if (!nextSet.has(node.getAttribute('data-chat-key'))) {
            chatEl.removeChild(node);
          }
        });
        // Append only brand-new messages so each bubble slides in organically with zero flicker!
        const existingKeys = new Set(Array.from(chatEl.children).map((n) => n.getAttribute('data-chat-key')));
        visible.forEach(function(m, idx) {
          const key = nextKeys[idx];
          if (existingKeys.has(key)) return;
          const div = document.createElement('div');
          div.setAttribute('data-chat-key', key);
          if (m.kind === 'adv') {
            div.className = 'om-chat-line adv';
            div.innerHTML = '★ ' + esc(m.text);
          } else {
            const cls = m.user === 'OMachineBot' ? 'bot' : 'eric';
            div.className = 'om-chat-line ' + cls;
            div.innerHTML = '<span class="om-user ' + cls + '">' + esc(m.user) + ':</span>' + esc(m.text);
          }
          chatEl.appendChild(div);
        });
      }
    }

    if (d.visionPip && d.visionPip.seq && d.visionPip.seq !== window.__omLastPipSeq && d.visionPip.dataUrl) {
      window.__omLastPipSeq = d.visionPip.seq;
      const pip = document.getElementById('om-pip');
      const img = document.getElementById('om-pip-img');
      const lbl = document.getElementById('om-pip-label');
      if (pip && img && lbl) {
        img.src = d.visionPip.dataUrl;
        lbl.textContent = d.visionPip.label || "O-Machine's View";
        pip.className = 'om-pip visible';
        if (window.__omPipHideTimer) clearTimeout(window.__omPipHideTimer);
        window.__omPipHideTimer = setTimeout(function() {
          pip.className = 'om-pip';
        }, 7000);
      }
    }
  };
})();
`;

async function main() {
  const viewerUrl = `${VIEWER_BASE}/?camera=${encodeURIComponent(INITIAL_CAMERA)}&clientId=${encodeURIComponent(CLIENT_ID)}`;
  console.error(`[showcase-rec] Waiting for viewer at ${VIEWER_BASE}...`);
  const ok = await waitForHttp(`${VIEWER_BASE}/api/atmosphere.json`, 90_000);
  if (!ok) throw new Error("Viewer not reachable");

  const chromeUserData = path.join(os.tmpdir(), `om-chrome-showcase-${Date.now()}`);
  const chrome = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${chromeUserData}`,
      "--window-size=1280,720",
      "--hide-scrollbars",
      viewerUrl,
    ],
    { stdio: "ignore" },
  );

  const cdpReady = await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`, 20_000);
  if (!cdpReady) throw new Error("Chrome CDP not reachable");

  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget) throw new Error("No Chrome page target");

  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await sleep(2_400);
  await cdp.send("Runtime.evaluate", { expression: CLEAN_HUD_INIT_JS });

  let latestJpegBuf = null;
  let screencastFrames = 0;

  cdp.on("Page.screencastFrame", (params) => {
    latestJpegBuf = Buffer.from(params.data, "base64");
    screencastFrames += 1;
    void cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
  });

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 86,
    maxWidth: 1280,
    maxHeight: 720,
    everyNthFrame: 1,
  });

  const hudTimer = setInterval(() => {
    if (!existsSync(HUD_STATE_FILE)) return;
    try {
      const raw = readFileSync(HUD_STATE_FILE, "utf8");
      const hud = JSON.parse(raw);
      void cdp
        .send("Runtime.evaluate", {
          expression: `window.__omUpdateHud && window.__omUpdateHud(${JSON.stringify(hud)});`,
        })
        .catch(() => {});
    } catch {
      // ignore transient partial write
    }
  }, 160);

  let activeFfmpeg = null;
  let activeClipPath = null;
  let activeClipFrames = 0;
  let activeClipStartedMs = 0;
  let nextFrameTargetMs = 0;
  const frameStepMs = 1000 / FPS;

  // Drift-compensated 30 FPS CFR wall-clock accumulator: 1.000 real second == 30.00 video frames!
  const frameTimer = setInterval(() => {
    if (!activeFfmpeg || !activeFfmpeg.stdin.writable || !latestJpegBuf) return;
    const now = performance.now();
    if (nextFrameTargetMs === 0) nextFrameTargetMs = now;
    let emitted = 0;
    while (now >= nextFrameTargetMs && emitted < 3) {
      activeFfmpeg.stdin.write(latestJpegBuf);
      activeClipFrames += 1;
      nextFrameTargetMs += frameStepMs;
      emitted += 1;
    }
    if (now - nextFrameTargetMs > 250) {
      nextFrameTargetMs = now;
    }
  }, 8);

  async function stopActiveClip() {
    if (!activeFfmpeg) return null;
    const proc = activeFfmpeg;
    const clipPath = activeClipPath;
    const frames = activeClipFrames;
    const elapsedSec = Number(((Date.now() - activeClipStartedMs) / 1000).toFixed(2));
    activeFfmpeg = null;
    activeClipPath = null;
    activeClipFrames = 0;
    nextFrameTargetMs = 0;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      proc.once("close", resolve);
      setTimeout(resolve, 14_000);
    });
    console.error(`[showcase-rec] Saved 1x clip ${clipPath} (${frames} frames, ${elapsedSec}s @ ${FPS} FPS)`);
    return { clipPath, frames, elapsedSec };
  }

  function startClip(outFile) {
    mkdirSync(path.dirname(outFile), { recursive: true });
    const ff = spawn(
      "ffmpeg",
      [
        "-y",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-framerate",
        String(FPS),
        "-i",
        "-",
        "-vf",
        "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        outFile,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    activeFfmpeg = ff;
    activeClipPath = outFile;
    activeClipFrames = 0;
    activeClipStartedMs = Date.now();
    nextFrameTargetMs = performance.now();
    console.error(`[showcase-rec] Recording 1x clip (${FPS} FPS CFR) -> ${outFile}`);
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "GET" && req.url === "/status") {
        return send(200, {
          ok: true,
          fps: FPS,
          screencastFrames,
          recording: Boolean(activeFfmpeg),
          activeClipPath,
          activeClipFrames,
        });
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

      if (req.method === "POST" && req.url === "/start-clip") {
        await stopActiveClip();
        startClip(String(body.outFile));
        return send(200, { ok: true, outFile: body.outFile });
      }
      if (req.method === "POST" && req.url === "/stop-clip") {
        const info = await stopActiveClip();
        return send(200, { ok: true, ...(info ?? {}) });
      }
      if (req.method === "POST" && req.url === "/snapshot") {
        if (!latestJpegBuf) return send(503, { ok: false, error: "no frame yet" });
        const out = String(body.outFile);
        mkdirSync(path.dirname(out), { recursive: true });
        writeFileSync(out, latestJpegBuf);
        return send(200, { ok: true, outFile: out, bytes: latestJpegBuf.byteLength });
      }
      if (req.method === "POST" && req.url === "/camera") {
        const r = await fetch(`${VIEWER_BASE}/api/camera-mode`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId: CLIENT_ID,
            mode: body.mode,
            orbitCenter: body.orbitCenter ?? null,
            orbitRadius: body.orbitRadius,
            orbitHeight: body.orbitHeight,
            orbitOmega: body.orbitOmega,
            orbitStartAngle: body.orbitStartAngle,
            followYaw: body.followYaw,
            followDistance: body.followDistance,
            followHeight: body.followHeight,
          }),
        });
        const data = await r.json();
        return send(200, data);
      }
      send(404, { error: "not found" });
    } catch (err) {
      send(500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(CONTROL_PORT, "127.0.0.1", () => {
    console.error(`[showcase-rec] Ready on http://127.0.0.1:${CONTROL_PORT} (${FPS} FPS 1x CFR)`);
  });

  const shutdown = async () => {
    clearInterval(hudTimer);
    clearInterval(frameTimer);
    await stopActiveClip();
    server.close();
    cdp.close();
    try {
      chrome.kill("SIGTERM");
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main().catch((err) => {
  console.error("[showcase-rec] Fatal:", err);
  process.exit(1);
});
