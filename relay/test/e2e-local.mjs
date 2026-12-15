// Local E2E smoke test for the TailRemote relay gateway.
// Usage: node e2e-local.mjs <url> [seconds] [screenshot.png]
// Launches Chrome headless (hardware ANGLE), opens the viewer URL, waits and
// reports video element state, connection overlay text and console errors.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const basicAuth = process.env.BASIC_AUTH || '';
const [url, waitArg = '12', shotPath = ''] = process.argv.slice(2);
if (!url) {
  console.error('usage: node e2e-local.mjs <url> [seconds] [screenshot.png]');
  process.exit(1);
}

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-tr-'));
const args = [
  '--headless=new',
  '--disable-gpu-sandbox',
  '--hide-scrollbars',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-extensions',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=0',
  `--user-data-dir=${udd}`,
  '--window-size=1280,720',
  'about:blank',
];
const proc = spawn(chrome, args, { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPort() {
  const file = path.join(udd, 'DevToolsActivePort');
  for (let i = 0; i < 300; i++) {
    try {
      const port = Number(fs.readFileSync(file, 'utf8').split(/\r?\n/)[0]);
      if (port > 0) return port;
    } catch {}
    await sleep(100);
  }
  throw new Error('DevToolsActivePort not found');
}

let ws;
let nextId = 0;
const pending = new Map();
const events = [];
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { exception: r.exceptionDetails.text || JSON.stringify(r.exceptionDetails) };
  return r.result?.value;
}

try {
  const port = await waitForPort();
  let page;
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page');
      if (page) break;
    } catch {}
    await sleep(100);
  }
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      events.push(`console.${m.params.type}: ${text}`);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      events.push(`exception: ${d.text} ${d.exception?.description || ''}`);
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params.entry;
      if (e.level === 'error' || e.level === 'warning') events.push(`log.${e.level}: ${e.text} ${e.url || ''}`);
    }
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  if (basicAuth) {
    await send('Network.setExtraHTTPHeaders', {
      headers: { Authorization: 'Basic ' + Buffer.from(basicAuth).toString('base64') },
    });
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });

  const waitMs = Number(waitArg) * 1000;
  const start = Date.now();
  let last = null;
  while (Date.now() - start < waitMs) {
    await sleep(500);
    last = await evaluate(`(() => {
      const v = document.querySelector('video');
      const texts = [...document.querySelectorAll('body *')].filter(el => el.children.length === 0 && el.textContent && el.textContent.trim() && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden').map(el => el.textContent.trim()).filter(t => t.length < 140).slice(0, 40);
      const overlays = [...document.querySelectorAll('[class*=connection],[id*=connect],[id*=overlay],[id*=stage]')].map(el => ({id: el.id, cls: el.className, hidden: el.hidden, display: getComputedStyle(el).display, text: (el.textContent||'').trim().slice(0,200)}));
      let sample = null;
      if (v && v.videoWidth > 0 && v.readyState >= 2) {
        try {
          const c = window.__trTestCanvas || (window.__trTestCanvas = document.createElement('canvas'));
          c.width = 160; c.height = 90;
          const x = c.getContext('2d', { willReadFrequently: true });
          x.drawImage(v, 0, 0, c.width, c.height);
          const d = x.getImageData(0, 0, c.width, c.height).data;
          let sum = 0, max = 0, lit = 0;
          for (let i = 0; i < d.length; i += 4) {
            const l = (d[i] + d[i+1] + d[i+2]) / 3;
            sum += l; if (l > max) max = l; if (l > 12) lit++;
          }
          sample = { avg: +(sum / (d.length / 4)).toFixed(1), max: Math.round(max), litPct: +(lit / (d.length / 4) * 100).toFixed(1) };
        } catch (e) { sample = { error: String(e) }; }
      }
      const video = v ? { readyState: v.readyState, paused: v.paused, ended: v.ended, w: v.videoWidth, h: v.videoHeight, t: +(v.currentTime || 0).toFixed(2), muted: v.muted, src: v.srcObject ? (v.srcObject.constructor.name + ' tracks=' + v.srcObject.getTracks().map(t=>t.kind+':'+t.readyState+':'+(t.label||'')).join(',')) : null, decoded: v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : null, sample } : null;
      return { title: document.title, href: location.href, bodyClass: document.body.className, video, overlays, texts };
    })()`);
    if (last?.video?.readyState >= 2 && last.video.w > 0 && last.video.t > 0.8 && (last.video.decoded || 0) >= 5 && (last.video.sample?.max || 0) > 20) break;
  }
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(JSON.stringify({ elapsed, state: last, events: events.slice(-30) }, null, 2));
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('saved', shotPath, fs.statSync(shotPath).size, 'bytes');
  }
} catch (e) {
  console.error('ERROR', e);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  await sleep(500);
  try { fs.rmSync(udd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
