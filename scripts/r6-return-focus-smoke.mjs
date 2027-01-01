// 循页 R6 插话复修本机回环回归：
// 仅访问 127.0.0.1，仅用项目内默认演示资料与本机隔离测试音，不读仓外资料、不启用麦克风、不调用真实服务。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard } from './smoke-test.mjs';
import { makeIsolatedToneWav } from '../tests/helpers/testTone.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');
const PROBE = process.argv.includes('--probe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logStep(label, value) {
  console.log(`[R6复修${PROBE ? '改前' : ''}] ${label}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`);
}

function assertOrProbe(ok, message, data) {
  if (ok) return true;
  if (PROBE) {
    console.log(`[R6复修改前·未通过] ${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`);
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

async function run() {
  if (!fs.existsSync(DIST_INDEX)) throw new Error('缺少 dist/index.html，请先执行 npm run build');
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r6-return-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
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
        '--window-size=1440,900',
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
    const send = (method, params) => cdp.send(method, params, sessionId);

    await send('Page.enable');
    await send('DOM.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const details = params.exceptionDetails?.exception?.description;
      pageErrors.push(details || params.exceptionDetails?.text || '未知页面异常');
    });

    // 本地回环语音桩：主测每片 6 秒，可切换短答播完/失败；不请求真实上游
    const LECTURE_TONE_SEC = 6.0;
    const audioMock = {
      audioAvailable: true,
      mode: 'ok',
      durationSec: LECTURE_TONE_SEC,
      shortDurationSec: null,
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
        // 页面取消请求时本地桩应答可能失败，不记为外联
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
        let bodyText = '';
        try {
          bodyText = JSON.parse(params.request.postData || '{}')?.text ?? '';
        } catch {
          bodyText = params.request.postData ?? '';
        }
        audioMock.requests.push({ text: bodyText, at: Date.now() });
        if (audioMock.mode === 'fail') {
          await fulfillLocal(
            params,
            503,
            [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
            Buffer.from(JSON.stringify({ error: 'synthesis_failed', message: '本地测试桩：语音合成失败' }), 'utf8'),
          );
          return;
        }
        const bytes = makeIsolatedToneWav({
          durationSec: audioMock.shortDurationSec ?? audioMock.durationSec,
          sampleRate: 8000,
          frequency: 440 + (audioMock.requests.length % 3) * 40,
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

    const setViewport = async (width, height, opts = {}) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: opts.mobile ? 2 : 1,
        mobile: !!opts.mobile,
        screenWidth: width,
        screenHeight: height,
      });
      await send('Emulation.setTouchEmulationEnabled', {
        enabled: !!opts.touch,
        maxTouchPoints: opts.touch ? 5 : 1,
      });
      await sleep(280);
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
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      if (holdMs > 0) await sleep(holdMs);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
    };

    const touchTap = async (x, y, holdMs = 40) => {
      await send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
      });
      if (holdMs > 0) await sleep(holdMs);
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };

    const pressKey = async (key, code, vk, modifiers = 0) => {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      });
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      });
    };

    const pressTab = async (shift = false) => {
      if (shift) {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
        });
        await pressKey('Tab', 'Tab', 9, 8);
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
        });
      } else {
        await pressKey('Tab', 'Tab', 9);
      }
      await sleep(70);
    };

    const keyboardActivate = async (key) => {
      if (key === 'Enter') {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
        });
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      } else {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: ' ',
          code: 'Space',
          windowsVirtualKeyCode: 32,
          nativeVirtualKeyCode: 32,
          text: ' ',
          unmodifiedText: ' ',
        });
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: ' ',
          code: 'Space',
          windowsVirtualKeyCode: 32,
          nativeVirtualKeyCode: 32,
        });
      }
      await sleep(180);
    };

    const wheelAt = async (x, y, deltaY) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
      await sleep(110);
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
        await sleep(260);
        info = await evaluate(`(() => { const el = (${expr}); return el ? window.__r6f.hitInfo(el) : null; })()`);
      }
      return info;
    };

    const realClick = async (expr, label, opts = {}) => {
      const info = await findTarget(expr, label);
      const ok = info.hittable && info.inViewport && !info.disabled;
      assertOrProbe(ok, `真实命中失败：${label}`, info);
      if (!ok) return info;
      if (opts.touch) await touchTap(info.x, info.y, opts.holdMs ?? 40);
      else await mouseClick(info.x, info.y, opts.holdMs ?? 30);
      await sleep(opts.after ?? 170);
      return info;
    };

    const clickButton = async (label, scopeSel = 'body', opts = {}) =>
      await realClick(`window.__r6f.btn(${JSON.stringify(label)}, ${JSON.stringify(scopeSel)})`, label, opts);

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
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        innerWidth,
        innerHeight,
        rootOverflowX: document.documentElement.scrollWidth - innerWidth,
        rootOverflowY: document.documentElement.scrollHeight - innerHeight,
        lineCount: lines.length,
        currentIndex,
        followingIndex,
        lineRect: lr ? { top: Math.round(lr.top), bottom: Math.round(lr.bottom), height: Math.round(lr.height) } : null,
        bandTop: Math.round(bandTop),
        bandBottom: Math.round(bandBottom),
        visiblePx: Math.round(Math.max(0, visBottom - visTop)),
        fullyInBand: Boolean(lr && lr.top >= bandTop - 0.5 && lr.bottom <= bandBottom + 0.5),
        overlapBand: Boolean(lr && visBottom - visTop > 0),
        scrollTop: sc ? Math.round(sc.scrollTop) : null,
        scrollHeight: sc ? Math.round(sc.scrollHeight) : null,
        playerHeight: barR ? Math.round(barR.height) : null,
        playerTop: barR ? Math.round(barR.top) : null,
        playerBottom: barR ? Math.round(barR.bottom) : null,
        controlsTop: ctrlR ? Math.round(ctrlR.top) : null,
        detailsHidden: details ? details.hasAttribute('hidden') : null,
        audio: audio ? { paused: audio.paused, ended: audio.ended, time: Number(audio.currentTime.toFixed(3)) } : null,
        waveHead: (document.querySelector('.lecture-audio-wave-head')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        followText: ((document.querySelector('.lecture-audio-player .lecture-follow-status')?.textContent || document.querySelector('.lecture-audio-status-row .lecture-follow-status')?.textContent || '')).replace(/\\s+/g, ' ').trim(),
        hasReturnCurrent: Boolean(window.__r6f.btn('回当前句', '.lecture-audio-player')),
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

    const waitAudioPlaying = async (tag) => {
      await waitFor(
        `合成语音播放中（${tag}）`,
        async () => {
          const st = await snapshotPlayer();
          return st.audio && st.audio.paused === false;
        },
        6000,
        70,
      );
    };

    const setDetails = async (expanded, tag) => {
      const now = await snapshotPlayer();
      if (now.detailsHidden === !expanded) return now;
      await clickButton(expanded ? '展开详情' : '收起详情', '.lecture-audio-player', { after: 220 });
      await waitFor(
        `${expanded ? '展开' : '收起'}详情（${tag}）`,
        async () => {
          const st = await snapshotPlayer();
          return st.detailsHidden === !expanded;
        },
        2500,
        70,
      );
      const after = await snapshotPlayer();
      logStep(`${expanded ? '展开' : '收起'}详情（${tag}）`, {
        detailsHidden: after.detailsHidden,
        playerHeight: after.playerHeight,
      });
      return after;
    };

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
        await sleep(160);
      }
      await sleep(160);
      logStep(`滚到可见区（${tag}）`, { scrollTop: (await snapshotPlayer()).scrollTop });
    };

    const restartFromLineZero = async (mode, tag) => {
      const st = await snapshotPlayer();
      if (st.detailsHidden === true || st.detailsHidden === false) await sleep(40);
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
      if (mode === 'touch') await touchTap(pt.x, pt.y, 40);
      else await mouseClick(pt.x, pt.y, 30);
      await sleep(140);
      await waitFor(
        `第一句从头播放（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time <= 1.1;
        },
        4000,
        70,
      );
      const afterRestart = await snapshotPlayer();
      logStep(`从第一句开始播放（${tag}）`, {
        currentIndex: afterRestart.currentIndex,
        followingIndex: afterRestart.followingIndex,
        followText: afterRestart.followText,
        hasReturnCurrent: afterRestart.hasReturnCurrent,
        audio: afterRestart.audio,
        click: pt ? { hitTag: pt.hitTag, clearance: pt.clearance } : null,
      });
    };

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
      const citation = document.querySelector('.lecture-interject-citation');
      return {
        id: panel?.getAttribute('data-interject-id') ?? null,
        bodyHidden: body ? body.hasAttribute('hidden') : null,
        status: (status?.textContent || '').replace(/\\s+/g, ' ').trim(),
        branch,
        inputFocused: Boolean(input && document.activeElement === input),
        inputValue: input?.value ?? '',
        answerText: (answer?.textContent || '').trim().slice(0, 200),
        citationCount: document.querySelectorAll('.lecture-interject-citation').length,
        citationText: (citation?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
      };
    })()`);

    const waitBranchSaved = async (id) =>
      await waitFor(
        '支线快照落盘',
        async () => {
          const st = await readBranch();
          return st.branch && st.branch.id === id ? st.branch : null;
        },
        3000,
        60,
      );

    const openInterject = async (mode, tag, opts = {}) => {
      const st = await snapshotPlayer();
      const isPlaying = st.audio && st.audio.paused === false;
      const minTime = opts.minTime ?? 0.35;
      const timeOk = st.audio && st.audio.time >= minTime && st.audio.time <= 2.4;
      assertOrProbe(isPlaying && timeOk, `插话前未处在第 1 句约 ${opts.labelTime ?? '1 秒'} 播放位置（${tag}）`, st.audio);
      const pressAt = Date.now();
      const info = await clickButton('插话', '.lecture-audio-player', {
        touch: mode === 'touch',
        holdMs: mode === 'touch' ? 40 : 35,
        after: 0,
      });
      if (mode === 'touch') {
        assertOrProbe(info.width >= 44 && info.height >= 44, `触控插话热区不足 44×44（${tag}）`, info);
      }
      await sleep(35);
      const waitScrollSettled = async (settleTag) => {
        let prev = null;
        for (let i = 0; i < 16; i += 1) {
          const cur = await evaluate(`(() => {
            const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
            return sc ? Math.round(sc.scrollTop) : null;
          })()`);
          if (prev !== null && cur === prev) return;
          prev = cur;
          await sleep(60);
        }
        logStep(`滚动未完全稳定（${settleTag}）`, { prev });
      };
      const early = await snapshotPlayer();
      await waitFor(
        '插话支线创建',
        async () => {
          const b = await readBranch();
          return b.branch ? b : null;
        },
        1500,
        40,
      );
      const opened = await readBranch();
      const anchor = opened.branch?.anchor ?? null;
      logStep(`插话已锁定（${tag}）`, {
        id: opened.id,
        pressedAtWallMs: Date.now() - pressAt,
        paused: early.audio?.paused,
        branches: early.branchCount,
        anchor: anchor
          ? {
              lineIndex: anchor.lineIndex,
              segmentIndex: anchor.segmentIndex,
              localTimeSec: Number(anchor.localTimeSec.toFixed(3)),
              globalTimeSec: Number(anchor.globalTimeSec.toFixed(3)),
              pauseLatencyMs: Number(anchor.pauseLatencyMs.toFixed(2)),
              withinBudget: anchor.withinBudget,
              wasPlaying: anchor.wasPlaying,
            }
          : null,
      });
      assertOrProbe(early.audio?.paused === true && early.branchCount === 1, `插话按下后未暂停并创建单支线（${tag}）`, early);
      assertOrProbe(
        anchor && anchor.withinBudget === true && anchor.pauseLatencyMs <= 100,
        `插话暂停响应超出 100ms（${tag}）`,
        anchor,
      );
      const saved = await waitBranchSaved(opened.id);
      await waitFor(
        `插话输入框自动聚焦可见（${tag}）`,
        async () => {
          const b = await readBranch();
          const view = await snapshotPlayer();
          const inputRect = await evaluate(`(() => {
            const el = document.querySelector('.lecture-interject-input');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
          })()`);
          const focusOk = mode === 'touch' ? true : b.inputFocused;
          return focusOk && inputRect && view.playerBottom !== null && inputRect.bottom <= view.controlsTop + 1 && inputRect.top >= view.playerBottom - 1;
        },
        2500,
        70,
      ).catch(async (err) => {
        const b = await readBranch();
        logStep(`插话输入框聚焦诊断（${tag}）`, {
          inputFocused: b.inputFocused,
          view: await snapshotPlayer(),
          error: err.message,
        });
        if (PROBE && !b.inputFocused) {
          await evaluate(`document.querySelector('.lecture-interject-input')?.focus({ preventScroll: true })`);
        }
      });
      await waitScrollSettled(tag);
      return { ...opened, saved, anchor };
    };

    const typeQuestion = async (question, tag, mode = 'mouse') => {
      let before = await readBranch();
      if (!before.inputFocused) {
        // 触屏下用手指真实点输入框取得焦点（桌面若自动聚焦失败也走真实点击）
        await clickButton('插话问题（默认文字输入）', '.lecture-interject', { touch: mode === 'touch', after: 160 }).catch(async () => {
          await realClick(`document.querySelector('.lecture-interject-input')`, `插话输入框（${tag}）`, { touch: mode === 'touch', after: 160 });
        });
        before = await readBranch();
      }
      assertOrProbe(before.inputFocused, `插话输入框未聚焦（${tag}）`, { inputFocused: before.inputFocused });
      if (!before.inputFocused) await evaluate(`document.querySelector('.lecture-interject-input')?.focus()`);
      await send('Input.insertText', { text: question });
      await waitFor(
        '问题真实输入生效',
        async () => (await readBranch()).inputValue === question,
        2000,
        50,
      );
      logStep(`已真实输入问题（${tag}）`, { question });
    };

    const submitShortAnswer = async (mode, tag) => {
      await clickButton('短答核源', '.lecture-interject-ask', {
        touch: mode === 'touch',
        after: 140,
      });
      await waitFor(
        `短答核源回答出现（${tag}）`,
        async () => {
          const b = await readBranch();
          return Boolean(b.answerText) && b.citationCount >= 1 ? b : null;
        },
        5000,
        80,
      );
      const answered = await readBranch();
      logStep(`短答核源完成（${tag}）`, {
        answer: answered.answerText.slice(0, 110),
        citations: answered.citationCount,
        citation: answered.citationText.slice(0, 100),
      });
      return answered;
    };

    const readAnswerAndBackToTop = async (tag) => {
      const geom = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const bar = document.querySelector('.lecture-audio-player')?.getBoundingClientRect();
        const controls = document.querySelector('.lecture-controls')?.getBoundingClientRect();
        const scR = sc?.getBoundingClientRect();
        if (!sc || !bar || !controls || !scR) return null;
        return {
          x: Math.round(scR.left + scR.width / 2),
          y: Math.round((bar.bottom + controls.top) / 2),
          barBottom: Math.round(bar.bottom),
          controlsTop: Math.round(controls.top),
        };
      })()`);
      assertOrProbe(Boolean(geom), `缺少中栏滚动几何（${tag}）`, geom);
      if (!geom) return null;
      const initial = await snapshotPlayer();
      let citationSeen = null;
      for (let i = 0; i < 14; i += 1) {
        await wheelAt(geom.x, geom.y, 260);
        if (i < 2) await sleep(80);
        const info = await evaluate(`(() => {
          const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
          const citation = document.querySelector('.lecture-interject-citation');
          const answer = document.querySelector('.lecture-interject-answer');
          const bar = document.querySelector('.lecture-audio-player')?.getBoundingClientRect();
          const controls = document.querySelector('.lecture-controls')?.getBoundingClientRect();
          const cr = citation?.getBoundingClientRect();
          const ar = answer?.getBoundingClientRect();
          return {
            scrollTop: sc?.scrollTop ?? null,
            citation: cr ? { top: Math.round(cr.top), bottom: Math.round(cr.bottom) } : null,
            answer: ar ? { top: Math.round(ar.top), bottom: Math.round(ar.bottom) } : null,
            barBottom: bar ? Math.round(bar.bottom) : null,
            controlsTop: controls ? Math.round(controls.top) : null,
          };
        })()`);
        if (info.citation && info.barBottom !== null && info.controlsTop !== null) {
          const cy = (info.citation.top + info.citation.bottom) / 2;
          if (cy > info.barBottom + 6 && cy < info.controlsTop - 6) {
            citationSeen = info;
            break;
          }
        }
        citationSeen = info;
      }
      logStep(`滚读回答与引用（${tag}）`, { initialScrollTop: initial.scrollTop, seen: citationSeen });
      assertOrProbe(
        Boolean(citationSeen && citationSeen.citation && citationSeen.barBottom !== null && citationSeen.controlsTop !== null &&
          citationSeen.citation.top >= citationSeen.barBottom - 1 && citationSeen.citation.bottom <= citationSeen.controlsTop + 1),
        `滚轮未能读完回答与引用（${tag}）`,
        citationSeen,
      );
      let back = null;
      for (let i = 0; i < 28; i += 1) {
        await wheelAt(geom.x, geom.y, -120);
        const info = await evaluate(`(() => {
          const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
          const head = document.querySelector('.lecture-interject-head');
          const bar = document.querySelector('.lecture-audio-player')?.getBoundingClientRect();
          const controls = document.querySelector('.lecture-controls')?.getBoundingClientRect();
          const hr = head?.getBoundingClientRect();
          const btn = window.__r6f.btn('回正篇', '.lecture-interject-head-actions');
          return {
            scrollTop: sc ? Math.round(sc.scrollTop) : null,
            head: hr ? { top: Math.round(hr.top), bottom: Math.round(hr.bottom) } : null,
            barBottom: bar ? Math.round(bar.bottom) : null,
            controlsTop: controls ? Math.round(controls.top) : null,
            btn: btn ? window.__r6f.hitInfo(btn) : null,
          };
        })()`);
        back = info;
        if (
          info.head && info.barBottom !== null && info.controlsTop !== null &&
          info.head.top >= info.barBottom - 1 &&
          info.head.bottom <= info.controlsTop + 1 &&
          info.btn && info.btn.hittable
        ) {
          break;
        }
      }
      logStep(`滚回支线顶部（${tag}）`, {
        scrollTop: back?.scrollTop,
        head: back?.head,
        button: back?.btn ? { top: back.btn.top, bottom: back.btn.bottom, hittable: back.btn.hittable } : null,
      });
      assertOrProbe(Boolean(back && back.btn && back.btn.hittable), `未能滚回支线顶部手动点回正篇（${tag}）`, back);
      return back;
    };

    const observeRestoredStable = async (startAt, timeoutMs = 2600) => {
      let prev = null;
      let stable = null;
      const timeline = [];
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        let snap;
        try {
          snap = await snapshotPlayer();
        } catch {
          break;
        }
        snap.atMs = Date.now() - startAt;
        const ready =
          snap.phase === 'restored' &&
          snap.bodyHidden === true &&
          snap.status.includes('已回正篇') &&
          snap.audio &&
          snap.audio.paused === false;
        if (ready && prev && prev.phase === 'restored' && prev.bodyHidden === true &&
          Math.abs((prev.playerHeight ?? 0) - (snap.playerHeight ?? 0)) <= 1 &&
          Math.abs((prev.scrollHeight ?? 0) - (snap.scrollHeight ?? 0)) <= 1) {
          const firstStableAtMs = snap.atMs;
          await sleep(180);
          let finalSnap = await snapshotPlayer();
          finalSnap.atMs = Date.now() - startAt;
          finalSnap.firstStableAtMs = firstStableAtMs;
          stable = finalSnap;
          timeline.push({ atMs: finalSnap.atMs, firstStableAtMs, phase: finalSnap.phase, scrollTop: finalSnap.scrollTop, fullyInBand: finalSnap.fullyInBand, playerHeight: finalSnap.playerHeight });
          break;
        }
        if (!prev || prev.phase !== snap.phase || prev.bodyHidden !== snap.bodyHidden || prev.fullyInBand !== snap.fullyInBand || prev.scrollTop !== snap.scrollTop) {
          timeline.push({
            atMs: snap.atMs,
            phase: snap.phase,
            bodyHidden: snap.bodyHidden,
            scrollTop: snap.scrollTop,
            currentIndex: snap.currentIndex,
            followingIndex: snap.followingIndex,
            fullyInBand: snap.fullyInBand,
            visiblePx: snap.visiblePx,
            playerHeight: snap.playerHeight,
            paused: snap.audio?.paused,
          });
        }
        prev = snap;
        await sleep(28);
      }
      return { stable, last: prev, timeline };
    };

    const captureReturnAfterClick = async (tag, anchor, opts = {}) => {
      const startAt = Date.now();
      const expr = `window.__r6f.btn('回正篇', '.lecture-interject-head-actions')`;
      let clickInfo = null;
      if (opts.manualScroll) {
        // 主测按用户当前滚到的支线位置直接真实点击，不用 findTarget 二次滚动改掉复现条件
        clickInfo = await evaluate(`(() => { const el = ${expr}; return el ? window.__r6f.hitInfo(el) : null; })()`);
        assertOrProbe(Boolean(clickInfo && clickInfo.hittable && clickInfo.inViewport && !clickInfo.disabled), `支线顶部回正篇不可真实命中（${tag}）`, clickInfo);
        if (clickInfo && clickInfo.hittable) {
          if (opts.touch) await touchTap(clickInfo.x, clickInfo.y, 40);
          else await mouseClick(clickInfo.x, clickInfo.y, 30);
        }
      } else {
        clickInfo = await clickButton('回正篇', '.lecture-interject-head-actions', { after: 0, touch: opts.touch });
        if (!clickInfo.hittable) logStep(`回正篇点击诊断（${tag}）`, clickInfo);
      }
      return await finishRestoreObservation(tag, anchor, startAt, opts);
    };

    const finishRestoreObservation = async (tag, anchor, startAt, opts = {}) => {
      const observed = await observeRestoredStable(startAt, opts.timeoutMs ?? 2600);
      const snap = observed.stable || observed.last;
      const restore = snap?.restore ?? null;
      const status = snap?.status ?? '';
      const m = status.match(/误差\s*([0-9.]+)\s*秒/);
      const uiError = m ? Number(m[1]) : null;
      const segMatch = (snap?.waveHead || '').match(/第\s*(\d+)\s*片/);
      const segmentNo = segMatch ? Number(segMatch[1]) : null;
      const actualGlobal = segmentNo !== null && snap?.audio ? (segmentNo - 1) * LECTURE_TONE_SEC + snap.audio.time : null;
      const actualError = actualGlobal !== null && anchor ? Math.abs(actualGlobal - anchor.globalTimeSec) : null;
      logStep(`回正篇恢复实测（${tag}）`, {
        elapsedMs: snap?.atMs ?? null,
        status,
        playerHeight: snap?.playerHeight ?? null,
        scrollTop: snap?.scrollTop ?? null,
        line: snap?.lineRect ?? null,
        band: [snap?.bandTop, snap?.bandBottom],
        visiblePx: snap?.visiblePx ?? null,
        fullyInBand: snap?.fullyInBand ?? null,
        currentIndex: snap?.currentIndex,
        followingIndex: snap?.followingIndex,
        audio: snap?.audio ?? null,
        waveHead: (snap?.waveHead || '').slice(0, 60),
        uiError,
        actualError: actualError === null ? null : Number(actualError.toFixed(3)),
        anchorGlobal: anchor ? Number(anchor.globalTimeSec.toFixed(3)) : null,
        restore: restore
          ? {
              audioRestored: restore.audioRestored,
              withinTolerance: restore.withinTolerance,
              errorSec: restore.errorSec,
              played: restore.played,
              segmentIndex: restore.segmentIndex,
              localTimeSec: restore.localTimeSec,
            }
          : null,
        authError: null,
      });
      assertOrProbe(Boolean(observed.stable), `回正篇后支线收起与播放器高度未稳定或未续播（${tag}）`, {
        last: observed.last,
        timeline: observed.timeline,
      });
      assertOrProbe(snap && snap.phase === 'restored' && snap.collapsed === true && snap.bodyHidden === true, `回正篇后支线未收起（${tag}）`, snap);
      assertOrProbe(
        restore && restore.audioRestored === true && restore.withinTolerance === true && restore.errorSec <= 1,
        `恢复误差超限（${tag}）`,
        restore,
      );
      assertOrProbe(uiError !== null && uiError <= 1, `界面恢复误差超限（${tag}）`, { uiError, status });
      assertOrProbe(actualError !== null && actualError <= 1, `真实续播位置误差超限（${tag}）`, { actualError, segmentNo, audio: snap?.audio, anchor });
      assertOrProbe(snap.audio && snap.audio.paused === false, `回正篇后未继续播放（${tag}）`, { audio: snap?.audio, restore });
      return { snap, observed, restore, uiError, actualError, segmentNo, actualGlobal };
    };

    const assertCurrentLineVisible = (res, tag, { full = true } = {}) => {
      const s = res.snap;
      const anchorLine = res.snap?.anchor?.lineIndex ?? 0;
      const ok =
        s &&
        s.currentIndex === anchorLine &&
        s.followingIndex === anchorLine &&
        s.overlapBand &&
        (full ? s.fullyInBand : s.visiblePx >= Math.min(s.lineRect?.height ?? 0, 24));
      assertOrProbe(ok, `回正篇后当前句高亮未立即露在播放条与底栏之间（${tag}）`, {
        currentIndex: s?.currentIndex,
        followingIndex: s?.followingIndex,
        lineRect: s?.lineRect,
        band: [s?.bandTop, s?.bandBottom],
        visiblePx: s?.visiblePx,
        fullyInBand: s?.fullyInBand,
        scrollTop: s?.scrollTop,
        elapsedMs: s?.atMs,
      });
      return ok;
    };

    const manualReturnFlow = async (tag, { detailsExpanded }) => {
      await setDetails(detailsExpanded, tag);
      await restartFromLineZero('mouse', tag);
      await waitFor(
        '第一句播放约 1 秒（' + tag + '）',
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time >= 0.85 && s.audio.time <= 2.2;
        },
        3000,
        45,
      );
      const before = await snapshotPlayer();
      logStep(`主测播放位置（${tag}）`, { audio: before.audio, detailsHidden: before.detailsHidden });
      const opened = await openInterject('mouse', tag, { minTime: 0.8, labelTime: '1 秒' });
      await typeQuestion('召回率的分母是什么？', tag);
      await submitShortAnswer('mouse', tag);
      await readAnswerAndBackToTop(tag);
      const res = await captureReturnAfterClick(tag, opened.saved.anchor, { manualScroll: true });
      assertCurrentLineVisible(res, tag, { full: true });
      const final = await snapshotPlayer();
      assertOrProbe(final.bodyHidden === true && final.branchId === opened.id, `回正篇后支线状态异常（${tag}）`, final);
      return res;
    };

    const directReturnFlow = async (mode, tag) => {
      await restartFromLineZero(mode, tag);
      await waitFor(
        `第一句播放约 0.8 秒（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time >= 0.55 && s.audio.time <= 2.2;
        },
        3000,
        45,
      );
      const preOpen = await snapshotPlayer();
      logStep(`直接返回插话前跟随状态（${tag}）`, {
        followText: preOpen.followText,
        hasReturnCurrent: preOpen.hasReturnCurrent,
        audio: preOpen.audio,
      });
      const wasPausedFollow = preOpen.hasReturnCurrent === true;
      const opened = await openInterject(mode, tag);
      const postOpen = await snapshotPlayer();
      logStep(`直接返回插话后跟随状态（${tag}）`, {
        followText: postOpen.followText,
        hasReturnCurrent: postOpen.hasReturnCurrent,
        inputFocused: (await readBranch()).inputFocused,
      });
      const res = await captureReturnAfterClick(tag, opened.saved.anchor, { touch: mode === 'touch' });
      if (wasPausedFollow) {
        // 测试翻稿已暂停跟随时：回正篇保留原位置与“回当前句”，再真实点击“回当前句”应能看到当前句
        const restored = res.snap;
        assertOrProbe(
          restored.hasReturnCurrent === true && restored.followText.includes('自动跟随已暂停'),
          `暂停跟随后回正篇未保留用户选择与回当前句（${tag}）`,
          { followText: restored.followText, hasReturnCurrent: restored.hasReturnCurrent, scrollTop: restored.scrollTop },
        );
        await clickButton('回当前句', '.lecture-audio-player', { touch: mode === 'touch', after: 320 });
        await sleep(260);
        const afterReturn = await snapshotPlayer();
        logStep(`回当前句定位实测（${tag}）`, {
          followText: afterReturn.followText,
          hasReturnCurrent: afterReturn.hasReturnCurrent,
          scrollTop: afterReturn.scrollTop,
          line: afterReturn.lineRect,
          band: [afterReturn.bandTop, afterReturn.bandBottom],
          visiblePx: afterReturn.visiblePx,
          fullyInBand: afterReturn.fullyInBand,
        });
        assertOrProbe(
          afterReturn.fullyInBand === true && afterReturn.visiblePx >= Math.min(afterReturn.lineRect?.height ?? 0, 24),
          `点击回当前句后当前句未进入可见区（${tag}）`,
          { lineRect: afterReturn.lineRect, band: [afterReturn.bandTop, afterReturn.bandBottom], visiblePx: afterReturn.visiblePx, scrollTop: afterReturn.scrollTop },
        );
        return res;
      }
      assertCurrentLineVisible(res, tag, { full: true });
      return res;
    };

    const cancelFlow = async (tag) => {
      await restartFromLineZero('mouse', tag);
      await waitFor(
        `第一句播放约 0.7 秒（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time >= 0.5 && s.audio.time <= 2.2;
        },
        3000,
        45,
      );
      const opened = await openInterject('mouse', tag);
      await typeQuestion('召回率的分母是什么？', tag);
      await clickButton('取消插话', '.lecture-interject-ask', { after: 160 });
      const canceled = await readBranch();
      logStep(`取消插话实测（${tag}）`, {
        phase: canceled.branch?.phase,
        textKept: (canceled.branch?.question || '').includes('召回率'),
        status: canceled.status.slice(0, 80),
      });
      assertOrProbe(canceled.branch?.phase === 'canceled', `取消后支线状态异常（${tag}）`, canceled.branch?.phase);
      const res = await captureReturnAfterClick(tag, opened.saved.anchor, {});
      assertCurrentLineVisible(res, tag, { full: true });
      return res;
    };

    const failFlow = async (tag) => {
      await restartFromLineZero('mouse', tag);
      await waitFor(
        `第一句播放约 0.7 秒（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time >= 0.5 && s.audio.time <= 2.2;
        },
        3000,
        45,
      );
      const opened = await openInterject('mouse', tag);
      await typeQuestion('召回率的分母是什么？', tag);
      await submitShortAnswer('mouse', tag);
      audioMock.mode = 'fail';
      try {
        await clickButton('合成短答语音', '.lecture-interject-audio-block', { after: 140 });
        await waitFor(
          `短答合成失败状态（${tag}）`,
          async () => {
            const b = await readBranch();
            return b.status.includes('合成失败') && Boolean(b.answerText) ? b : null;
          },
          5000,
          80,
        );
        const failed = await readBranch();
        const audioPresent = await evaluate(`Boolean(document.querySelector('.lecture-interject-audio-element'))`);
        logStep(`合成失败保留文字（${tag}）`, {
          status: failed.status.slice(0, 100),
          answerPresent: Boolean(failed.answerText),
          audioPresent,
        });
        assertOrProbe(audioPresent === false, `合成失败后不应出现短答音轨（${tag}）`, { audioPresent });
      } finally {
        audioMock.mode = 'ok';
      }
      const res = await captureReturnAfterClick(tag, opened.saved.anchor, {});
      assertCurrentLineVisible(res, tag, { full: true });
      return res;
    };

    const autoContinueFlow = async (tag) => {
      await restartFromLineZero('mouse', tag);
      await waitFor(
        `第一句播放约 0.8 秒（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0 && s.audio.time >= 0.55 && s.audio.time <= 2.2;
        },
        3000,
        45,
      );
      const opened = await openInterject('mouse', tag);
      await typeQuestion('召回率的分母是什么？', tag);
      await submitShortAnswer('mouse', tag);
      audioMock.shortDurationSec = 0.85;
      const startAt = Date.now();
      try {
        await clickButton('合成短答语音', '.lecture-interject-audio-block', { after: 120 });
        const ansAudio = await waitFor(
          '短答合成语音就绪',
          async () =>
            await evaluate(`(() => {
              const a = document.querySelector('.lecture-interject-audio-element');
              if (!a || !a.src) return null;
              return { paused: a.paused, ended: a.ended, time: Number(a.currentTime.toFixed(3)), readyState: a.readyState };
            })()`),
          5000,
          70,
        );
        logStep(`短答语音就绪（${tag}）`, ansAudio);
        if (ansAudio.paused && !ansAudio.ended) {
          await clickButton('播放短答语音', '.lecture-interject-audio-block', { after: 100 });
        }
        const res = await finishRestoreObservation(tag, opened.saved.anchor, startAt, { timeoutMs: 6000 });
        assertCurrentLineVisible(res, tag, { full: true });
        const st = await snapshotPlayer();
        logStep(`短答播完自动回正篇（${tag}）`, {
          phase: st.phase,
          synthStatus: st.synthStatus,
          audioLeft: await evaluate(`Boolean(document.querySelector('.lecture-interject-audio-element'))`),
        });
        assertOrProbe(st.phase === 'restored' && st.synthStatus === 'ended', `短答播完未自动回正篇（${tag}）`, {
          phase: st.phase,
          synthStatus: st.synthStatus,
        });
        return res;
      } finally {
        audioMock.shortDurationSec = null;
      }
    };

    const pausedFollowFlow = async (tag) => {
      await restartFromLineZero('mouse', tag);
      await waitFor(
        `第一句播放中（${tag}）`,
        async () => {
          const s = await snapshotPlayer();
          return s.audio && s.audio.paused === false && s.followingIndex === 0;
        },
        3000,
        50,
      );
      const pt = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const sr = sc.getBoundingClientRect();
        onmouse: {
          const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
          const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
          const cy = (bar.bottom + controls.top) / 2;
          const lines = Array.from(document.querySelectorAll('.lecture-line'));
          for (const line of lines) {
            const r = line.getBoundingClientRect();
            if (r.height > 0 && r.top + r.height / 2 > bar.bottom + 12 && r.top + r.height / 2 < controls.top - 12) {
              return { x: Math.round(sr.left + sr.width / 2), y: Math.round(cy) };
            }
          }
        }
        return { x: Math.round(sr.left + sr.width / 2), y: Math.round(sr.top + sr.height / 2) };
      })()`);
      await wheelAt(pt.x, pt.y, 420);
      await sleep(260);
      const pausedState = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        return {
          scrollTop: sc ? Math.round(sc.scrollTop) : null,
          followText: ((document.querySelector('.lecture-audio-player .lecture-follow-status')?.textContent || document.querySelector('.lecture-audio-status-row .lecture-follow-status')?.textContent || '')).replace(/\\s+/g, ' ').trim(),
          hasReturn: Boolean(window.__r6f.btn('回当前句', '.lecture-audio-player')),
          followingIndex: Array.from(document.querySelectorAll('.lecture-line')).findIndex((l) => l.classList.contains('is-following')),
        };
      })()`);
      logStep(`手动翻稿暂停跟随（${tag}）`, pausedState);
      assertOrProbe(
        pausedState.hasReturn && pausedState.followText.includes('自动跟随已暂停'),
        `手动翻稿未暂停逐句跟随或缺少回当前句（${tag}）`,
        pausedState,
      );
      const opened = await openInterject('mouse', tag);
      await typeQuestion('召回率的分母是什么？', tag);
      await submitShortAnswer('mouse', tag);
      // 输入框保持焦点；Shift+Tab 退一步到回正篇，再用真实滚轮翻到后文，焦点仍留在回正篇上，用 Enter 激活
      const inputFocusedNow = await evaluate(`document.activeElement === document.querySelector('.lecture-interject-input')`);
      if (!inputFocusedNow) await evaluate(`document.querySelector('.lecture-interject-input')?.focus({ preventScroll: true })`);
      await pressTab(true);
      const focusedBack = await evaluate(`({
        tag: document.activeElement?.tagName || '',
        text: (document.activeElement?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30),
      })`);
      logStep(`键盘聚焦回正篇（${tag}）`, focusedBack);
      assertOrProbe(focusedBack.tag === 'BUTTON' && focusedBack.text === '回正篇', `Shift+Tab 未聚焦回正篇（${tag}）`, focusedBack);
      // 用真实滚轮翻到后文，焦点仍留在回正篇上
      const readPoint = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const sr = sc.getBoundingClientRect();
        const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
        const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
        return { x: Math.round(sr.left + sr.width / 2), y: Math.round((bar.bottom + controls.top) / 2) };
      })()`);
      for (let i = 0; i < 14; i += 1) {
        await wheelAt(readPoint.x, readPoint.y, 260);
        const lineZeroVisible = await evaluate(`(() => {
          const line = document.querySelector('.lecture-line');
          const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
          const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
          if (!line) return false;
          const r = line.getBoundingClientRect();
          return r.bottom > bar.bottom && r.top < controls.top;
        })()`);
        if (!lineZeroVisible && i >= 1) break;
      }
      await sleep(220);
      const beforeReturn = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const lines = Array.from(document.querySelectorAll('.lecture-line'));
        const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
        const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
        const visible = [];
        lines.forEach((l, i) => {
          const r = l.getBoundingClientRect();
          if (r.bottom > bar.bottom && r.top < controls.top) visible.push(i);
        });
        const active = document.activeElement;
        return {
          scrollTop: sc ? Math.round(sc.scrollTop) : null,
          visibleLines: visible.slice(0, 4),
          activeTag: active?.tagName || '',
          activeText: (active?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 20),
        };
      })()`);
      logStep(`回正篇前保留翻稿位置（${tag}）`, beforeReturn);
      assertOrProbe(beforeReturn.activeText === '回正篇' && beforeReturn.visibleLines.length > 0 && !beforeReturn.visibleLines.includes(0), `翻稿未保留到后文或焦点丢失（${tag}）`, beforeReturn);
      const startAt = Date.now();
      await keyboardActivate('Enter');
      const res = await finishRestoreObservation(tag, opened.saved.anchor, startAt, { timeoutMs: 2600 });
      // 即使旧代码在回正篇时启动平滑拉回，也等动画充分结束后再判断是否保留用户翻稿位置
      await sleep(700);
      const after = await snapshotPlayer();
      const afterVisible = await evaluate(`(() => {
        const lines = Array.from(document.querySelectorAll('.lecture-line'));
        const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
        const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
        const visible = [];
        lines.forEach((l, i) => {
          const r = l.getBoundingClientRect();
          if (r.bottom > bar.bottom && r.top < controls.top) visible.push(i);
        });
        return visible.slice(0, 6);
      })()`);
      logStep(`暂停跟随时回正篇（${tag}）`, {
        scrollTopBefore: beforeReturn.scrollTop,
        scrollTopAfter: after.scrollTop,
        hasReturnCurrent: after.hasReturnCurrent,
        followText: after.followText,
        fullyInBand: after.fullyInBand,
        visiblePx: after.visiblePx,
        visibleLinesAfter: afterVisible,
        audio: after.audio,
      });
      assertOrProbe(
        after.hasReturnCurrent === true && after.followText.includes('自动跟随已暂停'),
        `暂停跟随时回正篇未保留回当前句入口（${tag}）`,
        { hasReturnCurrent: after.hasReturnCurrent, followText: after.followText },
      );
      assertOrProbe(
        !after.fullyInBand &&
          after.visiblePx < Math.max(1, (after.lineRect?.height ?? 0) * 0.4) &&
          afterVisible.some((i) => i >= 2),
        `暂停跟随时回正篇被强制拉回当前句（${tag}）`,
        { before: beforeReturn, after: { scrollTop: after.scrollTop, fullyInBand: after.fullyInBand, visiblePx: after.visiblePx, visibleLinesAfter: afterVisible, lineRect: after.lineRect, band: [after.bandTop, after.bandBottom] } },
      );
      const backExpr = `window.__r6f.btn('回当前句', '.lecture-audio-player')`;
      const backPt = await findTarget(backExpr, `回当前句（${tag}）`);
      assertOrProbe(backPt.hittable && !backPt.disabled, `回当前句按钮不可用（${tag}）`, backPt);
      await mouseClick(backPt.x, backPt.y, 30);
      await sleep(680);
      const returned = await snapshotPlayer();
      logStep(`点击回当前句（${tag}）`, {
        hasReturnCurrent: returned.hasReturnCurrent,
        fullyInBand: returned.fullyInBand,
        visiblePx: returned.visiblePx,
        lineRect: returned.lineRect,
        band: [returned.bandTop, returned.bandBottom],
      });
      assertOrProbe(
        returned.hasReturnCurrent === false && returned.fullyInBand === true,
        `回当前句未把当前句露在安全区（${tag}）`,
        returned,
      );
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
        rect: { top: Number(r.top.toFixed(1)), bottom: Number(r.bottom.toFixed(1)), height: Number(r.height.toFixed(1)), left: Number(r.left.toFixed(1)), right: Number(r.right.toFixed(1)) },
        bandTop: topBound,
        bandBottom: bottomBound,
        clearanceTop: Number((r.top - topBound).toFixed(1)),
        clearanceBottom: Number((bottomBound - r.bottom).toFixed(1)),
        fullyInBand: r.top >= topBound && r.bottom <= bottomBound,
        visiblePx: Math.round(Math.max(0, Math.min(r.bottom, bottomBound) - Math.max(r.top, topBound))),
        hitIsActive: Boolean(hit && (hit === active || active.contains(hit))),
        hitTag: hit ? hit.tagName : null,
        matchesFocusVisible: active.matches(':focus-visible'),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineOffset: cs.outlineOffset,
        scrollTop: Math.round(sc.scrollTop),
      };
    })()`);

    const focusPlaybackControl = async (tag) => {
      // 双击播放/暂停主控件：第一次暂停、第二次续播，真实鼠标点击后焦点留在播放控件上
      const primaryExpr = `document.querySelector('.lecture-audio-controls .btn-primary')`;
      const before = await snapshotPlayer();
      if (!before.audio || before.audio.paused) {
        await clickButton('播放合成语音', '.lecture-audio-player', { after: 120 }).catch(() => {});
      }
      await realClick(primaryExpr, `播放控件（${tag}）`, { after: 140 });
      await realClick(primaryExpr, `播放控件续播（${tag}）`, { after: 180 });
      await waitAudioPlaying(tag);
      const focused = await evaluate(`(() => {
        const active = document.activeElement;
        const primary = document.querySelector('.lecture-audio-controls .btn-primary');
        return { isPrimary: active === primary, text: (active?.textContent || '').replace(/\\s+/g, ' ').trim(), tag: active?.tagName || '' };
      })()`);
      logStep(`焦点位于播放控件（${tag}）`, focused);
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
      return interjectFocus;
    };

    const keyboardFlow = async (tag, activationKey) => {
      await restartFromLineZero('mouse', tag);
      await focusPlaybackControl(tag);
      const pressAt = Date.now();
      await keyboardActivate(activationKey);
      const opened = await waitFor(
        `键盘激活插话创建支线（${tag}/${activationKey}）`,
        async () => {
          const b = await readBranch();
          const v = await snapshotPlayer();
          return b.branch && b.id ? { b, v } : null;
        },
        2000,
        40,
      );
      const saved = await waitBranchSaved(opened.b.id);
      logStep(`键盘${activationKey}打开插话（${tag}）`, {
        wallMs: Date.now() - pressAt,
        paused: opened.v.audio?.paused,
        branches: opened.v.branchCount,
        pauseLatencyMs: saved?.anchor?.pauseLatencyMs,
        withinBudget: saved?.anchor?.withinBudget,
      });
      assertOrProbe(opened.v.audio?.paused === true && opened.v.branchCount === 1, `键盘${activationKey}未暂停并打开单支线（${tag}）`, opened.v);
      assertOrProbe(saved?.anchor?.withinBudget === true && saved.anchor.pauseLatencyMs <= 100, `键盘打开插话暂停超 100ms（${tag}）`, saved?.anchor);
      await waitFor(
        `键盘打开后输入框聚焦（${tag}）`,
        async () => (await readBranch()).inputFocused,
        2000,
        50,
      );
      const question = '召回率的分母是什么？';
      await send('Input.insertText', { text: question });
      await waitFor('键盘打开后问题输入生效', async () => (await readBranch()).inputValue === question, 2000, 50);
      await pressTab(false);
      const focusSubmit = await focusMetrics();
      logStep(`Tab 落到短答核源焦点实测（${tag}）`, focusSubmit);
      assertOrProbe(
        focusSubmit &&
          focusSubmit.text === '短答核源' &&
          focusSubmit.fullyInBand &&
          focusSubmit.clearanceTop >= 4 &&
          focusSubmit.clearanceBottom >= 4 &&
          focusSubmit.hitIsActive &&
          focusSubmit.outlineStyle !== 'none' &&
          focusSubmit.outlineWidth !== '0px' &&
          focusSubmit.matchesFocusVisible,
        `短答核源键盘焦点被遮挡（${tag}）`,
        focusSubmit,
      );
      await pressTab(true);
      const backTextarea = await evaluate(`({
        tag: document.activeElement?.tagName || '',
        cls: typeof document.activeElement?.className === 'string' ? document.activeElement.className : '',
      })`);
      await pressTab(true);
      const focusReturn = await focusMetrics();
      logStep(`Shift+Tab 回到回正篇焦点实测（${tag}）`, { backTextarea, focusReturn });
      assertOrProbe(backTextarea.tag === 'TEXTAREA', `短答核源 Shift+Tab 未先回到输入框（${tag}）`, backTextarea);
      assertOrProbe(
        focusReturn &&
          focusReturn.text === '回正篇' &&
          focusReturn.fullyInBand &&
          focusReturn.clearanceTop >= 4 &&
          focusReturn.clearanceBottom >= 4 &&
          focusReturn.hitIsActive &&
          focusReturn.outlineStyle !== 'none' &&
          focusReturn.outlineWidth !== '0px' &&
          focusReturn.matchesFocusVisible,
        `回正篇键盘焦点被顶部播放器或底栏遮挡（${tag}）`,
        focusReturn,
      );
      if (activationKey === 'Enter') {
        const startAt = Date.now();
        await keyboardActivate('Enter');
        const res = await finishRestoreObservation(tag, saved.anchor, startAt, { timeoutMs: 2600 });
        assertCurrentLineVisible(res, tag, { full: true });
      } else {
        // 空格激活场景：从回正篇取消支线并返回，保持可继续测试
        await clickButton('取消插话', '.lecture-interject-ask', { after: 120 }).catch(() => {});
        await sleep(260);
        const backInfo = await findTarget(`window.__r6f.btn('回正篇', '.lecture-interject-head-actions')`, `回正篇清理（${tag}）`);
        assertOrProbe(backInfo.hittable, `空格场景清理回正篇不可命中（${tag}）`, backInfo);
        if (backInfo.hittable) {
          const startAt = Date.now();
          await mouseClick(backInfo.x, backInfo.y, 30);
          await finishRestoreObservation(tag, saved.anchor, startAt, { timeoutMs: 2200 });
        }
      }
    };

    const viewportRecheck = async (width, height, opts = {}) => {
      const tag = `${width}x${height}`;
      const mode = opts.touch ? 'touch' : 'mouse';
      await setViewport(width, height, opts);
      const layout = await snapshotPlayer();
      logStep(`视口复查布局（${tag}）`, {
        inner: `${layout.innerWidth}x${layout.innerHeight}`,
        theme: layout.theme,
        rootOverflowX: layout.rootOverflowX,
        rootOverflowY: layout.rootOverflowY,
        playerHeight: layout.playerHeight,
        band: [layout.bandTop, layout.bandBottom],
        detailsHidden: layout.detailsHidden,
      });
      assertOrProbe(layout.rootOverflowX <= 0 && layout.rootOverflowY <= 0, `视口复查整页溢出（${tag}）`, layout);
      assertOrProbe(layout.playerHeight !== null && layout.playerHeight <= 240 && layout.controlsTop !== null && layout.playerBottom <= layout.controlsTop, `视口复查播放条过高或遮挡底栏（${tag}）`, layout);
      if (layout.detailsHidden === false) await setDetails(false, tag);
      const res = await directReturnFlow(mode, `${tag}-直接返回`);
      const final = await snapshotPlayer();
      assertOrProbe(
        final.rootOverflowX <= 0 && final.rootOverflowY <= 0 &&
          (mode === 'touch' ? true : final.fullyInBand),
        `视口复查回正篇后布局异常（${tag}）`,
        final,
      );
    };

    // ============ 启动与默认演示资料 / 深墨主题 ============
    await setViewport(1366, 768);
    await send('Page.navigate', { url: `${server.baseUrl}/` });
    await waitAppReady();
    await realClick(`document.querySelector('[data-settings]')`, '打开设置');
    await realClick(`document.querySelector('[data-setting="2"]')`, '打开外观选项');
    const themeBefore = await evaluate(`(() => {
      const b = document.querySelector('[data-appearance="dark"]');
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        label: b?.getAttribute('aria-label') || '',
        btn: b ? window.__r6f.hitInfo(b) : null,
      };
    })()`);
    if (themeBefore.theme !== 'dark') {
      assertOrProbe(Boolean(themeBefore.btn && themeBefore.btn.hittable), '未找到可真实点击的深墨主题按钮', themeBefore);
      if (themeBefore.btn && themeBefore.btn.hittable) {
        await mouseClick(themeBefore.btn.x, themeBefore.btn.y, 30);
        await sleep(200);
      }
    }
    const themeNow = await evaluate(`({
      theme: document.documentElement.getAttribute('data-theme'),
      selected: document.querySelector('[data-appearance="dark"]')?.getAttribute('aria-pressed') || '',
    })`);
    logStep('主题切换深墨', themeNow);
    assertOrProbe(themeNow.theme === 'dark' && themeNow.selected === 'true', '未能切换到深色', themeNow);
    await realClick(`document.querySelector('[data-settings-close]')`, '收起外观选项');

    const demoSeeds = ['筛查规则复盘笔记', '错题复盘三步法', '抽检记录_100条', '复盘记录样张'];
    const docRows = await evaluate(`Array.from(document.querySelectorAll('.left-panel .doc-row')).map((row) => ({
      title: (row.querySelector('.doc-title')?.textContent || '').trim(),
      checked: row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true',
    }))`);
    logStep('默认演示资料', docRows);
    for (const title of demoSeeds) {
      assertOrProbe(docRows.some((d) => d.title === title), `缺少默认演示资料：${title}`, docRows);
    }
    for (const title of demoSeeds) {
      const row = docRows.find((d) => d.title === title);
      if (row && !row.checked) {
        await realClick(
          `(() => {
            const row = Array.from(document.querySelectorAll('.left-panel .doc-row')).find((r) => (r.querySelector('.doc-title')?.textContent || '').trim() === ${JSON.stringify(title)});
            return row ? row.querySelector('[role="checkbox"]') : null;
          })()`,
          `勾选演示资料 ${title}`,
          { after: 140 },
        );
      }
    }
    const checkedDemo = await evaluate(`Array.from(document.querySelectorAll('.left-panel .doc-row')).filter((row) => row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true').map((row) => (row.querySelector('.doc-title')?.textContent || '').trim())`);
    logStep('演示资料勾选', checkedDemo);
    assertOrProbe(demoSeeds.every((t) => checkedDemo.includes(t)), '默认演示资料未全部勾选', checkedDemo);

    // 打开朗读串讲（实验）并基于默认演示资料编排
    if (!await evaluate(`document.querySelector('[data-experiments]').open`)) {
      await realClick(`document.querySelector('[data-experiments] > summary')`, '更多 · 实验', { after: 160 });
    }
    await realClick(
      `document.querySelector('[data-experiment="lecture"]')`,
      '实验区·朗读串讲（实验）',
      { after: 280 },
    );
    await waitFor(
      '听讲标签打开',
      async () => await evaluate(`Boolean(document.querySelector('.lecture-page')) || Boolean(document.querySelector('.lecture-cover')) || Boolean(document.querySelector('.lecture-lines'))`),
      12000,
    );
    if (await evaluate(`Boolean(document.querySelector('.lecture-lines')) && !document.querySelector('.lecture-cover')`)) {
      await clickButton('返回封面', '.lecture-page', { after: 220 });
    }
    await waitFor('听讲封面出现', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover'))`), 12000);
    await clickButton('重新编排', '.lecture-cover', { after: 260 });
    await waitFor(
      '演示资料讲稿封面就绪',
      async () => await evaluate(`(() => {
        const cover = document.querySelector('.lecture-cover');
        return Boolean(cover && cover.querySelector('.lecture-cover-info')?.textContent);
      })()`),
      12000,
    );
    const coverInfo = await evaluate(`(() => ({
      title: (document.querySelector('.lecture-cover-title')?.textContent || '').trim(),
      info: (document.querySelector('.lecture-cover-info')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180),
      hasDemoTitle: (document.querySelector('.lecture-cover-info')?.textContent || '').includes('筛查规则复盘笔记'),
    }))()`);
    logStep('默认演示讲稿封面', coverInfo);
    assertOrProbe(coverInfo.hasDemoTitle, '重新编排未依据默认演示资料', coverInfo);
    await clickButton('开始听讲', '.lecture-cover', { after: 260 });
    await waitFor(
      '进入听讲逐句稿',
      async () =>
        await evaluate(`Boolean(document.querySelector('.lecture-audio-player')) && document.querySelectorAll('.lecture-line').length >= 5`),
      12000,
    );
    const lectureInfo = await evaluate(`({
      lineCount: document.querySelectorAll('.lecture-line').length,
      title: (document.querySelector('.lecture-head-title')?.textContent || '').trim(),
      firstLine: (document.querySelector('.lecture-line-text')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
    })`);
    logStep('默认演示讲稿已打开', lectureInfo);

    // 播放本机 6 秒分片测试音，展开详情等全部分片就绪
    await clickButton('播放合成语音', '.lecture-audio-player', { after: 220 });
    await waitFor(
      '全部分片就绪（6 秒测试音）',
      async () => {
        const info = await evaluate(`(() => {
          const segs = Array.from(document.querySelectorAll('.lecture-audio-seg'));
          return { total: segs.length, ready: segs.filter((s) => s.classList.contains('lecture-audio-seg--ready')).length };
        })()`);
        return info.total > 0 && info.ready === info.total ? info : null;
      },
      60000,
      150,
    );
    await sleep(160);
    await setDetails(true, '主测-打开详情');
    const expanded = await snapshotPlayer();
    logStep('打开详情后的播放条', {
      playerHeight: expanded.playerHeight,
      detailsHidden: expanded.detailsHidden,
      audio: expanded.audio,
      waveHead: expanded.waveHead.slice(0, 60),
    });
    // 无头浏览器启动首片解码时偶有短暂暂停：等标签与状态落稳后，仅在确实暂停时用真实点击续播
    let mainStarted = false;
    for (let attempt = 0; attempt < 3 && !mainStarted; attempt += 1) {
      const cur = await snapshotPlayer();
      if (cur.audio?.paused) {
        await sleep(220);
        const label = await evaluate(`(document.querySelector('.lecture-audio-controls .btn-primary')?.textContent || '').replace(/\\s+/g, ' ').trim()`);
        if (label.includes('播放')) {
          await realClick(`document.querySelector('.lecture-audio-controls .btn-primary')`, '主测启动', { after: 160 }).catch(async () => {
            await clickButton('播放已缓存分片', '.lecture-audio-player', { after: 160 });
          });
        }
      }
      const playing = await waitFor(
        `主测开始播放（第 ${attempt + 1} 次）`,
        async () => {
          const st = await snapshotPlayer();
          return st.audio && st.audio.paused === false ? st : null;
        },
        1400,
        60,
      ).catch(() => null);
      if (!playing) continue;
      await sleep(200);
      const stable = await snapshotPlayer();
      if (stable.audio && stable.audio.paused === false) {
        mainStarted = true;
        logStep('主测开始播放稳定', {
          attempt: attempt + 1,
          audio: stable.audio,
          waveHead: stable.waveHead.slice(0, 50),
        });
      }
    }
    assertOrProbe(mainStarted, '主测未能进入稳定播放', await snapshotPlayer());

    // ============ 主测 1：1366×768 深墨，打开详情，读完短答手动回正篇 ============
    const mainOpen = await manualReturnFlow('1366x768-深墨-详情展开', { detailsExpanded: true });
    logStep('主测打开详情手动返回汇总', {
      elapsedMs: mainOpen.snap.atMs,
      lineRect: mainOpen.snap.lineRect,
      band: [mainOpen.snap.bandTop, mainOpen.snap.bandBottom],
      fullyInBand: mainOpen.snap.fullyInBand,
      actualError: mainOpen.actualError,
      uiError: mainOpen.uiError,
    });

    // 主测 2：收起详情后再走一遍读完短答手动回正篇
    const mainCollapsed = await manualReturnFlow('1366x768-深墨-详情收起', { detailsExpanded: false });
    logStep('主测收起详情手动返回汇总', {
      elapsedMs: mainCollapsed.snap.atMs,
      lineRect: mainCollapsed.snap.lineRect,
      band: [mainCollapsed.snap.bandTop, mainCollapsed.snap.bandBottom],
      fullyInBand: mainCollapsed.snap.fullyInBand,
      actualError: mainCollapsed.actualError,
      uiError: mainCollapsed.uiError,
    });

    // ============ 另测：直接返回 / 自动续播 / 取消 / 失败 / 暂停跟随保留 ============
    await directReturnFlow('mouse', '1366x768-直接返回');
    await autoContinueFlow('1366x768-短答播完自动返回');
    await cancelFlow('1366x768-取消');
    await failFlow('1366x768-合成失败');
    await pausedFollowFlow('1366x768-暂停跟随保留');

    // ============ 主测 2：1440×620 键盘 Tab 焦点可见（Enter 与空格） ============
    await setViewport(1440, 620);
    await setDetails(false, '1440x620-键盘准备');
    await keyboardFlow('1440x620-键盘Enter', 'Enter');
    await keyboardFlow('1440x620-键盘Space', 'Space');

    // ============ 六视口复查 ============
    await viewportRecheck(1440, 900);
    await viewportRecheck(1366, 768);
    await viewportRecheck(1280, 720);
    await viewportRecheck(1440, 620);
    await viewportRecheck(390, 844, { mobile: true, touch: true });
    await viewportRecheck(320, 640, { mobile: true, touch: true });

    logStep('汇总(R6 插话复修)', {
      theme: await evaluate(`document.documentElement.getAttribute('data-theme')`),
      lectureLines: lectureInfo.lineCount,
      mainOpenFullyInBand: mainOpen.snap.fullyInBand,
      mainOpenActualError: mainOpen.actualError,
      mainCollapsedFullyInBand: mainCollapsed.snap.fullyInBand,
      mainCollapsedActualError: mainCollapsed.actualError,
      audioMockSynthRequests: audioMock.requests.length,
      guardViolations: guard.violations.length,
      pageErrors: pageErrors.length,
    });
    assertOrProbe(guard.violations.length === 0, '检测到非本机请求或无效地址', guard.violations);
    assertOrProbe(pageErrors.length === 0, '页面出现未捕获异常', pageErrors);
    console.log('R6 插话复修回归完成（仅本机回环、默认演示资料与本地隔离测试音）');
  } finally {
    if (cdp) {
      try {
        await cdp.send('Browser.close');
      } catch {
        // 忽略关闭异常
      }
      cdp.close();
    }
    if (chromeProc && chromeProc.exitCode === null) {
      try {
        chromeProc.kill();
      } catch {
        // 忽略关闭异常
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
  console.error('R6 插话复修检查失败：', err);
  process.exitCode = 1;
});
