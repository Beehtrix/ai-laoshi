// 循页 R6 听讲收尾本机回环回归：
// 仅访问 127.0.0.1，仅用项目内默认演示资料与本机隔离测试音，不读仓外资料、不启用麦克风、不调用真实服务。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard, withReloadWait } from './smoke-test.mjs';
import { makeIsolatedToneWav } from '../tests/helpers/testTone.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');
const PROBE = process.argv.includes('--probe');
const OPENING = 'AI 合成语音，依据所选资料生成';
const TONE_SEC = 3.4;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logStep(label, value) {
  console.log(`[R6收尾${PROBE ? '改前' : ''}] ${label}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`);
}

function assertOrProbe(ok, message, data) {
  if (ok) return true;
  if (PROBE) {
    console.log(`[R6收尾改前·未通过] ${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`);
    return false;
  }
  throw new Error(`${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!base) continue;
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

async function startLocalServer() {
  const port = await getFreePort();
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('XUNYE_')) continue;
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOST: '127.0.0.1',
    PORT: String(port),
    XUNYE_LLM_API_KEY: '',
    XUNYE_LLM_BASE_URL: '',
    XUNYE_LLM_MODEL: '',
    XUNYE_ALLOW_SESSION_KEY: '0',
    XUNYE_AUDIO_API_KEY: '',
    XUNYE_AUDIO_BASE_URL: '',
    XUNYE_AUDIO_MODEL: '',
  });
  const proc = spawn(process.execPath, [SERVER_ENTRY], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let exited = false;
  proc.once('exit', () => {
    exited = true;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`本机服务提前退出：${stderr || stdout}`);
    try {
      const statusRes = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1500) });
      if (statusRes.ok) {
        const status = await statusRes.json();
        if (status.connected !== false || status.audioAvailable !== false) {
          throw new Error('上游生成或语音服务未被禁用，拒绝继续');
        }
        const homeRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(1500) });
        if (!homeRes.ok) throw new Error(`首页返回 ${homeRes.status}`);
        return {
          baseUrl,
          stop() {
            if (!exited) proc.kill();
          },
        };
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  proc.kill();
  throw new Error(`本机服务未就绪：${lastError?.message || stderr}`);
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener('error', onError);
        resolve();
      };
      const onError = () => reject(new Error('CDP 连接失败'));
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });
    const connection = new CdpConnection(ws);
    ws.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
      connection.handleMessage(JSON.parse(text));
    });
    return connection;
  }

  send(method, params = {}, sessionId) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, handler) {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  handleMessage(message) {
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(`${pending.method}: ${message.error.message || JSON.stringify(message.error)}`));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      const list = this.handlers.get(message.method) ?? [];
      for (const handler of list) {
        Promise.resolve(handler(message.params ?? {}, message.sessionId)).catch((err) => {
          this.handleError = err;
        });
      }
    }
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

async function waitForDebugger(port, hasExited, getStderr) {
  const deadline = Date.now() + 15000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (hasExited()) throw new Error(`浏览器提前退出：${getStderr()}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const data = await res.json();
        if (data && data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(120);
  }
  throw new Error(`浏览器调试端口未就绪：${lastError?.message || ''}`);
}

async function waitFor(description, check, timeout = 15000, interval = 80) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${description}${lastError ? `（${lastError.message}）` : ''}`);
}

function parseWavSummary(bytes) {
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('下载文件不是 WAV');
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  let channels = 1;
  let sampleRate = 8000;
  let bits = 16;
  let dataOffset = 0;
  const chunks = [];
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    chunks.push(id);
    if (id === 'fmt ' && offset + 24 <= bytes.length) {
      channels = bytes.readUInt16LE(offset + 10);
      sampleRate = bytes.readUInt32LE(offset + 12);
      byteRate = bytes.readUInt32LE(offset + 16);
      bits = bytes.readUInt16LE(offset + 22);
    }
    if (id === 'data') {
      dataSize = size;
      dataOffset = offset + 8;
    }
    offset += 8 + size + (size % 2);
  }
  const frameBytes = Math.max(1, channels * (bits / 8));
  const estimateHz = (fromSec, toSec) => {
    if (bits !== 16 || dataSize <= 0) return null;
    const totalFrames = Math.floor(dataSize / frameBytes);
    const start = Math.max(0, Math.min(totalFrames - 1, Math.floor(fromSec * sampleRate)));
    const end = Math.max(start + 1, Math.min(totalFrames, Math.floor(toSec * sampleRate)));
    let prevSign = 0;
    let crossings = 0;
    for (let frame = start; frame < end; frame += 1) {
      const value = bytes.readInt16LE(dataOffset + frame * frameBytes);
      const sign = value > 0 ? 1 : value < 0 ? -1 : 0;
      if (sign === 0) continue;
      if (prevSign !== 0 && sign !== prevSign) crossings += 1;
      prevSign = sign;
    }
    return (crossings / 2) / Math.max(0.001, (end - start) / sampleRate);
  };
  return {
    durationSec: byteRate > 0 ? dataSize / byteRate : 0,
    byteRate,
    dataSize,
    channels,
    sampleRate,
    bits,
    chunks,
    estimateOpenHz: estimateHz(0.4, 0.9),
    estimateLine0Hz: estimateHz(TONE_SEC + 0.4, TONE_SEC + 0.9),
  };
}

async function run() {
  if (!fs.existsSync(DIST_INDEX)) throw new Error('缺少 dist/index.html，请先执行 npm run build');
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r6-finish-'));
  const profileDir = path.join(tmpDir, 'profile');
  const downloadDir = path.join(tmpDir, 'downloads');
  await fsp.mkdir(profileDir, { recursive: true });
  await fsp.mkdir(downloadDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];

  try {
    const debugPort = await getFreePort();
    let chromeStderr = '';
    chromeProc = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-extensions',
        '--disable-client-side-phishing-detection',
        '--disable-domain-reliability',
        '--metrics-recording-only',
        '--mute-audio',
        '--hide-scrollbars',
        '--window-size=1440,620',
        `--remote-debugging-port=${debugPort}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${profileDir}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    chromeProc.stderr.on('data', (chunk) => {
      chromeStderr += chunk;
    });
    const wsUrl = await waitForDebugger(debugPort, () => chromeProc.exitCode !== null, () => chromeStderr);
    cdp = await CdpConnection.connect(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = withReloadWait((method, params) => cdp.send(method, params, sessionId));

    await send('Page.enable');
    await send('DOM.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    });

    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const details = params.exceptionDetails?.exception?.description;
      pageErrors.push(details || params.exceptionDetails?.text || '未知页面异常');
    });

    // 本机回环语音桩：每片约 3.4 秒隔离测试音；仅记录与回应本机同源接口
    const audioMock = {
      audioAvailable: true,
      requestNo: 0,
      failOpeningOnce: false,
      requests: [],
    };
    const fulfillLocal = async (params, responseCode, headers, bodyBuffer) => {
      try {
        await send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode,
          responseHeaders: headers,
          body: Buffer.from(bodyBuffer).toString('base64'),
        });
      } catch {
        // 页面取消请求时本地桩应答可能失败
      }
    };
    cdp.on('Fetch.requestPaused', async (params, sid) => {
      if (sid !== sessionId) return;
      const requestUrl = params.request?.url ?? '';
      let verdict;
      try {
        verdict = guard.check(requestUrl);
      } catch (err) {
        guard.violations.push({ url: requestUrl, reason: `guard_error:${err?.message || err}` });
        verdict = { allowed: false };
      }
      if (!verdict.allowed) {
        try {
          await send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
        } catch {
          // 违规已记录
        }
        return;
      }
      let pathname = '';
      try {
        pathname = new URL(requestUrl).pathname;
      } catch {
        pathname = '';
      }
      if (pathname === '/api/status' && (params.request.method || 'GET') === 'GET') {
        const payload = JSON.stringify({
          connected: false,
          budgetRemaining: 0,
          textAvailable: false,
          audioAvailable: audioMock.audioAvailable,
          text: { available: false },
          audio: { available: audioMock.audioAvailable },
        });
        await fulfillLocal(
          params,
          200,
          [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
          Buffer.from(payload, 'utf8'),
        );
        return;
      }
      if (pathname === '/api/audio/synthesize' && params.request.method === 'POST') {
        let body = {};
        try {
          body = JSON.parse(params.request.postData || '{}');
        } catch {
          body = {};
        }
        const text = typeof body?.text === 'string' ? body.text : '';
        const voice = typeof body?.voice === 'string' ? body.voice : '';
        const fail = audioMock.failOpeningOnce && text === OPENING;
        if (fail) audioMock.failOpeningOnce = false;
        if (fail) {
          audioMock.requests.push({ text, voice, failed: true, frequency: null, at: Date.now() });
          await fulfillLocal(
            params,
            503,
            [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
            Buffer.from(
              JSON.stringify({ error: 'synthesis_failed', message: '本地测试桩：开场合成失败' }),
              'utf8',
            ),
          );
          return;
        }
        audioMock.requestNo += 1;
        // 开场用 330Hz、正文用 520/560/600Hz 区分：下载后按 PCM 频率核对首段确为开场声明音轨
        const frequency = text === OPENING ? 330 : 520 + ((audioMock.requestNo % 3) * 40);
        audioMock.requests.push({ text, voice, failed: false, frequency, at: Date.now() });
        const bytes = makeIsolatedToneWav({
          durationSec: TONE_SEC,
          sampleRate: 8000,
          frequency,
          amplitude: 0.4,
        });
        await fulfillLocal(
          params,
          200,
          [
            { name: 'content-type', value: 'audio/wav' },
            { name: 'cache-control', value: 'no-store' },
          ],
          bytes,
        );
        return;
      }
      if (pathname === '/api/chat' || pathname === '/api/chat/stream') {
        await fulfillLocal(
          params,
          503,
          [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
          Buffer.from(JSON.stringify({ error: 'not_connected' }), 'utf8'),
        );
        return;
      }
      try {
        await send('Fetch.continueRequest', { requestId: params.requestId });
      } catch {
        // 忽略内部资源放行失败
      }
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        const description =
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || '未知页面异常';
        throw new Error(`页面求值失败：${description}`);
      }
      return res.result?.value;
    };

    const installHelpers = async () => {
      await evaluate(`(() => {
        if (window.__r6f) return true;
        const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        window.__r6f = {
          norm,
          visible,
          btn(label, scopeSel = 'body') {
            const root = document.querySelector(scopeSel);
            if (!root) return null;
            const list = Array.from(root.querySelectorAll('button, a, [role="button"]')).filter((el) => visible(el) && !el.disabled);
            return (
              list.find((el) => norm(el.textContent) === label) ||
              list.find((el) => norm(el.getAttribute('aria-label')) === label) ||
              list.find((el) => norm(el.textContent).includes(label)) ||
              null
            );
          },
          hitInfo(el) {
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const inside = x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
            const hit = inside ? document.elementFromPoint(x, y) : null;
            return {
              x, y,
              width: Math.round(r.width), height: Math.round(r.height),
              left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom),
              text: norm(el.textContent).slice(0, 60),
              disabled: Boolean(el.disabled),
              inViewport: r.top >= -1 && r.left >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
              hittable: Boolean(hit && (hit === el || el.contains(hit))),
              hitTag: hit ? hit.tagName : null,
              hitClass: hit && typeof hit.className === 'string' ? hit.className.slice(0, 100) : '',
            };
          },
        };
        return true;
      })()`);
    };

    const mouseClick = async (x, y, holdMs = 30) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
      });
      if (holdMs > 0) await sleep(holdMs);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
      });
    };

    const pressKey = async (key, code, vk, modifiers = 0) => {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers,
      });
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers,
      });
    };

    const pressTab = async (shift = false) => {
      if (shift) {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16,
        });
        await pressKey('Tab', 'Tab', 9, 8);
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16,
        });
      } else {
        await pressKey('Tab', 'Tab', 9);
      }
      await sleep(70);
    };

    const sendKeyDown = async (key, opts = {}) => {
      if (key === 'Enter') {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          text: '\r', unmodifiedText: '\r',
        });
        return;
      }
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
        text: ' ', unmodifiedText: ' ',
      });
    };
    const sendKeyUp = async (key) => {
      if (key === 'Enter') {
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        });
        return;
      }
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
      });
    };
    const keyboardActivate = async (key, sleepMs = 180) => {
      await sendKeyDown(key);
      await sendKeyUp(key);
      await sleep(sleepMs);
    };

    const findTarget = async (expr, label) => {
      let info = await evaluate(`(() => { const el = (${expr}); return el ? window.__r6f.hitInfo(el) : null; })()`);
      if (!info) throw new Error(`未找到目标：${label}`);
      if (!info.hittable || !info.inViewport) {
        await evaluate(`(() => {
          const el = (${expr});
          if (!el) return false;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const sc = el.closest('.tab-scroll');
          if (sc) {
            const scR = sc.getBoundingClientRect();
            const er = el.getBoundingClientRect();
            const bar = sc.querySelector('.lecture-audio-player')?.getBoundingClientRect();
            const controls = sc.querySelector('.lecture-controls')?.getBoundingClientRect();
            const topBound = Math.max(scR.top, bar ? Math.min(bar.bottom, scR.bottom) : scR.top);
            const botBound = Math.min(scR.bottom, controls && controls.height > 0 ? Math.max(controls.top, scR.top) : scR.bottom);
            if (botBound - topBound > er.height && (er.top < topBound || er.bottom > botBound)) {
              sc.scrollTop += er.top + er.height / 2 - (topBound + botBound) / 2;
            }
          }
          return true;
        })()`);
        await sleep(240);
        info = await evaluate(`(() => { const el = (${expr}); return el ? window.__r6f.hitInfo(el) : null; })()`);
      }
      return info;
    };

    const realClick = async (expr, label, opts = {}) => {
      const info = await findTarget(expr, label);
      const ok = info.hittable && info.inViewport && !info.disabled;
      assertOrProbe(ok, `真实命中失败：${label}`, info);
      if (!ok) return info;
      await mouseClick(info.x, info.y, opts.holdMs ?? 30);
      await sleep(opts.after ?? 170);
      return info;
    };

    const clickButton = async (label, scopeSel = 'body', opts = {}) =>
      await realClick(`window.__r6f.btn(${JSON.stringify(label)}, ${JSON.stringify(scopeSel)})`, label, opts);

    const clickPrimary = async (tag, after = 160) =>
      await realClick(`document.querySelector('.lecture-audio-controls .btn-primary')`, `播放主控件（${tag}）`, { after });

    const waitAppReady = async () => {
      await waitFor(
        '首页加载完成',
        async () =>
          await evaluate(`(() => {
            if (document.readyState !== 'complete') return false;
            if (!document.querySelector('.app') || document.querySelector('.app-loading')) return false;
            if (!document.querySelector('.topbar') || !document.querySelector('.left-panel') || !document.querySelector('.center-panel')) return false;
            if (document.querySelectorAll('.left-panel .doc-row').length < 4) return false;
            return true;
          })()`),
        30000,
        120,
      );
      await installHelpers();
      await sleep(320);
    };

    const snapshotPlayer = async () => await evaluate(`(() => {
      const lines = Array.from(document.querySelectorAll('.lecture-line'));
      const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
      const player = document.querySelector('.lecture-audio-player');
      const controls = document.querySelector('.lecture-controls');
      const audio = document.querySelector('.lecture-audio-element');
      const details = document.querySelector('.lecture-audio-details');
      const barR = player?.getBoundingClientRect();
      const ctrlR = controls?.getBoundingClientRect();
      const scR = sc?.getBoundingClientRect();
      const currentIndex = lines.findIndex((l) => l.classList.contains('is-current'));
      const followingIndex = lines.findIndex((l) => l.classList.contains('is-following'));
      const targetIndex = followingIndex >= 0 ? followingIndex : currentIndex;
      const line = targetIndex >= 0 ? lines[targetIndex] : null;
      const lr = line?.getBoundingClientRect();
      const bandTop = scR ? Math.max(scR.top, barR ? Math.min(barR.bottom, scR.bottom) : scR.top) : 0;
      const bandBottom = scR ? Math.min(scR.bottom, ctrlR && ctrlR.height > 0 ? Math.max(ctrlR.top, scR.top) : scR.bottom) : 0;
      const visTop = lr ? Math.max(lr.top, bandTop) : 0;
      const visBottom = lr ? Math.min(lr.bottom, bandBottom) : 0;
      const body = document.querySelector('.lecture-interject-body');
      const status = document.querySelector('.lecture-interject-status');
      const panel = document.querySelector('.lecture-interject');
      let branch = null;
      try {
        const id = panel?.getAttribute('data-interject-id');
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith('xunye:lecture-interject:')) {
            const parsed = JSON.parse(localStorage.getItem(k) || 'null');
            if (parsed && (!id || parsed.id === id)) branch = parsed;
          }
        }
      } catch {
        branch = null;
      }
      const openingMark = document.querySelector('.lecture-audio-opening-mark');
      const subtitle = document.querySelector('.lecture-audio-subtitle');
      const segEls = Array.from(document.querySelectorAll('.lecture-audio-seg'));
      return {
        lineCount: lines.length,
        currentIndex,
        followingIndex,
        lineRect: lr ? { top: Math.round(lr.top), bottom: Math.round(lr.bottom), height: Math.round(lr.height) } : null,
        bandTop: Math.round(bandTop),
        bandBottom: Math.round(bandBottom),
        visiblePx: Math.round(Math.max(0, visBottom - visTop)),
        fullyInBand: Boolean(lr && lr.top >= bandTop - 0.5 && lr.bottom <= bandBottom + 0.5),
        scrollTop: sc ? Math.round(sc.scrollTop) : null,
        scrollHeight: sc ? Math.round(sc.scrollHeight) : null,
        playerHeight: barR ? Math.round(barR.height) : null,
        playerTop: barR ? Math.round(barR.top) : null,
        playerBottom: barR ? Math.round(barR.bottom) : null,
        controlsTop: ctrlR ? Math.round(ctrlR.top) : null,
        detailsHidden: details ? details.hasAttribute('hidden') : null,
        audio: audio
          ? {
              paused: audio.paused,
              ended: audio.ended,
              time: Number(audio.currentTime.toFixed(3)),
              duration: Number.isFinite(audio.duration) ? Number(audio.duration.toFixed(2)) : null,
            }
          : null,
        waveHead: (document.querySelector('.lecture-audio-wave-head')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        activeOpening: player?.getAttribute('data-active-opening') === 'true',
        openingMark: openingMark ? (openingMark.textContent || '').replace(/\\s+/g, ' ').trim() : '',
        subtitleOpening: subtitle?.getAttribute('data-opening') === 'true',
        subtitleTag: ((subtitle?.querySelector('.tag')?.textContent) || '').replace(/\\s+/g, ' ').trim(),
        subtitleText: ((subtitle?.querySelector('.lecture-audio-subtitle-text')?.textContent) || '').replace(/\\s+/g, ' ').trim(),
        metaText: (document.querySelector('.lecture-audio-meta')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        primaryLabel: (document.querySelector('.lecture-audio-controls .btn-primary')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        readyCount: segEls.filter((s) => s.classList.contains('lecture-audio-seg--ready')).length,
        segCount: segEls.length,
        errorSegCount: segEls.filter((s) => s.classList.contains('lecture-audio-seg--error')).length,
        firstSegText: (segEls[0]?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        statusRow: (document.querySelector('.lecture-audio-status-row')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        hasReturnCurrent: Boolean(window.__r6f.btn('回当前句', '.lecture-audio-player')),
        followText: ((document.querySelector('.lecture-audio-player .lecture-follow-status')?.textContent || document.querySelector('.lecture-audio-status-row .lecture-follow-status')?.textContent || '')).replace(/\\s+/g, ' ').trim(),
        currentLineCount: lines.filter((l) => l.classList.contains('is-current')).length,
        rootOverflowX: document.documentElement.scrollWidth - innerWidth,
        rootOverflowY: document.documentElement.scrollHeight - innerHeight,
        branchCount: document.querySelectorAll('.lecture-interject').length,
        branchId: branch?.id ?? null,
        phase: branch?.phase ?? null,
        collapsed: branch?.collapsed ?? null,
        anchor: branch?.anchor ?? null,
        restore: branch?.restore ?? null,
        synthStatus: branch?.synth?.status ?? null,
        bodyHidden: body ? body.hasAttribute('hidden') : null,
        status: (status?.textContent || '').replace(/\\s+/g, ' ').trim(),
      };
    })()`);

    const readBranch = async () => await evaluate(`(() => {
      const panel = document.querySelector('.lecture-interject');
      const body = document.querySelector('.lecture-interject-body');
      const status = document.querySelector('.lecture-interject-status');
      let branch = null;
      try {
        const id = panel?.getAttribute('data-interject-id');
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith('xunye:lecture-interject:')) {
            const parsed = JSON.parse(localStorage.getItem(k) || 'null');
            if (parsed && (!id || parsed.id === id)) branch = parsed;
          }
        }
      } catch {
        branch = null;
      }
      const input = document.querySelector('.lecture-interject-input');
      const answer = document.querySelector('.lecture-interject-answer');
      return {
        id: panel?.getAttribute('data-interject-id') ?? null,
        bodyHidden: body ? body.hasAttribute('hidden') : null,
        status: (status?.textContent || '').replace(/\\s+/g, ' ').trim(),
        branch,
        inputFocused: Boolean(input && document.activeElement === input),
        inputValue: input?.value ?? '',
        answerText: (answer?.textContent || '').trim().slice(0, 200),
        citationCount: document.querySelectorAll('.lecture-interject-citation').length,
      };
    })()`);

    const waitBranchSaved = async (id) =>
      await waitFor(
        '支线快照落盘',
        async () => {
          const st = await readBranch();
          if (!st.branch || st.branch.id !== id) return null;
          return st.branch;
        },
        2500,
        40,
      );

    const waitAudioPlaying = async (tag, timeout = 6000) => {
      await waitFor(
        `合成语音播放中（${tag}）`,
        async () => {
          const st = await snapshotPlayer();
          return st.audio && st.audio.paused === false;
        },
        timeout,
        70,
      );
    };

    const setDetails = async (expanded, tag) => {
      const now = await snapshotPlayer();
      if (now.detailsHidden === !expanded) return now;
      await clickButton(expanded ? '展开详情' : '收起详情', '.lecture-audio-player', { after: 220 });
      return await waitFor(
        `${expanded ? '展开' : '收起'}详情（${tag}）`,
        async () => {
          const st = await snapshotPlayer();
          return st.detailsHidden === !expanded ? st : null;
        },
        2500,
        60,
      );
    };

    const openLecture = async (opts = {}) => {
      const before = await snapshotPlayer().catch(() => null);
      if (!before || !(await evaluate(`Boolean(document.querySelector('.lecture-page'))`))) {
        if (!await evaluate(`document.querySelector('[data-experiments]').open`)) {
          await realClick(`document.querySelector('[data-experiments] > summary')`, '更多 · 实验', { after: 160 });
        }
        await realClick(
          `document.querySelector('[data-experiment="lecture"]')`,
          '实验区·朗读串讲（实验）',
          { after: 280 },
        );
      }
      await waitFor(
        '听讲标签打开',
        async () =>
          await evaluate(
            `Boolean(document.querySelector('.lecture-page')) || Boolean(document.querySelector('.lecture-cover')) || Boolean(document.querySelector('.lecture-lines'))`,
          ),
        12000,
      );
      if (await evaluate(`Boolean(document.querySelector('.lecture-lines')) && !document.querySelector('.lecture-cover')`)) {
        // 刷新后可能直接回到逐句稿，已处于听讲页面
      }
      if (await evaluate(`Boolean(document.querySelector('.lecture-cover'))`)) {
        if (opts.recompose) {
          await clickButton('重新编排', '.lecture-cover', { after: 260 });
          await waitFor(
            '演示资料讲稿封面就绪',
            async () =>
              await evaluate(`(() => {
                const cover = document.querySelector('.lecture-cover');
                return Boolean(cover && cover.querySelector('.lecture-cover-info')?.textContent);
              })()`),
            12000,
          );
        }
        await clickButton('开始听讲', '.lecture-cover', { after: 260 });
      }
      await waitFor(
        '进入听讲逐句稿',
        async () =>
          await evaluate(
            `Boolean(document.querySelector('.lecture-audio-player')) && document.querySelectorAll('.lecture-line').length >= 6`,
          ),
        12000,
      );
      await sleep(120);
    };

    const focusMetrics = async () => await evaluate(`(() => {
      const active = document.activeElement;
      const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
      const bar = document.querySelector('.lecture-audio-player');
      const controls = document.querySelector('.lecture-controls');
      if (!active || !sc || !bar || !controls) return null;
      const r = active.getBoundingClientRect();
      const sr = sc.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const cr = controls.getBoundingClientRect();
      const topBound = Math.max(sr.top, br.bottom);
      const bottomBound = Math.min(sr.bottom, cr.top);
      const cs = getComputedStyle(active);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        tag: active.tagName,
        text: (active.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
        rect: { top: Number(r.top.toFixed(1)), bottom: Number(r.bottom.toFixed(1)), height: Number(r.height.toFixed(1)) },
        bandTop: topBound,
        bandBottom: bottomBound,
        clearanceTop: Number((r.top - topBound).toFixed(1)),
        clearanceBottom: Number((bottomBound - r.bottom).toFixed(1)),
        fullyInBand: r.top >= topBound && r.bottom <= bottomBound,
        hitIsActive: Boolean(hit && (hit === active || active.contains(hit))),
        matchesFocusVisible: active.matches(':focus-visible'),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineOffset: cs.outlineOffset,
      };
    })()`);

    const scrollBand = async (selector, tag) => {
      for (let pass = 0; pass < 3; pass += 1) {
        const changed = await evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
          if (!el || !sc) return false;
          const scR = sc.getBoundingClientRect();
          const er = el.getBoundingClientRect();
          const bar = sc.querySelector('.lecture-audio-player')?.getBoundingClientRect();
          const controls = sc.querySelector('.lecture-controls')?.getBoundingClientRect();
          const topBound = Math.max(scR.top, bar ? Math.min(bar.bottom, scR.bottom) : scR.top);
          const botBound = Math.min(scR.bottom, controls && controls.height > 0 ? Math.max(controls.top, scR.top) : scR.bottom);
          const pad = 10;
          let delta = 0;
          if (botBound - topBound > er.height + 2 * pad) {
            if (er.top < topBound + pad) delta = er.top - (topBound + pad);
            else if (er.bottom > botBound - pad) delta = er.bottom - (botBound - pad);
          } else if (er.top < topBound + pad) {
            delta = er.top - (topBound + pad);
          }
          if (Math.abs(delta) < 1) return false;
          sc.scrollTop += delta;
          return true;
        })()`);
        if (!changed) break;
        await sleep(150);
      }
      await sleep(140);
      logStep(`滚到可见区（${tag}）`, { scrollTop: (await snapshotPlayer()).scrollTop });
    };

    const restartFromLineZero = async (tag) => {
      await scrollBand('.lecture-line', tag);
      const pt = await evaluate(`(() => {
        const line = document.querySelector('.lecture-line');
        if (!line) return null;
        const r = line.getBoundingClientRect();
        const blockers = Array.from(line.querySelectorAll('button, a, [role="button"], input, textarea, select')).map((el) => el.getBoundingClientRect());
        let best = null;
        for (let iy = 1; iy <= 11; iy += 1) {
          for (let ix = 1; ix <= 11; ix += 1) {
            const x = r.left + (r.width * ix) / 12;
            const y = r.top + (r.height * iy) / 12;
            if (x < 1 || y < 1 || x > innerWidth - 1 || y > innerHeight - 1) continue;
            const hit = document.elementFromPoint(x, y);
            if (!hit || !line.contains(hit)) continue;
            if (hit.closest('button, a, [role="button"], input, textarea, select, [contenteditable="true"]')) continue;
            let clearance = 1e9;
            for (const b of blockers) {
              const dx = Math.max(b.left - x, 0, x - b.right);
              const dy = Math.max(b.top - y, 0, y - b.bottom);
              clearance = Math.min(clearance, Math.hypot(dx, dy));
            }
            if (!best || clearance > best.clearance) {
              best = { x, y, clearance: Math.round(clearance), hitTag: hit.tagName };
            }
          }
        }
        return best ? { ...best, hittable: true } : { hittable: false };
      })()`);
      assertOrProbe(pt && pt.hittable, `第一句不可真实命中（${tag}）`, pt);
      if (!pt || !pt.hittable) return;
      await mouseClick(pt.x, pt.y, 30);
      await sleep(140);
      const started = await waitFor(
        `第一句从头播放（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time <= 1.1 ? s : null;
        },
        5000,
        60,
      );
      logStep(`第一句开始播放（${tag}）`, {
        currentIndex: started.currentIndex,
        followingIndex: started.followingIndex,
        followText: started.followText,
        hasReturnCurrent: started.hasReturnCurrent,
        audio: started.audio,
        fullyInBand: started.fullyInBand,
        lineRect: started.lineRect,
        band: [started.bandTop, started.bandBottom],
      });
      assertOrProbe(
        started.hasReturnCurrent === false && started.followText.includes('逐句跟随'),
        `第一句开始时未保持逐句跟随开启（${tag}）`,
        { followText: started.followText, hasReturnCurrent: started.hasReturnCurrent },
      );
      assertOrProbe(started.fullyInBand === true, `第一句高亮不在可读区（${tag}）`, {
        lineRect: started.lineRect,
        band: [started.bandTop, started.bandBottom],
      });
    };

    const focusPlaybackControl = async (tag) => {
      const primaryExpr = `document.querySelector('.lecture-audio-controls .btn-primary')`;
      const before = await snapshotPlayer();
      if (!before.audio || before.audio.paused) {
        await clickPrimary(`${tag}-先播放`, 120);
      }
      await realClick(primaryExpr, `播放控件（${tag}）`, { after: 120 });
      await realClick(primaryExpr, `播放控件续播（${tag}）`, { after: 140 });
      await waitAudioPlaying(tag);
      const focused = await evaluate(`(() => {
        const active = document.activeElement;
        const primary = document.querySelector('.lecture-audio-controls .btn-primary');
        return { isPrimary: active === primary, text: (active?.textContent || '').replace(/\\s+/g, ' ').trim(), tag: active?.tagName || '' };
      })()`);
      assertOrProbe(focused.isPrimary, `真实点击后焦点未在播放控件（${tag}）`, focused);
      await pressTab(false);
      const cancelFocus = await evaluate(`(() => {
        const a = document.activeElement;
        return { tag: a?.tagName || '', text: (a?.textContent || '').replace(/\\s+/g, ' ').trim() };
      })()`);
      await pressTab(false);
      const interjectFocus = await evaluate(`(() => {
        const a = document.activeElement;
        return {
          tag: a?.tagName || '',
          text: (a?.textContent || '').replace(/\\s+/g, ' ').trim(),
          inControls: Boolean(a && a.closest('.lecture-audio-controls')),
        };
      })()`);
      logStep(`Tab 从播放控件到插话（${tag}）`, { cancelFocus, interjectFocus });
      assertOrProbe(
        cancelFocus.text === '取消' && interjectFocus.text === '插话' && interjectFocus.inControls,
        `Tab 未能从播放控件顺序到插话（${tag}）`,
        { cancelFocus, interjectFocus },
      );
    };

    const keyboardFollowFlow = async (activationKey, detailsExpanded) => {
      const tag = `1440x620-${activationKey}-${detailsExpanded ? '详情展开' : '详情收起'}`;
      await setDetails(detailsExpanded, tag);
      await restartFromLineZero(tag);
      await focusPlaybackControl(tag);
      const pressAt = Date.now();
      await sendKeyDown(activationKey);
      await sendKeyUp(activationKey);
      const opened = await waitFor(
        `键盘${activationKey}激活插话并暂停（${tag}）`,
        async () => {
          const b = await readBranch();
          const v = await snapshotPlayer();
          return b.branch && b.id && v.audio?.paused === true ? { b, v, wallMs: Date.now() - pressAt } : null;
        },
        1500,
        25,
      );
      const saved = await waitBranchSaved(opened.b.id);
      const followAfterKey = await snapshotPlayer();
      logStep(`键盘${activationKey}打开插话（${tag}）`, {
        wallMs: opened.wallMs,
        branches: followAfterKey.branchCount,
        pauseLatencyMs: saved?.anchor?.pauseLatencyMs,
        withinBudget: saved?.anchor?.withinBudget,
        followText: followAfterKey.followText,
        hasReturnCurrent: followAfterKey.hasReturnCurrent,
        audioPaused: followAfterKey.audio?.paused,
      });
      assertOrProbe(
        followAfterKey.branchCount === 1 && saved?.anchor?.withinBudget === true && saved.anchor.pauseLatencyMs <= 100,
        `键盘${activationKey}未单支线暂停或暂停超 100ms（${tag}）`,
        { branches: followAfterKey.branchCount, anchor: saved?.anchor },
      );
      // 关键反例：按钮键盘激活（空格/回车）不得被判成手动翻稿而暂停跟随
      assertOrProbe(
        followAfterKey.hasReturnCurrent === false && !followAfterKey.followText.includes('自动跟随已暂停'),
        `键盘${activationKey}激活按钮误判为用户翻稿并暂停跟随（${tag}）`,
        { followText: followAfterKey.followText, hasReturnCurrent: followAfterKey.hasReturnCurrent },
      );
      await waitFor(`键盘${activationKey}打开后输入框聚焦（${tag}）`, async () => (await readBranch()).inputFocused, 2000, 45);
      const question = '召回率的分母是什么？';
      await send('Input.insertText', { text: question });
      await waitFor(`键盘${activationKey}问题输入生效（${tag}）`, async () => (await readBranch()).inputValue === question, 2000, 45);
      await pressTab(false);
      const focusSubmit = await focusMetrics();
      logStep(`Tab 落到短答核源（${tag}）`, focusSubmit);
      assertOrProbe(
        focusSubmit &&
          focusSubmit.text === '短答核源' &&
          focusSubmit.fullyInBand &&
          focusSubmit.clearanceTop >= 4 &&
          focusSubmit.clearanceBottom >= 4 &&
          focusSubmit.hitIsActive &&
          focusSubmit.matchesFocusVisible &&
          focusSubmit.outlineStyle !== 'none' &&
          focusSubmit.outlineWidth !== '0px',
        `短答核源正向 Tab 落点或焦点框不可见（${tag}）`,
        focusSubmit,
      );
      // 在短答核源上按 Enter 提交短答
      await keyboardActivate('Enter', 120);
      await waitFor(
        `短答核源完成（${tag}）`,
        async () => {
          const b = await readBranch();
          return b.answerText.length > 0 && b.citationCount > 0 ? b : null;
        },
        4000,
        60,
      );
      const answered = await readBranch();
      logStep(`短答核源完成（${tag}）`, {
        answer: answered.answerText.slice(0, 60),
        citations: answered.citationCount,
      });
      await pressTab(true);
      const backTextarea = await evaluate(`({
        tag: document.activeElement?.tagName || '',
        cls: typeof document.activeElement?.className === 'string' ? document.activeElement.className : '',
      })`);
      await pressTab(true);
      const focusReturnMain = await focusMetrics();
      logStep(`Shift+Tab 落到回正篇（${tag}）`, focusReturnMain);
      assertOrProbe(
        backTextarea.tag === 'TEXTAREA' &&
          focusReturnMain &&
          focusReturnMain.text === '回正篇' &&
          focusReturnMain.fullyInBand &&
          focusReturnMain.clearanceTop >= 4 &&
          focusReturnMain.clearanceBottom >= 4 &&
          focusReturnMain.hitIsActive &&
          focusReturnMain.matchesFocusVisible &&
          focusReturnMain.outlineStyle !== 'none' &&
          focusReturnMain.outlineWidth !== '0px',
        `回正篇反向 Tab 落点或焦点框不可见（${tag}）`,
        { backTextarea, focusReturnMain },
      );
      await keyboardActivate('Enter', 120);
      const restored = await waitFor(
        `回正篇恢复（${tag}）`,
        async () => {
          const b = await readBranch();
          const v = await snapshotPlayer();
          return b.branch?.phase === 'restored' && b.bodyHidden === true && v.audio?.paused === false ? { b, v } : null;
        },
        5000,
        50,
      );
      const afterReturn = await snapshotPlayer();
      logStep(`回正篇恢复实测（${tag}）`, {
        status: restored.b.status,
        restore: restored.b.branch?.restore,
        followText: afterReturn.followText,
        hasReturnCurrent: afterReturn.hasReturnCurrent,
        audio: afterReturn.audio,
        line: afterReturn.lineRect,
        band: [afterReturn.bandTop, afterReturn.bandBottom],
        fullyInBand: afterReturn.fullyInBand,
      });
      assertOrProbe(
        restored.b.branch?.restore?.audioRestored === true &&
          restored.b.branch?.restore?.withinTolerance === true &&
          restored.b.branch.restore.errorSec <= 1 &&
          restored.b.branch.restore.played === true,
        `回正篇恢复误差超 1 秒或未继续播放（${tag}）`,
        restored.b.branch?.restore,
      );
      assertOrProbe(
        afterReturn.hasReturnCurrent === false && !afterReturn.followText.includes('自动跟随已暂停'),
        `回正篇后逐句跟随未保持开启（${tag}）`,
        { followText: afterReturn.followText, hasReturnCurrent: afterReturn.hasReturnCurrent },
      );
      // 第 1 句在 restart 时已确认可读；这里继续核对恢复后当前句一直露在可读区，并观察到第 4 句
      const observed = [];
      const firstNow = await snapshotPlayer();
      const startTarget = Math.max(0, Math.min(3, firstNow.followingIndex >= 0 ? firstNow.followingIndex : firstNow.currentIndex));
      for (let target = startTarget; target < 4; target += 1) {
        const hit = await waitFor(
          `第 ${target + 1} 句高亮可读（${tag}）`,
          async () => {
            const s = await snapshotPlayer();
            const idx = s.followingIndex >= 0 ? s.followingIndex : s.currentIndex;
            if (idx === target && s.fullyInBand && s.hasReturnCurrent === false) return s;
            if (idx > target) return { skipped: true, idx, s };
            return null;
          },
          target >= 3 ? 16000 : 7000,
          90,
        );
        if (hit.skipped) {
          assertOrProbe(false, `第 ${target + 1} 句未在可读区被观察到（${tag}）`, { skippedTo: hit.idx, line: hit.s.lineRect, band: [hit.s.bandTop, hit.s.bandBottom] });
          continue;
        }
        observed.push({
          line: target + 1,
          currentIndex: hit.currentIndex,
          followingIndex: hit.followingIndex,
          lineRect: hit.lineRect,
          band: [hit.bandTop, hit.bandBottom],
          fullyInBand: hit.fullyInBand,
          audioTime: hit.audio?.time,
          followText: hit.followText,
        });
        assertOrProbe(
          hit.fullyInBand === true && hit.hasReturnCurrent === false && hit.followText.includes('逐句跟随'),
          `第 ${target + 1} 句高亮不在可读区或跟随中断（${tag}）`,
          { lineRect: hit.lineRect, band: [hit.bandTop, hit.bandBottom], followText: hit.followText, hasReturnCurrent: hit.hasReturnCurrent },
        );
      }
      logStep(`第 1 至 4 句跟随可读实测（${tag}）`, observed);
      assertOrProbe(observed.length >= 1 && observed[observed.length - 1].line >= 4, `未观察到第 4 句可读（${tag}）`, observed);
    };

    // ================= 启动应用（1440×620 深色） =================
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 620,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1440,
      screenHeight: 620,
    });
    await send('Page.navigate', { url: server.baseUrl });
    await waitAppReady();
    if ((await evaluate(`document.documentElement.getAttribute('data-theme')`)) !== 'dark') {
      await realClick(`document.querySelector('[data-settings]')`, '打开设置');
      await realClick(`document.querySelector('[data-setting="2"]')`, '打开外观选项');
      await realClick(`document.querySelector('[data-appearance="dark"]')`, '切换深色主题', { after: 200 });
      await realClick(`document.querySelector('[data-settings-close]')`, '收起外观选项');
    }
    const theme = await evaluate(`document.documentElement.getAttribute('data-theme')`);
    logStep('初始主题', { theme });
    await openLecture({ recompose: true });
    const initial = await snapshotPlayer();
    logStep('听讲已打开（1440×620）', {
      lineCount: initial.lineCount,
      segCount: initial.segCount,
      detailsHidden: initial.detailsHidden,
      requests: audioMock.requests.length,
    });
    assertOrProbe(initial.lineCount >= 6, '默认演示讲稿不足 6 句', { lineCount: initial.lineCount });

    // ================= 一、开场合成声明（失败重试、真实字幕/播放器、暂停/插话不重播） =================
    const openingHasFirstRequest =
      audioMock.requests.length === 0;
    assertOrProbe(openingHasFirstRequest, '播放前不应有合成请求', { requests: audioMock.requests.length });
    audioMock.failOpeningOnce = true;
    await clickPrimary('开场首次播放失败重试', 220);
    const failState = await waitFor(
      '开场首次请求失败并停留第一片',
      async () => {
        const v = await snapshotPlayer();
        return audioMock.requests.length >= 1 && v.errorSegCount >= 1 ? v : null;
      },
      5000,
      60,
    );
    const failReq = audioMock.requests[0];
    logStep('第一次送合成与失败停留', {
      requests: audioMock.requests.slice(0, 3).map((r) => ({ text: r.text.slice(0, 30), voice: r.voice, failed: r.failed })),
      statusRow: failState.statusRow,
      firstSeg: failState.firstSegText,
    });
    assertOrProbe(
      failReq && failReq.text === OPENING && failReq.voice === 'xunye-preset-a' && failReq.failed === true,
      '第一片未先送合成开场声明（或音色/顺序不对）',
      failReq,
    );
    assertOrProbe(
      audioMock.requests.length === 1,
      '开场失败后仍继续送正文合成（顺序错误）',
      audioMock.requests.map((r) => r.text.slice(0, 20)),
    );
    await setDetails(true, '开场失败重试前展开详情');
    await waitFor('重试本片按钮出现', async () => await evaluate(`Boolean(window.__r6f.btn('重试本片', '.lecture-audio-segments'))`), 3000, 60);
    await clickButton('重试本片', '.lecture-audio-segments', { after: 120 });
    const openingPlaying = await waitFor(
      '重试后开场声明实际播放',
      async () => {
        const v = await snapshotPlayer();
        return audioMock.requests.length >= 2 &&
          audioMock.requests[1].text === OPENING &&
          v.audio &&
          v.audio.paused === false &&
          v.activeOpening &&
          v.subtitleText === OPENING
          ? v
          : null;
      },
      6000,
      60,
    );
    const openingMark = openingPlaying.openingMark;
    logStep('开场声明实际播出（播放器与字幕）', {
      audio: openingPlaying.audio,
      activeOpening: openingPlaying.activeOpening,
      openingMark,
      subtitleTag: openingPlaying.subtitleTag,
      subtitleText: openingPlaying.subtitleText,
      waveHead: openingPlaying.waveHead.slice(0, 80),
      followText: openingPlaying.followText,
      currentIndex: openingPlaying.currentIndex,
      followingIndex: openingPlaying.followingIndex,
      currentLineCount: openingPlaying.currentLineCount,
      requests: audioMock.requests.slice(0, 3).map((r) => r.text.slice(0, 24)),
    });
    assertOrProbe(
      Math.abs((openingPlaying.audio?.duration ?? 0) - TONE_SEC) < 0.2,
      '开场真实片长未按 3.4 秒校准',
      openingPlaying.audio,
    );
    assertOrProbe(
      openingPlaying.openingMark.includes(OPENING) &&
        openingPlaying.openingMark.includes('非原文') &&
        openingPlaying.subtitleOpening &&
        openingPlaying.subtitleText === OPENING &&
        openingPlaying.subtitleTag.includes('非原文') &&
        openingPlaying.subtitleTag.includes('不计入证据') &&
        openingPlaying.waveHead.includes('开场合成声明') &&
        openingPlaying.followingIndex === -1 &&
        !(await evaluate(`Boolean(window.__r6f.btn('回原句', '.lecture-audio-details'))`)),
      '开场未在播放器/字幕同步标明非原文且未与原文行证据隔离',
      {
        openingMark: openingPlaying.openingMark,
        subtitleTag: openingPlaying.subtitleTag,
        subtitleText: openingPlaying.subtitleText,
        waveHead: openingPlaying.waveHead,
        currentLineCount: openingPlaying.currentLineCount,
      },
    );
    assertOrProbe(
      audioMock.requests[1].voice === 'xunye-preset-a' &&
        audioMock.requests[2]?.text &&
        audioMock.requests[2].text !== OPENING,
      '重试后未按开场→正文顺序送合成',
      audioMock.requests.slice(0, 3).map((r) => ({ text: r.text.slice(0, 20), voice: r.voice })),
    );

    // 开场暂停再续播：不得重播开场
    await waitFor(
      '开场播出超过 0.9 秒',
      async () => {
        const v = await snapshotPlayer();
        return v.audio && v.audio.paused === false && v.audio.time > 0.9 ? v : null;
      },
      5000,
      60,
    );
    const openingReqBeforePause = audioMock.requests.filter((r) => r.text === OPENING).length;
    const pausePressAt = Date.now();
    await clickPrimary('开场暂停', 120);
    const pausedOpening = await waitFor(
      '开场暂停成功',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === true ? v : null;
      },
      1500,
      40,
    );
    await sleep(320);
    const pausedOpeningLater = await snapshotPlayer();
    assertOrProbe(
      Math.abs((pausedOpeningLater.audio?.time ?? 0) - (pausedOpening.audio?.time ?? 0)) < 0.12 &&
        pausedOpeningLater.activeOpening &&
        pausedOpeningLater.subtitleText === OPENING,
      '开场暂停后位置漂移或标识消失',
      { before: pausedOpening.audio, after: pausedOpeningLater.audio },
    );
    await clickPrimary('开场续播', 120);
    const resumedOpening = await waitFor(
      '开场续播成功',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === false ? v : null;
      },
      1500,
      40,
    );
    await sleep(220);
    const resumedOpeningLater = await snapshotPlayer();
    logStep('开场暂停与续播', {
      pausedAt: pausedOpening.audio?.time,
      resumedFrom: resumedOpening.audio?.time,
      resumedAfter: resumedOpeningLater.audio?.time,
      activeOpening: resumedOpeningLater.activeOpening,
      pauseWallMs: Date.now() - pausePressAt,
      openingReqBeforePause,
      openingReqAfterResume: audioMock.requests.filter((r) => r.text === OPENING).length,
      totalRequests: audioMock.requests.length,
    });
    assertOrProbe(
      (pausedOpening.audio?.time ?? 0) > 0.6 &&
        (resumedOpening.audio?.time ?? 0) >= (pausedOpening.audio?.time ?? 0) - 0.08 &&
        (resumedOpeningLater.audio?.time ?? 0) > (pausedOpening.audio?.time ?? 0) &&
        (resumedOpeningLater.audio?.time ?? 0) < (pausedOpening.audio?.time ?? 0) + 1.2 &&
        audioMock.requests.filter((r) => r.text === OPENING).length === openingReqBeforePause &&
        resumedOpeningLater.activeOpening,
      '暂停后续播重播了开场或位置错误',
      { pausedAt: pausedOpening.audio?.time, resumed: resumedOpeningLater.audio },
    );

    // 开场中插话再回正篇：不得重播开场，且继续从停点播放
    const openingReqBeforeInterject = audioMock.requests.filter((r) => r.text === OPENING).length;
    const pressAtOpening = Date.now();
    await clickButton('插话', '.lecture-audio-player', { after: 20 });
    const openingBranch = await waitFor(
      '开场中插话暂停',
      async () => {
        const b = await readBranch();
        const v = await snapshotPlayer();
        return b.branch && b.id && v.audio?.paused === true ? { b, v, wallMs: Date.now() - pressAtOpening } : null;
      },
      1500,
      30,
    );
    const openingAnchor = await waitBranchSaved(openingBranch.b.id);
    logStep('开场中插话停点', {
      wallMs: openingBranch.wallMs,
      anchor: openingAnchor?.anchor,
      branches: openingBranch.v.branchCount,
    });
    assertOrProbe(
      openingAnchor?.anchor?.segmentIndex === 0 &&
        openingAnchor.anchor.withinBudget === true &&
        openingAnchor.anchor.pauseLatencyMs <= 100,
      '开场中插话未在 100ms 内暂停或停点不在开场片',
      { wallMs: openingBranch.wallMs, anchor: openingAnchor?.anchor },
    );
    await waitFor('开场插话输入框聚焦', async () => (await readBranch()).inputFocused, 2000, 50);
    // 等支线平滑滚动落位后再用真实鼠标点击“回正篇”，避免命中途中滚动的旧坐标
    await sleep(680);
    await clickButton('回正篇', '.lecture-interject', { after: 140 });
    const openingRestored = await waitFor(
      '开场插话回正篇恢复',
      async () => {
        const b = await readBranch();
        const v = await snapshotPlayer();
        return b.branch?.phase === 'restored' && b.bodyHidden === true && v.audio?.paused === false ? { b, v } : null;
      },
      5000,
      50,
    );
    const openingAfterReturn = await snapshotPlayer();
    logStep('开场插话回正篇恢复', {
      restore: openingRestored.b.branch?.restore,
      audio: openingAfterReturn.audio,
      activeOpening: openingAfterReturn.activeOpening,
      subtitleText: openingAfterReturn.subtitleText,
      openingReqBeforeInterject,
      openingReqAfterReturn: audioMock.requests.filter((r) => r.text === OPENING).length,
    });
    assertOrProbe(
      openingRestored.b.branch?.restore?.audioRestored === true &&
        openingRestored.b.branch.restore.withinTolerance === true &&
        openingRestored.b.branch.restore.errorSec <= 1 &&
        openingRestored.b.branch.restore.segmentIndex === 0,
      '开场插话回正篇未恢复到开场停点',
      openingRestored.b.branch?.restore,
    );
    assertOrProbe(
      audioMock.requests.filter((r) => r.text === OPENING).length === openingReqBeforeInterject &&
        openingAfterReturn.activeOpening &&
        openingAfterReturn.audio.time >= (openingAnchor.anchor.localTimeSec ?? 0) - 0.12,
      '插话返回后重播开场或重复请求开场',
      { anchorTime: openingAnchor.anchor.localTimeSec, after: openingAfterReturn.audio, activeOpening: openingAfterReturn.activeOpening },
    );
    const line0AfterOpening = await waitFor(
      '开场播完进入第一句',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === false && v.followingIndex === 0 && !v.activeOpening && v.audio.time < 1.3 ? v : null;
      },
      7000,
      80,
    );
    logStep('开场后进入第一句', {
      currentIndex: line0AfterOpening.currentIndex,
      followingIndex: line0AfterOpening.followingIndex,
      activeOpening: line0AfterOpening.activeOpening,
      subtitleText: line0AfterOpening.subtitleText.slice(0, 40),
      audio: line0AfterOpening.audio,
      openingRequestCount: audioMock.requests.filter((r) => r.text === OPENING).length,
    });
    assertOrProbe(
      line0AfterOpening.activeOpening === false &&
        line0AfterOpening.subtitleText !== OPENING &&
        audioMock.requests.filter((r) => r.text === OPENING).length === openingReqBeforeInterject,
      '进入第一句后仍显示开场或重播开场',
      { activeOpening: line0AfterOpening.activeOpening, subtitle: line0AfterOpening.subtitleText },
    );

    // 等全部 26 片（1 开场 + 25 句）就绪
    const allReady = await waitFor(
      '全部分片就绪（3.4 秒分片）',
      async () => {
        const v = await snapshotPlayer();
        return v.segCount >= 2 && v.readyCount === v.segCount ? v : null;
      },
      60000,
      120,
    );
    const openingRequests = audioMock.requests.filter((r) => r.text === OPENING);
    const nonOpening = audioMock.requests.filter((r) => r.text !== OPENING);
    logStep('全部分片与合成请求核对', {
      lineCount: allReady.lineCount,
      segCount: allReady.segCount,
      firstSegText: allReady.firstSegText,
      openingRequestCount: openingRequests.length,
      failedOpeningCount: openingRequests.filter((r) => r.failed).length,
      totalRequests: audioMock.requests.length,
      firstRequests: audioMock.requests.slice(0, 4).map((r) => ({ text: r.text.slice(0, 20), voice: r.voice })),
    });
    assertOrProbe(
      allReady.segCount === allReady.lineCount + 1 &&
        allReady.firstSegText.includes('开场声明') &&
        openingRequests.length === 2 &&
        openingRequests.filter((r) => r.failed).length === 1 &&
        nonOpening.length === allReady.lineCount &&
        audioMock.requests[0].text === OPENING &&
        audioMock.requests[0].failed === true &&
        audioMock.requests[1].text === OPENING &&
        audioMock.requests[1].failed === false &&
        audioMock.requests.slice(2).every((r) => r.text !== OPENING),
      '开场声明未恰好一次进入实际合成序列，或存在每片重复提示',
      {
        segCount: allReady.segCount,
        lineCount: allReady.lineCount,
        openingRequests: openingRequests.length,
        nonOpening: nonOpening.length,
        first: audioMock.requests.slice(0, 3).map((r) => ({ text: r.text.slice(0, 24), failed: r.failed })),
      },
    );

    // ================= 二、真实下载音轨（实际 WAV 字节与元数据） =================
    await setDetails(true, '下载前展开详情');
    await clickButton('下载音频', '.lecture-audio-details', { after: 120 });
    const downloaded = await waitFor(
      '浏览器写入下载 WAV',
      async () => {
        const names = await fsp.readdir(downloadDir);
        const wav = names.find((n) => n.toLowerCase().endsWith('.wav') && !n.endsWith('.crdownload'));
        return wav ? wav : null;
      },
      20000,
      150,
    );
    const wavPath = path.join(downloadDir, downloaded);
    const wavBytes = await fsp.readFile(wavPath);
    const wav = parseWavSummary(wavBytes);
    const wavUtf8 = wavBytes.toString('utf8');
    const expectedOpeningHz = audioMock.requests.find((r) => r.text === OPENING && !r.failed)?.frequency;
    const expectedLine0Hz = audioMock.requests.find((r) => r.text !== OPENING && !r.failed)?.frequency;
    logStep('真实下载音轨核对', {
      filename: downloaded,
      durationSec: Number(wav.durationSec.toFixed(2)),
      byteRate: wav.byteRate,
      dataSize: wav.dataSize,
      chunks: wav.chunks,
      pcm: {
        firstSegmentHz: Math.round(wav.estimateOpenHz ?? 0),
        secondSegmentHz: Math.round(wav.estimateLine0Hz ?? 0),
        expectedOpeningHz,
        expectedLine0Hz,
      },
      hasOpeningMetadata: wavUtf8.includes(OPENING),
      hasSyntheticMetadata: wavUtf8.includes('非真人录音'),
    });
    assertOrProbe(
      downloaded.includes('合成语音') &&
        downloaded.endsWith('.wav') &&
        wavUtf8.includes(OPENING) &&
        wavUtf8.includes('非真人录音') &&
        Math.abs(wav.durationSec - (allReady.lineCount + 1) * TONE_SEC) < 1.5,
      '下载 WAV 未包含开场声明音轨或真实总时长不符',
      { filename: downloaded, duration: wav.durationSec, expected: (allReady.lineCount + 1) * TONE_SEC },
    );
    assertOrProbe(
      wav.estimateOpenHz !== null &&
        wav.estimateLine0Hz !== null &&
        expectedOpeningHz &&
        expectedLine0Hz &&
        Math.abs(wav.estimateOpenHz - expectedOpeningHz) < 28 &&
        Math.abs(wav.estimateLine0Hz - expectedLine0Hz) < 28 &&
        Math.abs(wav.estimateOpenHz - wav.estimateLine0Hz) > 30,
      '下载 WAV 首段 PCM 不是开场声明音轨（或顺序错误）',
      {
        firstHz: wav.estimateOpenHz,
        secondHz: wav.estimateLine0Hz,
        expectedOpeningHz,
        expectedLine0Hz,
      },
    );

    // ================= 三、键盘 Enter / 空格：插话→短答→回正篇→观察到第 4 句 =================
    await keyboardFollowFlow('Enter', false);
    await keyboardFollowFlow('Space', true);
    await setDetails(false, '键盘后收起详情');

    // ================= 四、编辑首句读法：缓存复用、只补新读法、不重取开场 =================
    const reqBeforeEdit = audioMock.requests.length;
    await clickButton('返回封面', '.lecture-page', { after: 240 });
    await waitFor('回到听讲封面', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover'))`), 6000, 80);
    const firstReadInput = `document.querySelector('.lecture-cover .lecture-read-input')`;
    await realClick(firstReadInput, '第一句读法输入框', { after: 80 });
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    });
    const editedRead = '首句改读：先核对口径条件再算比例。';
    await send('Input.insertText', { text: editedRead });
    await waitFor(
      '第一句读法编辑生效',
      async () => (await evaluate(`document.querySelector('.lecture-cover .lecture-read-input')?.value`)) === editedRead,
      2000,
      50,
    );
    await clickButton('开始听讲', '.lecture-cover', { after: 240 });
    await waitFor('编辑读法后回到逐句稿', async () => await evaluate(`Boolean(document.querySelector('.lecture-audio-player')) && document.querySelectorAll('.lecture-line').length >= 6`), 12000, 100);
    await waitFor('旧缓存恢复完成', async () => {
      const v = await snapshotPlayer();
      return v.statusRow.includes('正在读取本机缓存') === false ? v : null;
    }, 5000, 80);
    const editRestored = await snapshotPlayer();
    logStep('编辑首句读法后缓存恢复', {
      segCount: editRestored.segCount,
      readyCount: editRestored.readyCount,
      primaryLabel: editRestored.primaryLabel,
      statusRow: editRestored.statusRow,
      requestsAdded: audioMock.requests.length - reqBeforeEdit,
    });
    assertOrProbe(
      editRestored.readyCount === editRestored.segCount - 1 &&
        editRestored.segCount === allReady.lineCount + 1 &&
        audioMock.requests.length === reqBeforeEdit,
      '编辑首句读法后旧缓存恢复不应触网或丢失开场分片',
      { readyCount: editRestored.readyCount, segCount: editRestored.segCount, added: audioMock.requests.length - reqBeforeEdit },
    );
    await setDetails(true, '编辑后展开详情补全');
    await clickButton('联网补全缺失分片', '.lecture-audio-details', { after: 120 });
    const editComplete = await waitFor(
      '只补合成编辑后的首句读法',
      async () => {
        const v = await snapshotPlayer();
        return v.readyCount === v.segCount && v.readyCount > 0 ? v : null;
      },
      8000,
      80,
    );
    const addedAfterEdit = audioMock.requests.slice(reqBeforeEdit);
    logStep('编辑首句读法只补新读法', {
      added: addedAfterEdit.map((r) => ({ text: r.text.slice(0, 30), voice: r.voice })),
      readyCount: editComplete.readyCount,
      segCount: editComplete.segCount,
      openingRequestsTotal: audioMock.requests.filter((r) => r.text === OPENING).length,
    });
    assertOrProbe(
      addedAfterEdit.length === 1 &&
        addedAfterEdit[0].text === editedRead &&
        audioMock.requests.filter((r) => r.text === OPENING).length === 2,
      '编辑首句读法后未只补新读法或重复请求开场声明',
      addedAfterEdit,
    );

    // ================= 五、离线重播：缓存开场实际先播，暂停/续播不重播 =================
    const reqBeforeOffline = audioMock.requests.length;
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });`,
    });
    // 本节验证“仅缓存重播从开场声明开始”；新页面启动时清掉播放进度，避免与续播进度恢复互相干扰
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('xunye:lecture-progress:')) localStorage.removeItem(key);
        }
      } catch {}`,
    });
    await send('Page.reload', { ignoreCache: true });
    await waitAppReady();
    await openLecture({ recompose: false });
    await waitFor(
      '离线重开读缓存完成',
      async () => {
        const v = await snapshotPlayer();
        return v.segCount >= 2 && v.readyCount === v.segCount && v.statusRow.includes('正在读取本机缓存') === false ? v : null;
      },
      10000,
      100,
    );
    const offlineReady = await snapshotPlayer();
    logStep('离线缓存重开', {
      segCount: offlineReady.segCount,
      readyCount: offlineReady.readyCount,
      primaryLabel: offlineReady.primaryLabel,
      statusRow: offlineReady.statusRow,
      requestsUnchanged: audioMock.requests.length === reqBeforeOffline,
    });
    assertOrProbe(
      audioMock.requests.length === reqBeforeOffline &&
        offlineReady.readyCount === offlineReady.segCount,
      '离线重开不应发起合成请求且应恢复全部已缓存分片',
      { added: audioMock.requests.length - reqBeforeOffline, ready: offlineReady.readyCount, total: offlineReady.segCount },
    );
    await clickPrimary('离线播放缓存开场', 140);
    const offlineOpening = await waitFor(
      '离线实际播放缓存开场声明',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === false && v.activeOpening && v.openingMark.includes(OPENING) ? v : null;
      },
      5000,
      60,
    );
    logStep('离线开场播放', {
      audio: offlineOpening.audio,
      openingMark: offlineOpening.openingMark,
      primaryLabel: offlineOpening.primaryLabel,
      requestsUnchanged: audioMock.requests.length === reqBeforeOffline,
    });
    assertOrProbe(
      offlineOpening.audio.time < TONE_SEC + 0.5 &&
        offlineOpening.closed !== true &&
        audioMock.requests.length === reqBeforeOffline,
      '离线重播未从缓存开场声明开始或触网',
      { audio: offlineOpening.audio, requests: audioMock.requests.length - reqBeforeOffline },
    );
    const offlineLine0 = await waitFor(
      '离线开场播完进入第一句',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === false && v.followingIndex === 0 && !v.activeOpening ? v : null;
      },
      7000,
      80,
    );
    await sleep(160);
    await clickPrimary('离线第一句暂停', 100);
    const offlinePaused = await waitFor(
      '离线第一句暂停',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === true && !v.activeOpening ? v : null;
      },
      1500,
      40,
    );
    await sleep(220);
    await clickPrimary('离线第一句续播', 100);
    const offlineResumed = await waitFor(
      '离线第一句续播',
      async () => {
        const v = await snapshotPlayer();
        return v.audio?.paused === false && !v.activeOpening ? v : null;
      },
      1500,
      40,
    );
    logStep('离线第一句暂停续播不重播开场', {
      pausedAt: offlinePaused.audio?.time,
      resumedAt: offlineResumed.audio?.time,
      activeOpening: offlineResumed.activeOpening,
      requestsUnchanged: audioMock.requests.length === reqBeforeOffline,
    });
    assertOrProbe(
      (offlineResumed.audio?.time ?? 0) >= (offlinePaused.audio?.time ?? 0) - 0.08 &&
        (offlineResumed.audio?.time ?? 0) < (offlinePaused.audio?.time ?? 0) + 1.2 &&
        !offlineResumed.activeOpening &&
        audioMock.requests.length === reqBeforeOffline,
      '离线第一句暂停续播重播了开场或触网',
      { paused: offlinePaused.audio, resumed: offlineResumed.audio },
    );

    assertOrProbe(guard.violations.length === 0, '出现非本机请求', guard.violations);
    assertOrProbe(pageErrors.length === 0, '页面出现未捕获异常', pageErrors);
    logStep('全部完成', {
      lines: allReady.lineCount,
      segments: allReady.segCount,
      synthRequests: audioMock.requests.length,
      wavDuration: Number(wav.durationSec.toFixed(2)),
      pageErrors: pageErrors.length,
      guardViolations: guard.violations.length,
    });
  } finally {
    try {
      cdp?.close();
    } catch {
      // 忽略
    }
    if (chromeProc && chromeProc.exitCode === null) {
      try {
        chromeProc.kill();
      } catch {
        // 忽略
      }
      await new Promise((resolve) => {
        if (chromeProc.exitCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 3000);
        chromeProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    server.stop();
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch (err) {
      console.warn(`[清理警告] 临时目录删除失败：${tmpDir}（${err?.message || err}）`);
    }
  }
}

run().catch((err) => {
  console.error(`R6 听讲收尾检查失败：`, err);
  process.exitCode = 1;
});
