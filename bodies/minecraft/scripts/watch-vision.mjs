#!/usr/bin/env node
// An operator can see the exact Body stream without publishing the viewer port.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const [machine = "default", body = "minecraft"] = process.argv.slice(2);
const prefix = "/" + randomBytes(24).toString("hex") + "/";
const nonce = randomBytes(16).toString("hex");
let next = 0;
let busy = false;

async function capture() {
  const dir = await mkdtemp(join(tmpdir(), "body-eye-"));
  try {
    const { stdout } = await run(
      "om",
      [
        "-m",
        machine,
        "embodied",
        "body",
        "sense",
        body,
        "--json",
        "--media",
        "--stream",
        "pov_first_person",
        "--out",
        dir,
      ],
      { timeout: 18_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const frame = JSON.parse(stdout).frames?.[0];
    const files = await readdir(dir);
    if (frame?.stream_id !== "pov_first_person" || files.length !== 1) throw Error("No frame");
    const jpeg = await readFile(join(dir, files[0]));
    if (jpeg[0] !== 255 || jpeg[1] !== 216) throw Error("Invalid JPEG");
    return { jpeg, time: Number(frame.timestamp_ms) || Date.now() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Minecraft · 第一视角</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#101513;color:#e9f2ec;font:15px system-ui,sans-serif}
main{max-width:1150px;margin:5vh auto;padding:0 4vw}h1{font-size:24px;letter-spacing:-.03em}
figure{background:#1c2521;aspect-ratio:16/9;margin:16px 0;border:1px solid #31443a;display:grid;place-items:center}
img{width:100%;height:100%;object-fit:contain}img:not([src]){display:none}
nav,header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
button{background:#27372f;color:inherit;border:0;border-radius:7px;padding:10px 18px;font:inherit;cursor:pointer}
button:first-child{background:#abebbe;color:#122519;font-weight:600}button:hover{filter:brightness(1.15)}
time,small{color:#acc0b5}small{display:block;margin-top:18px}output{color:#b3ebcc}
</style><main><header><h1>Minecraft · 第一视角</h1><output id="status">准备就绪</output></header>
<figure><img alt="最近一次从角色眼睛看到的世界"><span id="empty">点「看一眼」获取当前画面</span></figure>
<nav><div><button id="once">看一眼</button> <button id="toggle">连续观察</button></div><time></time></nav>
<small>只读观察，不会改变角色朝向。每次刷新都通过本机 om 请求一张图片，图片沿用 OMS 的存储策略。切到后台会暂停。</small>
</main><script nonce="${nonce}">
const el = s => document.querySelector(s);
let live = false, pending = false, url, timer;
function mode(on) {
  live = on; clearTimeout(timer);
  el('#toggle').textContent = live ? '暂停' : '连续观察';
  if (on) update(); else el('#status').textContent = '已暂停';
}
async function update() {
  if (pending || document.hidden) return;
  pending = true; clearTimeout(timer);
  el('#status').textContent = '正在取景…';
  try {
    const r = await fetch('frame',{method:'POST',headers:{'X-Eye':'1'},cache:'no-store'});
    if (!r.ok) throw Error(r.status === 429 ? '等待下一次刷新' : '暂无新画面，请确认角色已上线');
    const previous = url;
    url = URL.createObjectURL(await r.blob());
    el('img').src = url; el('#empty').hidden = true;
    if (previous) URL.revokeObjectURL(previous);
    el('time').textContent = '最近画面  ' + new Date(Number(r.headers.get('X-Time'))).toLocaleTimeString();
    el('#status').textContent = live ? '连续观察中' : '单帧';
  } catch (e) { el('#status').textContent = e.message; }
  finally { pending = false; if (live) timer = setTimeout(update,3000); }
}
el('#toggle').onclick = () => mode(!live);
el('#once').onclick = update;
document.onvisibilitychange = () => { if (document.hidden) mode(false); };
</script></html>`;

const server = createServer(async (req, res) => {
  const host = "127.0.0.1:" + server.address().port;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'",
  );
  if (req.headers.host === host && req.url === prefix && req.method === "GET")
    return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  if (
    req.headers.host !== host ||
    req.headers.origin !== "http://" + host ||
    req.method !== "POST" ||
    req.url !== prefix + "frame" ||
    req.headers["x-eye"] !== "1"
  )
    return res.writeHead(404).end();
  if (busy || Date.now() < next) return res.writeHead(429).end();
  busy = true;
  next = Date.now() + 1500;
  try {
    const { jpeg, time } = await capture();
    res.writeHead(200, { "Content-Type": "image/jpeg", "X-Time": time }).end(jpeg);
  } catch {
    res.writeHead(503).end();
  } finally {
    busy = false;
  }
});
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port + prefix));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
