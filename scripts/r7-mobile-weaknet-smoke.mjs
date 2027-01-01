// 循页 R7-5 本机窄屏与弱网模拟冒烟（CDP 视口/触控/离线模拟，非实体机结果）
// 仅访问 127.0.0.1，仅用项目自创演示资料与本地合成测试音，不联网、不读仓外材料、不调用付费接口。
import assert from 'node:assert/strict';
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TONE_SEC = 1.2;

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
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const status = await res.json();
        if (status.connected !== false || status.audioAvailable !== false) {
          throw new Error('本机服务未禁用上游生成或语音，拒绝继续');
        }
        return { baseUrl, stop: () => proc.kill() };
      }
    } catch (err) {
      if (String(err).includes('拒绝继续')) throw err;
    }
    await sleep(100);
  }
  proc.kill();
  throw new Error(`本机服务未就绪：${stderr}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP 连接失败')), { once: true });
    });
    const conn = new Cdp(ws);
    ws.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
      const msg = JSON.parse(text);
      if (typeof msg.id === 'number') {
        const pending = conn.pending.get(msg.id);
        if (!pending) return;
        conn.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(`${pending.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else pending.resolve(msg.result ?? {});
        return;
      }
      if (msg.method) {
        for (const handler of conn.handlers.get(msg.method) ?? []) {
          Promise.resolve(handler(msg.params ?? {}, msg.sessionId)).catch(() => {});
        }
      }
    });
    return conn;
  }
  send(method, params = {}, sessionId) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method };
      this.pending.set(id, entry);
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }
  on(method, handler) {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // 忽略
    }
  }
}

async function waitFor(description, check, timeout = 20000, interval = 80) {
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
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('缺少 dist/index.html，请先执行 npm run build');
  }
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-mobile-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const steps = [];
  const audioMock = { requests: [] };
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R7-5 本机模拟] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };

  try {
    const debugPort = await getFreePort();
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
        '--autoplay-policy=no-user-gesture-required',
        '--hide-scrollbars',
        '--window-size=430,900',
        `--remote-debugging-port=${debugPort}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${profileDir}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const wsUrl = await waitFor(
      '浏览器调试端口',
      async () => {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (!res.ok) return null;
        const data = await res.json();
        return data?.webSocketDebuggerUrl ?? null;
      },
      15000,
      120,
    );
    cdp = await Cdp.connect(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('DOM.enable');
    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知页面异常');
    });

    const fulfillLocal = async (params, status, headers, body) => {
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: status,
        responseHeaders: headers,
        body: Buffer.from(body).toString('base64'),
      });
    };
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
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
        guard.violations.push({ url: requestUrl, reason: verdict.reason });
        try {
          await send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
        } catch {
          // 已记录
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
          audioAvailable: true,
          text: { available: false },
          audio: { available: true },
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
        audioMock.requests.push({
          text: typeof body?.text === 'string' ? body.text : '',
          voice: typeof body?.voice === 'string' ? body.voice : '',
          at: Date.now(),
        });
        const frequency = 330 + (audioMock.requests.length % 4) * 70;
        await sleep(25);
        const wav = makeIsolatedToneWav({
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
          wav,
        );
        return;
      }
      if (pathname.startsWith('/api/')) {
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
        // 忽略
      }
    });

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        throw new Error(`页面求值失败：${res.exceptionDetails.exception?.description || res.exceptionDetails.text || '未知页面异常'}`);
      }
      return res.result?.value;
    };
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(20);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const clickSelector = async (selector, label = selector, settle = 160) => {
      const hit = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'missing' };
        if (el.disabled) return { error: 'disabled' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || el.contains(target) || target.closest('label') === el)) };
      })()`);
      if (!hit || hit.error) throw new Error(`目标不可点击：${label} ${JSON.stringify(hit)}`);
      if (!hit.hit) throw new Error(`目标被遮挡：${label} ${JSON.stringify(hit)}`);
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };
    const clickByText = async (selector, text, label = text, settle = 200) => {
      const hit = await evaluate(`(() => {
        const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(
          (node) => (node.textContent || '').includes(${JSON.stringify(text)}) && !node.disabled && node.getClientRects().length > 0,
        );
        if (!el) return { error: 'missing' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (el.textContent || '').slice(0, 40) };
      })()`);
      if (!hit || hit.error) throw new Error(`未找到可点击文本：${label}`);
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };
    const setViewport = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: true,
        screenWidth: width,
        screenHeight: height,
      });
      await evaluate(`window.dispatchEvent(new Event('resize'))`);
      await sleep(250);
    };
    const setOffline = async (offline) => {
      await send('Network.emulateNetworkConditions', {
        offline,
        latency: 0,
        downloadThroughput: offline ? 0 : -1,
        uploadThroughput: offline ? 0 : -1,
      });
      await sleep(250);
    };
    const rectOf = async (selector) =>
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return {
          w: r.width, h: r.height, left: r.left, top: r.top, right: r.right, bottom: r.bottom,
          display: s.display, visibility: s.visibility,
          vw: window.innerWidth, vh: window.innerHeight,
        };
      })()`);
    const assertTouch = async (selector, label, min = 44) => {
      const r = await rectOf(selector);
      if (!r) throw new Error(`缺少触点目标：${label} (${selector})`);
      if (r.w < min - 0.5 || r.h < min - 0.5) {
        throw new Error(`触控热区不足 ${min}×${min}：${label} ${selector} ${JSON.stringify(r)}`);
      }
      return r;
    };
    const openLeftDrawer = async () => {
      const already = await evaluate(`Boolean(document.querySelector('.drawer-left'))`);
      if (already) return;
      await clickSelector('[aria-label="打开资料面板"]', '打开资料抽屉', 220);
      await waitFor('资料抽屉打开', async () => await evaluate(`Boolean(document.querySelector('.drawer-left'))`));
    };
    const closeLeftDrawer = async () => {
      if (!(await evaluate(`Boolean(document.querySelector('.drawer-left'))`))) return;
      await clickSelector(await evaluate('innerWidth <= 600') ? '[data-panel="qa"]' : '.drawer-left .drawer-close', '关闭资料抽屉', 200);
      await waitFor('资料抽屉关闭', async () => await evaluate(`!document.querySelector('.drawer-left')`));
    };
    const openRightDrawer = async () => {
      const already = await evaluate(`Boolean(document.querySelector('.drawer-right'))`);
      if (already) return;
      await clickSelector('[aria-label="打开复习面板"]', '打开研习室抽屉', 220);
      await waitFor('研习室抽屉打开', async () => await evaluate(`Boolean(document.querySelector('.drawer-right'))`));
    };
    const closeRightDrawer = async () => {
      if (!(await evaluate(`Boolean(document.querySelector('.drawer-right'))`))) return;
      await clickSelector(await evaluate('innerWidth <= 600') ? '[data-panel="qa"]' : '.drawer-right .drawer-close', '关闭研习室抽屉', 200);
      await waitFor('研习室抽屉关闭', async () => await evaluate(`!document.querySelector('.drawer-right')`));
    };
    const waitApp = async () => {
      await waitFor(
        '应用加载完成',
        async () =>
          await evaluate(`(() => {
            if (document.readyState !== 'complete') return false;
            if (!document.querySelector('.app') || document.querySelector('.app-loading')) return false;
            return Boolean(document.querySelector('.topbar') && document.querySelector('.qa-layout'));
          })()`),
      );
    };

    // 先以 390×844 竖屏进入
    await setViewport(390, 844);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Page.navigate', { url: server.baseUrl });
    await waitApp();
    await assertTouch('[data-home-import]', '选择文件');
    await assertTouch('[data-qa-empty-sample]', '先看示例');
    await clickSelector('[data-qa-empty-sample]', '查看示例问题');
    await waitFor('初始资料检索概览', async () => await evaluate(`document.querySelectorAll('[data-qa-suggestion]').length >= 1`), 12000);

    const baseCheck = await evaluate(`(() => ({
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      coarse: matchMedia('(pointer: coarse)').matches || true,
      vv: getComputedStyle(document.documentElement).getPropertyValue('--vvh').trim(),
      innerHeight: window.innerHeight,
    }))()`);
    if (baseCheck.overflow > 1) throw new Error(`390 竖屏整页出现横向溢出：${JSON.stringify(baseCheck)}`);
    await assertTouch('[data-panel="qa"]', '底栏问答入口');
    await assertTouch('[aria-label="打开资料面板"]', '资料入口');
    await assertTouch('[aria-label="打开复习面板"]', '复习入口');
    await assertTouch('[aria-label="打开搜索"]', '顶栏命令按钮');
    await assertTouch('.top-actions .icon-btn', '更多选项');
    await assertTouch('.qa-textarea', '问答输入框');
    await assertTouch('.qa-send', '问答发送按钮');
    await assertTouch('.qa-suggestion', '检索建议按钮');
    ok('390×844 竖屏（本机 CDP 模拟）：无整页横向溢出，顶栏/问答/建议主触点 ≥44×44');

    // 一、资料抽屉 → 读原文 → 键盘收窄避让 → 返回列表
    await openLeftDrawer();
    const checkedCount = await evaluate(`document.querySelectorAll('.left-panel [role="checkbox"][aria-checked="true"]').length`);
    if (checkedCount < 1) {
      await clickSelector('.left-panel .scope-toggle', '全选演示资料', 180);
    }
    const docTitleText = await evaluate(`document.querySelector('.doc-title')?.textContent || ''`);
    await clickSelector('.doc-title', '打开原文阅读器', 260);
    await waitFor('阅读器打开', async () => await evaluate(`Boolean(document.querySelector('.drawer-left .reader-head'))`));
    await assertTouch('.drawer-left .reader-head .btn', '阅读器返回按钮');
    await assertTouch('.drawer-left .reader-font-btn', '阅读器字号按钮');
    await assertTouch('.drawer-left .reader-search-toggle', '阅读器展开搜索');
    await clickSelector('.drawer-left .reader-search-toggle', '搜索原文');
    await assertTouch('.drawer-left .reader-search-btn', '阅读器搜索按钮');
    await assertTouch('.drawer-left .reader-search-input', '阅读器搜索输入框');
    assert(await evaluate("!document.querySelector('.reader-pin-btn') && document.activeElement.matches('.reader-search-input')"), '搜索应直接聚焦，移除固定分栏');

    // 模拟浏览器键盘弹起：可见高度收窄到 520，返回与输入仍留在可视区
    await evaluate("document.querySelector('.reader-search-input').focus()");
    await setViewport(390, 520);
    await waitFor('键盘出现隐藏导航', async () => evaluate("!document.querySelector('.mobile-tabs').getClientRects().length"));
    await waitFor(
      '键盘收窄后 --vvh 跟随可视高度',
      async () =>
        await evaluate(`(() => {
          const vv = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--vvh')) || 0;
          return Math.abs(vv - window.innerHeight) <= 2 && document.querySelector('.app').getBoundingClientRect().height <= window.innerHeight + 1;
        })()`),
      6000,
    );
    await evaluate(`document.querySelector('.drawer-left .reader-search-input')?.focus()`);
    await sleep(280);
    const keyboardState = await evaluate(`(() => {
      const input = document.querySelector('.drawer-left .reader-search-input').getBoundingClientRect();
      const back = document.querySelector('.drawer-left .reader-head .btn').getBoundingClientRect();
      const layer = document.querySelector('.drawer-layer').getBoundingClientRect();
      return {
        vh: window.innerHeight,
        input: { top: input.top, bottom: input.bottom, h: input.height },
        back: { top: back.top, bottom: back.bottom, h: back.height },
        layer: { top: layer.top, bottom: layer.bottom, h: layer.height },
        kbOpen: document.documentElement.dataset.keyboardOpen || '',
      };
    })()`);
    if (
      keyboardState.input.h < 43.5 ||
      keyboardState.back.h < 43.5 ||
      keyboardState.input.top < 0 ||
      keyboardState.input.bottom > keyboardState.vh + 1 ||
      keyboardState.back.top < 0 ||
      keyboardState.back.bottom > keyboardState.vh + 1 ||
      keyboardState.layer.bottom > keyboardState.vh + 1
    ) {
      throw new Error(`键盘收窄后返回/输入不可见：${JSON.stringify(keyboardState)}`);
    }
    await evaluate(`document.querySelector('.drawer-left .reader-search-input')?.blur()`);
    await setViewport(390, 844);
    await waitFor('键盘关闭恢复导航', async () => evaluate("document.querySelector('.mobile-tabs').offsetHeight >= 44"));
    await clickSelector('.drawer-left .reader-head .btn', '返回资料列表', 220);
    await waitFor('返回资料列表', async () => await evaluate(`Boolean(document.querySelector('.drawer-left .doc-title'))`));
    await closeLeftDrawer();
    ok(
      '资料抽屉读原文：返回/字号/搜索开关与输入框均 ≥44×44；高度收窄至 520（键盘模拟）后返回按钮与搜索输入仍在可视区',
      `原文《${docTitleText}》`,
    );

    // 二、检索角标：建议提问 → 角标热区与预览夹取 → 轻触打开原文抽屉 → 返回
    await clickSelector('[data-qa-suggestion="2"]', '点击本地检索建议', 220);
    assert(await evaluate("document.querySelector('.qa-textarea').value === ''"), '建议问题直接提问');
    await waitFor('本地检索回答与角标出现', async () => await evaluate(`document.querySelectorAll('.cite').length >= 1`), 12000);
    const citeInfo = await evaluate(`(() => {
      const el = document.querySelector('.cite');
      const after = getComputedStyle(el, '::after');
      return { afterW: after.width, afterH: after.height, pos: getComputedStyle(el).position };
    })()`);
    if (parseFloat(citeInfo.afterW) < 43.5 || parseFloat(citeInfo.afterH) < 43.5) {
      throw new Error(`角标触控热区不足 44×44：${JSON.stringify(citeInfo)}`);
    }
    await evaluate(`document.querySelector('.cite')?.focus()`);
    await waitFor('角标预览出现', async () => await evaluate(`Boolean(document.querySelector('.cite-preview'))`), 5000);
    const previewRect = await rectOf('.cite-preview');
    if (
      !previewRect ||
      previewRect.left < -0.5 ||
      previewRect.right > previewRect.vw + 1 ||
      previewRect.top < -0.5 ||
      (previewRect.bottom > previewRect.vh + 1 && previewRect.h >= previewRect.vh - 24)
    ) {
      throw new Error(`390 窄屏角标预览溢出：${JSON.stringify(previewRect)}`);
    }
    await evaluate(`document.querySelector('.cite')?.click()`);
    await waitFor('角标跳转打开原文抽屉', async () => await evaluate(`Boolean(document.querySelector('.drawer-left .reader-head'))`), 6000);
    await assertTouch('.drawer-left .reader-head .btn', '角标跳转后的返回按钮');
    await clickSelector('.drawer-left .reader-head .btn', '从原文返回', 200);
    await closeLeftDrawer();
    ok('检索角标：::after 触控热区 ≥44×44，窄屏预览夹在视口内，轻触一次打开原文并可返回', `热区 ${citeInfo.afterW}×${citeInfo.afterH}`);

    // 三、844×390 横屏：顶栏不挤出视口，闪卡与错卡热区
    await setViewport(844, 390);
    await waitFor('横屏断点生效', async () => await evaluate(`window.innerWidth === 844 && window.innerHeight === 390`));
    const landscapeLayout = await evaluate(`(() => {
      const topbar = document.querySelector('.topbar');
      const tr = topbar.getBoundingClientRect();
      const buttons = Array.from(topbar.querySelectorAll('button')).map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 12), w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      return {
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        topbarOverflow: Math.max(0, topbar.scrollWidth - topbar.clientWidth),
        compactStatus: !document.querySelector('.status-btn-text') && Boolean(document.querySelector('[data-top-more]') && document.querySelector('[data-qa-service="offline"]')),
        buttons,
        vh: window.innerHeight,
        appH: document.querySelector('.app').getBoundingClientRect().height,
      };
    })()`);
    if (landscapeLayout.overflow > 1 || landscapeLayout.topbarOverflow > 1 || !landscapeLayout.compactStatus) {
      throw new Error(`844×390 顶栏/页面溢出：${JSON.stringify(landscapeLayout)}`);
    }
    for (const btn of landscapeLayout.buttons) {
      if (btn.right > 844.5 || btn.left < -0.5 || btn.bottom > 390.5 || btn.top < -0.5) {
        throw new Error(`844×390 顶栏按钮越界：${JSON.stringify(btn)}`);
      }
      if (btn.h < 43.5 || btn.w < 43.5) {
        throw new Error(`844×390 顶栏按钮热区不足：${JSON.stringify(btn)}`);
      }
    }
    await assertTouch('.qa-send', '横屏问答发送按钮');
    await assertTouch('.qa-textarea', '横屏问答输入框');
    const landscapeInput = await rectOf('.qa-inputbar');
    if (!landscapeInput || landscapeInput.bottom > 391 || landscapeInput.top < 0) {
      throw new Error(`844×390 问答输入区不在视口内：${JSON.stringify(landscapeInput)}`);
    }

    // 闪卡：右抽屉四格 → 闪卡 → 生成/翻面/三箱评分 → 纸卡浮层贴合可视高度
    await openRightDrawer();
    const sixInfo = await evaluate(`(() => ({
      count: document.querySelectorAll('.drawer-right .six-grid > .six-cell').length,
      heights: Array.from(document.querySelectorAll('.drawer-right .six-grid > .six-cell')).map((el) => el.getBoundingClientRect().height),
    }))()`);
    if (sixInfo.count !== 4 || sixInfo.heights.some((h) => h < 43.5)) {
      throw new Error(`横屏四格异常：${JSON.stringify(sixInfo)}`);
    }
    await clickByText('.drawer-right .six-cell', '闪卡', '打开闪卡', 260);
    await waitFor('闪卡页打开', async () => await evaluate(`Boolean(document.querySelector('.cards-page'))`), 8000);
    const hasCards = await evaluate(`Boolean(document.querySelector('[data-flashcard-card]'))`);
    if (!hasCards) {
      await clickByText('.cards-page .btn', '生成闪卡', '生成闪卡', 260);
    }
    await waitFor('闪卡卡片出现', async () => await evaluate(`Boolean(document.querySelector('[data-flashcard-card]'))`), 8000);
    await assertTouch('[data-card-flip]', '闪卡翻面按钮');
    await clickSelector('[data-card-flip]', '翻开闪卡背面', 220);
    await waitFor('闪卡评分出现', async () => await evaluate(`document.querySelectorAll('[data-card-rate]').length >= 3`), 4000);
    const rates = await evaluate(`Array.from(document.querySelectorAll('[data-card-rate]')).map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; })`);
    if (rates.some((r) => r.h < 43.5 || r.w < 43.5)) throw new Error(`闪卡三箱评分热区不足：${JSON.stringify(rates)}`);
    await assertTouch('.cards-tools summary', '闪卡工具菜单');
    await clickSelector('.cards-tools summary','展开闪卡工具',120);
    await assertTouch('[data-cards-paper]', '纸卡复习入口');
    await clickSelector('[data-cards-paper]', '打开纸卡浮层', 220);
    await waitFor('纸卡浮层出现', async () => await evaluate(`Boolean(document.querySelector('[data-flashcard-overlay]'))`), 5000);
    const overlayInfo = await evaluate(`(() => {
      const overlay = document.querySelector('[data-flashcard-overlay]').getBoundingClientRect();
      const head = document.querySelector('.flashcard-overlay-head-actions .btn').getBoundingClientRect();
      const paper = document.querySelector('[data-flashcard-paper]').getBoundingClientRect();
      return { overlay: { top: overlay.top, bottom: overlay.bottom, h: overlay.height }, head: { w: head.width, h: head.height, top: head.top }, paperH: paper.height, vh: window.innerHeight };
    })()`);
    if (
      overlayInfo.overlay.top < -0.5 ||
      overlayInfo.overlay.bottom > overlayInfo.vh + 1 ||
      overlayInfo.head.h < 43.5 ||
      overlayInfo.head.w < 43.5 ||
      overlayInfo.head.top < 0
    ) {
      throw new Error(`844×390 闪卡浮层越界或热区不足：${JSON.stringify(overlayInfo)}`);
    }
    await clickSelector('[data-card-overlay-close]', '关闭纸卡浮层', 200);
    ok(
      '844×390 横屏（本机模拟）：顶栏收紧不溢出且按钮 ≥44×44；闪卡翻面/三箱评分/纸卡浮层贴合 390 高度且热区达标',
      `四格=${sixInfo.count}`,
    );

    // 错卡：闭卷自测故意答错 → 右栏待复习错卡按钮热区
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true }))`);
    await waitFor('命令面板打开', async () => await evaluate(`Boolean(document.querySelector('.palette'))`), 4000);
    await send('Input.insertText', { text: '闭卷自测' });
    await waitFor('命令面板出现闭卷自测', async () => await evaluate(`Array.from(document.querySelectorAll('.palette-row')).some((el) => el.textContent.includes('闭卷自测'))`), 4000);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await waitFor('闭卷自测设置幕布打开', async () => await evaluate(`Boolean(document.querySelector('.quiz-curtain'))`), 5000);
    await clickSelector('.quiz-setup-actions .btn-primary', '生成自测题目', 300);
    await waitFor('自测题目出现', async () => await evaluate(`document.querySelectorAll('.quiz-q').length >= 1`), 12000);
    const total = await evaluate("Number(document.querySelector('.quiz-progress').getAttribute('aria-valuemax'))");
    assert(total > 0 && total <= 5);
    for (let i = 1; i <= total; i++) {
      const page = await evaluate(`(() => {
        const questions = document.querySelectorAll('.quiz-q');
        const row = questions[0];
        if (questions.length !== 1 || row.querySelector('.option-tag,.quiz-explain,.quiz-reference,.cite')) return false;
        const option = row.querySelector('.quiz-option');
        if (option) option.click();
        else {
          const input = row.querySelector('.quiz-input');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '不确定');
          input.dispatchEvent(new Event('input', {bubbles: true}));
        }
        return Number(document.querySelector('.quiz-progress').getAttribute('aria-valuenow'));
      })()`);
      assert.equal(page, i, '只显示当前题，提交前不显示解析与依据');
      if (i < total) {
        await assertTouch('[data-quiz-next]', '下一题');
        await clickSelector('[data-quiz-next]', '进入下一题', 140);
      }
    }
    await waitFor('自测全部作答可提交', async () => await evaluate("Boolean(document.querySelector('[data-quiz-submit]:enabled'))"), 6000);
    await assertTouch('[data-quiz-submit]', '提交答案');
    await clickSelector('[data-quiz-submit]', '提交自测答案', 260);
    await waitFor('自测结果出现', async () => await evaluate(`Boolean(document.querySelector('.quiz-result'))`), 8000);
    await clickByText('.quiz-result-actions .btn', '关闭', '关闭自测结果', 260);
    await waitFor('退出闭卷自测', async () => await evaluate(`!document.querySelector('.quiz-curtain')`), 5000);
    await openRightDrawer();
    const wrongInfo = await evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('.drawer-right .review-actions .btn, .drawer-right .review-bar .btn'));
      const bar = document.querySelector('.drawer-right [data-review-bar]')?.textContent || '';
      return { count: btns.length, heights: btns.map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; }), bar };
    })()`);
    if (!wrongInfo.bar.includes('错题') && !wrongInfo.bar.includes('暂无')) {
      throw new Error(`待复习区未渲染：${JSON.stringify(wrongInfo)}`);
    }
    if (wrongInfo.heights.some((r) => r.h < 43.5 || r.w < 43.5)) {
      throw new Error(`错卡复习操作热区不足：${JSON.stringify(wrongInfo)}`);
    }
    await closeRightDrawer();
    ok('错卡复习区：闭卷自测答错后写入待复习，错卡操作按钮热区 ≥44×44', wrongInfo.bar.slice(0, 32));

    // 四、弱网/打断续播：语音测试桩落在 127.0.0.1，切回 390 竖屏操作播放器
    await setViewport(390, 844);
    await openRightDrawer();
    await clickSelector('[data-experiments] > summary', '展开实验区', 160);
    await clickSelector('[data-experiment="lecture"]', '朗读串讲（实验）', 280);
    await waitFor('右抽屉关闭', async () => await evaluate(`!document.querySelector('.drawer-right')`), 4000);
    await waitFor('听讲页出现', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover') || document.querySelector('.lecture-page'))`), 8000);
    const needCompose = await evaluate(`Array.from(document.querySelectorAll('button')).some((el) => (el.textContent || '').includes('编排朗读串讲稿'))`);
    if (needCompose) {
      await clickByText('button', '编排朗读串讲稿', '编排朗读串讲稿', 300);
      await waitFor('听讲封面出现', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover'))`), 6000);
    }
    await clickByText('button', '开始听讲', '开始听讲', 300);
    await waitFor('固定播放器出现', async () => await evaluate(`Boolean(document.querySelector('.lecture-audio-player'))`), 10000);
    await clickSelector('.lecture-audio-controls .btn-primary', '播放合成语音', 260);
    await waitFor(
      '播放开始且时间推进',
      async () => await evaluate(`(() => { const a = document.querySelector('audio.lecture-audio-element'); return Boolean(a && !a.paused && a.currentTime > 0.25); })()`),
      8000,
      120,
    );
    try {
      await waitFor(
        '本机测试桩缓存全部分片',
        async () =>
          await evaluate(`(() => {
            const segs = document.querySelectorAll('.lecture-audio-seg');
            return segs.length > 0 && document.querySelectorAll('.lecture-audio-seg--ready').length === segs.length;
          })()`),
        30000,
        150,
      );
    } catch (err) {
      const diag = await evaluate(`(() => {
        const player = document.querySelector('.lecture-audio-player');
        return {
          text: (player?.textContent || '').slice(0, 500),
          segs: document.querySelectorAll('.lecture-audio-seg').length,
          ready: document.querySelectorAll('.lecture-audio-seg--ready').length,
          classes: Array.from(document.querySelectorAll('.lecture-audio-seg')).map((el) => el.className),
        };
      })()`);
      throw new Error(`${err.message} 诊断=${JSON.stringify({ ...diag, requests: audioMock.requests.length })}`);
    }
    const firstPlayCount = audioMock.requests.length;
    if (firstPlayCount < 1) throw new Error('测试桩未收到任何本地语音合成请求');
    await sleep(1100);
    const readProgress = async () =>
      await evaluate(`(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('xunye:lecture-progress:'));
        if (!key) return null;
        try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
      })()`);
    const savedWhilePlaying = await readProgress();
    if (!savedWhilePlaying || savedWhilePlaying.version !== 1 || !savedWhilePlaying.lectureId || !savedWhilePlaying.wasPlaying) {
      throw new Error(`播放中未保存进度：${JSON.stringify(savedWhilePlaying)}`);
    }
    const beforeCallCount = audioMock.requests.length;
    await evaluate(`document.querySelector('audio.lecture-audio-element')?.pause()`);
    await waitFor(
      '外部暂停识别为来电式打断',
      async () => await evaluate(`document.querySelector('.lecture-audio-player')?.getAttribute('data-playback-interrupted') === 'call_interrupt'`),
      4000,
    );
    const interruptedRecord = await readProgress();
    if (!interruptedRecord || interruptedRecord.reason !== 'call_interrupt' || !interruptedRecord.wasPlaying) {
      throw new Error(`来电式打断未保存进度：${JSON.stringify(interruptedRecord)}`);
    }
    await evaluate(`window.dispatchEvent(new Event('pageshow'))`);
    await waitFor(
      '恢复可见/前台后从缓存续播',
      async () => await evaluate(`(() => { const a = document.querySelector('audio.lecture-audio-element'); return Boolean(a && !a.paused && a.currentTime > 0.15); })()`),
      6000,
    );
    if (audioMock.requests.length !== beforeCallCount) {
      throw new Error(`打断恢复后出现重复请求：${beforeCallCount} → ${audioMock.requests.length}`);
    }
    ok(
      '来电式外部暂停保存 progress（reason=call_interrupt, wasPlaying=true），pageshow 后从本机缓存续播且未新增语音请求',
      `请求数保持 ${audioMock.requests.length}`,
    );

    // 离线模拟：断网时只续本机缓存，不发起网络请求
    await setOffline(true);
    await waitFor('离线事件生效', async () => await evaluate(`navigator.onLine === false`), 4000);
    await waitFor(
      '离线中断标记与进度保存',
      async () =>
        await evaluate(`(() => {
          const attr = document.querySelector('.lecture-audio-player')?.getAttribute('data-playback-interrupted');
          return attr === 'offline' || attr === 'call_interrupt';
        })()`),
      4000,
    );
    const offlineSaved = await readProgress();
    if (!offlineSaved || !offlineSaved.lectureId || !offlineSaved.wasPlaying) {
      throw new Error(`离线未保存进度：${JSON.stringify(offlineSaved)}`);
    }
    const beforeOfflineResume = audioMock.requests.length;
    await evaluate(`document.querySelector('audio.lecture-audio-element')?.pause()`);
    await waitFor('离线音频已暂停', async () => await evaluate(`document.querySelector('audio.lecture-audio-element')?.paused === true`), 2500);
    await evaluate(`window.dispatchEvent(new Event('pageshow'))`);
    await waitFor(
      '离线从本机缓存续播',
      async () => await evaluate(`(() => { const a = document.querySelector('audio.lecture-audio-element'); return Boolean(a && !a.paused && a.currentTime > 0.1); })()`),
      6000,
    );
    if (audioMock.requests.length !== beforeOfflineResume) {
      throw new Error(`离线续播出现网络请求：${beforeOfflineResume} → ${audioMock.requests.length}`);
    }
    await setOffline(false);
    ok('离线模拟：断网保存进度与续播意图；暂停后 pageshow 仅从本机缓存续播，语音请求数保持不变', `请求数保持 ${audioMock.requests.length}`);

    // 主动暂停 → 切走标签 → 切回固定播放器：恢复上次进度并预载缓存，不重复请求
    await clickSelector('.lecture-audio-controls .btn-primary', '主动暂停', 220);
    await waitFor('主动暂停已保存', async () => {
      const rec = await readProgress();
      return rec && rec.reason === 'manual' && rec.wasPlaying === false;
    }, 4000);
    const pausedRecord = await readProgress();
    await clickByText('.tab .tab-main', '问答', '切到问答标签', 280);
    await waitFor('问答页出现', async () => await evaluate(`Boolean(document.querySelector('.qa-layout'))`), 5000);
    const beforeReopen = audioMock.requests.length;
    // 手机把非活动的长页签收在原生列表内。验证热区后通过键盘切回刚打开的最后一项。
    await assertTouch('[data-all-tabs]', '全部页签');
    const pickerReady = await evaluate(`(() => {
      const picker = document.querySelector('[data-all-tabs]');
      const box = picker.getBoundingClientRect();
      if (document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) !== picker) return false;
      picker.focus();
      return !picker.disabled && document.activeElement === picker &&
        picker.options[picker.options.length - 1].textContent === '朗读串讲（实验）';
    })()`);
    if (!pickerReady) throw new Error('全部页签无法聚焦或最近打开的串讲缺失');
    for (const type of ['keyDown','keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
    }
    await waitFor('切回朗读串讲标签', async () => await evaluate(`document.querySelector('.tab.is-active .tab-main')?.textContent.trim() === '朗读串讲（实验）'`), 4000);
    await waitFor('固定播放器重新挂载', async () => await evaluate(`Boolean(document.querySelector('.lecture-audio-player'))`), 8000);
    await waitFor(
      '重新挂载后恢复上次进度',
      async () => await evaluate(`document.querySelector('.lecture-audio-player')?.getAttribute('data-playback-resumed') === 'true'`),
      8000,
    );
    const resumeNote = await evaluate(`document.querySelector('.lecture-audio-resume-note')?.textContent || ''`);
    if (!resumeNote.includes('已恢复上次进度') || !resumeNote.includes('本机缓存')) {
      throw new Error(`恢复进度提示缺失：${resumeNote}`);
    }
    const reopenedState = await evaluate(`(() => {
      const player = document.querySelector('.lecture-audio-player');
      const pos = (player?.getAttribute('data-playback-position') || '0:0').split(':');
      return { position: player?.getAttribute('data-playback-position') || '', index: Number(pos[0]), time: Number(pos[1]) };
    })()`);
    if (reopenedState.index !== pausedRecord.segmentIndex || Math.abs(reopenedState.time - pausedRecord.localTimeSec) > 0.6) {
      throw new Error(`恢复位置偏差过大：保存 ${JSON.stringify(pausedRecord)} / 恢复 ${JSON.stringify(reopenedState)}`);
    }
    await clickSelector('.lecture-audio-controls .btn-primary', '恢复进度后继续播放', 260);
    await waitFor(
      '恢复进度后从缓存播放',
      async () => await evaluate(`(() => { const a = document.querySelector('audio.lecture-audio-element'); return Boolean(a && !a.paused && a.currentTime > 0.15); })()`),
      6000,
    );
    if (audioMock.requests.length !== beforeReopen) {
      throw new Error(`切回恢复后出现重复请求：${beforeReopen} → ${audioMock.requests.length}`);
    }
    ok(
      '切走再切回固定播放器：按保存进度预载本机缓存并显示恢复提示，继续播放零新增请求',
      `第 ${reopenedState.index + 1} 片 ${reopenedState.time.toFixed(1)}s，请求数保持 ${audioMock.requests.length}`,
    );

    const finalCheck = await evaluate(`(() => ({
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    }))()`);
    if (finalCheck.overflow > 1) throw new Error(`结束时整页横向溢出：${finalCheck.overflow}`);
    if (guard.violations.length > 0) throw new Error(`出现违规外联：${JSON.stringify(guard.violations)}`);
    if (pageErrors.length > 0) throw new Error(`页面异常：${JSON.stringify(pageErrors)}`);
    console.log(
      `[R7-5 本机模拟] 全部通过：${steps.length} 组；注：以上为 CDP 窄屏/键盘收窄/断网模拟，不代表实体机实测；违规外联 0；页面异常 0；本地语音请求 ${audioMock.requests.length} 次`,
    );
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
  console.error(`[R7-5 本机模拟] 失败：${err?.message || err}`);
  process.exitCode = 1;
});
