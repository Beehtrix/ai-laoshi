// 循页 R7-1 发现与研究区本机回环冒烟：仅访问 127.0.0.1，仅用本地合成夹具，不联网、不读仓外材料。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard, withReloadWait } from './smoke-test.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
          Promise.resolve(handler(msg.params ?? {}, msg.sessionId)).catch((err) => {
            conn.handlerError = err;
          });
        }
      }
    });
    return conn;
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
  close() {
    try {
      this.ws.close();
    } catch {
      // 忽略关闭异常
    }
  }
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
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-discovery-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const steps = [];
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R7-1 冒烟] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };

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
    const send = withReloadWait((method, params) => cdp.send(method, params, sessionId));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知页面异常');
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    cdp.on('Fetch.requestPaused', async (params, sid) => {
      if (sid !== sessionId) return;
      const requestUrl = params.request?.url ?? '';
      const verdict = guard.check(requestUrl);
      if (!verdict.allowed) {
        guard.violations.push({ url: requestUrl, reason: verdict.reason });
        try {
          await send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
        } catch {
          // 违规已记录
        }
        return;
      }
      try {
        await send('Fetch.continueRequest', { requestId: params.requestId });
      } catch {
        // 忽略放行失败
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
        const description =
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || '未知页面异常';
        throw new Error(`页面求值失败：${description}`);
      }
      return res.result?.value;
    };
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(30);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const clickSelector = async (selector, label = selector) => {
      const info = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'missing' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        return {
          x: r.left + r.width / 2, y: r.top + r.height / 2,
          width: r.width, height: r.height,
          disabled: Boolean(el.disabled),
          text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        };
      })()`);
      if (!info || info.error) throw new Error(`未找到目标：${label}`);
      if (info.disabled) throw new Error(`目标被禁用：${label}`);
      await sleep(140);
      const hit = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || el.contains(target) || target.contains(el))),
          tag: target ? target.tagName : null, cls: target && typeof target.className === 'string' ? target.className.slice(0,80) : '' };
      })()`);
      if (!hit || !hit.hit) throw new Error(`目标不可点击：${label} ${JSON.stringify(hit)}`);
      await mouseClick(hit.x, hit.y);
      await sleep(180);
    };
    const key = async (type, keyName, code, vk, modifiers = 0) => {
      await send('Input.dispatchKeyEvent', { type, key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    };
    const pressEsc = async () => {
      await key('keyDown', 'Escape', 'Escape', 27);
      await key('keyUp', 'Escape', 'Escape', 27);
      await sleep(150);
    };
    const typeInto = async (selector, text) => {
      const focused = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.focus();
        if (typeof el.select === 'function') el.select();
        return document.activeElement === el;
      })()`);
      if (!focused) throw new Error(`无法聚焦输入框：${selector}`);
      await key('keyDown', 'a', 'KeyA', 65, 2);
      await key('keyUp', 'a', 'KeyA', 65, 2);
      await send('Input.insertText', { text });
      await sleep(180);
    };
    const waitApp = async () => {
      await waitFor(
        '应用加载完成',
        async () =>
          await evaluate(`(() => {
            if (document.readyState !== 'complete') return false;
            if (!document.querySelector('.app') || document.querySelector('.app-loading')) return false;
            if (!document.querySelector('.topbar') || !document.querySelector('.left-panel')) return false;
            return true;
          })()`),
      );
    };

    await send('Page.navigate', { url: server.baseUrl });
    await waitApp();
    if (!await evaluate("document.querySelector('[data-experiments]').open")) await clickSelector('[data-experiments] > summary', '展开实验区', 180);
    await clickSelector('[data-open-discovery="true"]', '实验区发现与研究入口');
    await waitFor(
      '发现与研究区打开',
      async () => await evaluate(`Boolean(document.querySelector('[data-discovery-page="true"]'))`),
    );
    const initial = await evaluate(`(() => {
      const page = document.querySelector('[data-discovery-page="true"]');
      const candidates = Array.from(page.querySelectorAll('[data-candidate-id]'));
      const docTitles = Array.from(document.querySelectorAll('.left-panel .doc-title')).map((el) => (el.textContent || '').trim());
      const externalCalls = [];
      return {
        count: candidates.length,
        allHaveFields: candidates.every((card) =>
          ['source', 'published-at', 'captured-at', 'thesis', 'counterexample', 'accessibility'].every(
            (field) => Boolean(card.querySelector('[data-discovery-field="' + field + '"]')?.textContent?.trim()),
          ),
        ),
        fixtureMarked: page.textContent.includes('本地合成夹具 · 不联网'),
        candidateInDocs: docTitles.some((title) => title.includes('工艺复核记录')),
        docTitles,
        externalCalls,
      };
    })()`);
    if (initial.count < 5) throw new Error(`候选数量不足：${initial.count}`);
    if (!initial.allHaveFields) throw new Error('候选缺少出处/日期/论点/反例/可访问性字段');
    if (!initial.fixtureMarked) throw new Error('缺少本地合成夹具明示');
    if (initial.candidateInDocs) throw new Error('未纳入的候选不应出现在学习本资料列表');
    ok('独立发现区展示 5 条本地合成夹具与完整字段，未纳入候选不在学习本资料列表');

    // 外部检索：先输入查询词、确认查询词与接收方；取消零请求；确认后未连接如实说明
    await typeInto('[data-discovery-query-input="true"]', '热压 良率');
    const confirmVisible = await evaluate(`Boolean(document.querySelector('[data-discovery-external="awaiting_confirmation"]'))`);
    if (confirmVisible) throw new Error('未点击准备前不应出现外部检索确认');
    await clickSelector('[data-discovery-prepare-external="true"]', '准备外部检索');
    await waitFor(
      '外部检索确认出现',
      async () => await evaluate(`Boolean(document.querySelector('[data-discovery-external="awaiting_confirmation"]'))`),
    );
    const confirmInfo = await evaluate(`(() => {
      const box = document.querySelector('[data-discovery-external="awaiting_confirmation"]');
      return {
        query: box.querySelector('[data-discovery-external-query="true"]')?.textContent?.trim(),
        terms: Array.from(box.querySelectorAll('[data-discovery-query-term]')).map((el) => el.textContent.trim()),
        recipient: box.querySelector('[data-discovery-recipient="true"]')?.textContent?.trim(),
        confirmText: box.querySelector('[data-discovery-external-confirm-btn="true"]')?.textContent?.trim(),
        cancelText: box.querySelector('[data-discovery-external-cancel="true"]')?.textContent?.trim(),
      };
    })()`);
    if (confirmInfo.query !== '热压 良率') throw new Error(`确认查询词不符：${JSON.stringify(confirmInfo)}`);
    if (confirmInfo.terms.join('|') !== '热压|良率') throw new Error(`查询词清单不符：${JSON.stringify(confirmInfo)}`);
    if (!confirmInfo.recipient || !confirmInfo.recipient.includes('外部检索网关')) throw new Error('确认界面未展示接收方');
    ok('外部检索准备后展示查询词与接收方，尚未发出请求', JSON.stringify(confirmInfo.terms));
    await clickSelector('[data-discovery-external-cancel="true"]', '取消外部检索');
    await waitFor(
      '取消状态',
      async () => await evaluate(`Boolean(document.querySelector('[data-discovery-external="cancelled"]'))`),
    );
    const cancelled = await evaluate(`document.querySelector('[data-discovery-external="cancelled"]').textContent`);
    if (!cancelled.includes('未发出任何请求')) throw new Error('取消后仍声称发出请求');
    await clickSelector('[data-discovery-reprepare-external="true"]', '重新准备外部检索');
    await waitFor(
      '重新确认',
      async () => await evaluate(`Boolean(document.querySelector('[data-discovery-external="awaiting_confirmation"]'))`),
    );
    await clickSelector('[data-discovery-external-confirm-btn="true"]', '确认并请求外部检索');
    await waitFor(
      '未连接状态',
      async () => await evaluate(`Boolean(document.querySelector('[data-discovery-external="unavailable"]'))`),
    );
    const unavailable = await evaluate(`(() => {
      const box = document.querySelector('[data-discovery-external="unavailable"]');
      return { text: box.textContent, sent: box.querySelector('[data-discovery-external-sent]')?.textContent?.trim() };
    })()`);
    if (!unavailable.text.includes('未发出任何请求') || !unavailable.text.includes('未连接')) {
      throw new Error(`未连接状态不诚实：${JSON.stringify(unavailable)}`);
    }
    await clickSelector('[data-discovery-back-local="true"]', '返回本地合成夹具');
    await waitFor(
      '本地夹具恢复',
      async () => await evaluate(`document.querySelectorAll('[data-candidate-id]').length === 5`),
    );
    ok('取消零请求；确认后未连接如实返回，并可回到本地合成夹具');

    // 网页快照与版本差异
    const webSel = '[data-candidate-id="disc-web-snapshot"]';
    const snapshotInfo = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(webSel)});
      return {
        diffKinds: Array.from(card.querySelectorAll('[data-diff-kind]')).map((el) => el.getAttribute('data-diff-kind')),
        snapshotCaptured: card.querySelector('[data-discovery-field="snapshot-captured-at"]')?.textContent?.trim(),
        admitDisabled: card.querySelector('[data-discovery-admit="true"]')?.disabled === true,
        checked: card.querySelector('[data-discovery-check="true"]')?.checked === false,
      };
    })()`);
    if (!snapshotInfo.diffKinds.includes('changed') || !snapshotInfo.diffKinds.includes('added')) {
      throw new Error(`快照版本差异不完整：${JSON.stringify(snapshotInfo)}`);
    }
    if (!snapshotInfo.snapshotCaptured) throw new Error('快照未展示抓取时间');
    if (!snapshotInfo.admitDisabled || !snapshotInfo.checked) throw new Error('网页候选初始门禁状态异常');
    await clickSelector(`${webSel} [data-discovery-snapshot-toggle="true"]`, '查看快照原文');
    await waitFor(
      '快照正文出现',
      async () => await evaluate(`Boolean(document.querySelector(${JSON.stringify(webSel)})?.querySelector('[data-discovery-snapshot-text="true"]'))`),
    );
    ok('授权网页快照展示来源、抓取时间与版本差异，未读未勾时纳入按钮禁用', snapshotInfo.diffKinds.join(','));

    // 问答双门禁：只勾选仍禁用；读过全文后启用；纳入后左侧出现资料
    await clickSelector(`${webSel} [data-discovery-check="true"]`, '主动勾选网页候选');
    const checkedOnly = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(webSel)});
      return {
        admitDisabled: card.querySelector('[data-discovery-admit="true"]')?.disabled === true,
        blockers: card.querySelector('[data-discovery-blockers]')?.textContent ?? '',
        inDocs: Array.from(document.querySelectorAll('.left-panel .doc-title')).some((el) => el.textContent.includes('工艺复核记录')),
      };
    })()`);
    if (!checkedOnly.admitDisabled || !checkedOnly.blockers.includes('尚未读取全文') || checkedOnly.inDocs) {
      throw new Error(`仅勾选未读全文时门禁失效：${JSON.stringify(checkedOnly)}`);
    }
    await clickSelector(`${webSel} [data-discovery-read="true"]`, '阅读全文');
    await waitFor(
      '全文展开且已读',
      async () =>
        await evaluate(`(() => {
          const card = document.querySelector(${JSON.stringify(webSel)});
          return Boolean(card.querySelector('[data-discovery-fulltext="true"]')) &&
            card.querySelector('[data-discovery-read-state="read"]')?.textContent?.includes('已读全文') === true &&
            card.querySelector('[data-discovery-admit="true"]')?.disabled === false;
        })()`),
    );
    await clickSelector(`${webSel} [data-discovery-admit="true"]`, '纳入学习本问答');
    await waitFor(
      '候选纳入学习本并生效',
      async () =>
        await evaluate(`(() => {
          const card = document.querySelector(${JSON.stringify(webSel)});
          const admitted = card.querySelector('[data-discovery-admitted]');
          return Boolean(admitted) &&
            Array.from(document.querySelectorAll('.left-panel .doc-title')).some((el) => el.textContent.includes('工艺复核记录'));
        })()`),
    );
    const admittedInfo = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.left-panel .doc-row')).find((el) => el.textContent.includes('工艺复核记录'));
      const badge = document.querySelector(${JSON.stringify(webSel)})?.querySelector('[data-discovery-admitted]');
      return { row: row ? row.textContent.replace(/\\s+/g, ' ').trim().slice(0, 120) : '', docId: badge?.getAttribute('data-discovery-admitted') };
    })()`);
    if (!admittedInfo.docId || !admittedInfo.row.includes('发现区转入')) {
      throw new Error(`纳入后学习本资料标识异常：${JSON.stringify(admittedInfo)}`);
    }
    ok('未读全文或未勾选均被拦截；读完后纳入学习本并标注发现区转入', admittedInfo.docId);

    // 授权音频定位与合法伴随字幕
    const avSel = '[data-candidate-id="disc-audio-lecture"]';
    await waitFor(
      '本地定位测试音元数据就绪',
      async () => await evaluate(`(() => { const a = document.querySelector(${JSON.stringify(avSel)})?.querySelector('audio[data-discovery-audio]'); return Boolean(a) && a.readyState >= 1; })()`),
      15000,
    );
    await clickSelector(`${avSel} [data-audio-position="pos-2"]`, '音频定位点 2');
    await waitFor(
      '音频定位生效',
      async () =>
        await evaluate(`(() => {
          const card = document.querySelector(${JSON.stringify(avSel)});
          const audio = card.querySelector('audio[data-discovery-audio]');
          const note = card.querySelector('[data-discovery-audio-note]')?.textContent ?? '';
          const cue = card.querySelector('[data-subtitle-cue="1"]');
          return note.includes('00:08') && Boolean(cue) && cue.getAttribute('aria-pressed') === 'true';
        })()`),
    );
    const avInfo = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(avSel)});
      const audio = card.querySelector('audio[data-discovery-audio]');
      const cues = Array.from(card.querySelectorAll('[data-subtitle-cue]'));
      return {
        currentTime: audio.currentTime,
        cueCount: cues.length,
        subtitleStatus: card.querySelector('[data-discovery-subtitles]')?.getAttribute('data-discovery-subtitles'),
        note: card.querySelector('[data-discovery-audio-note]')?.textContent?.trim(),
        pending: card.querySelector('[data-audio-position="pos-1"]')?.getAttribute('aria-pressed'),
      };
    })()`);
    if (!(avInfo.currentTime >= 7.5 && avInfo.currentTime <= 9)) {
      throw new Error(`音频未定位到 8 秒附近：${JSON.stringify(avInfo)}`);
    }
    await clickSelector(`${avSel} [data-subtitle-cue="2"]`, '伴随字幕第 3 句');
    await waitFor(
      '字幕点句定位',
      async () =>
        await evaluate(`(() => {
          const card = document.querySelector(${JSON.stringify(avSel)});
          const audio = card.querySelector('audio[data-discovery-audio]');
          return audio.currentTime >= 19.5 && audio.currentTime <= 21 && card.querySelector('[data-subtitle-cue="2"]')?.getAttribute('aria-pressed') === 'true';
        })()`),
    );
    if (avInfo.subtitleStatus !== 'legal' || avInfo.cueCount !== 4) throw new Error(`合法伴随字幕异常：${JSON.stringify(avInfo)}`);
    ok('授权音频可定位时间点，合法伴随字幕按时间码显示并联动定位', `currentTime=${avInfo.currentTime.toFixed(2)}`);

    // 缺字幕、受限网页、链接失败恢复路径
    const missingSel = '[data-candidate-id="disc-missing-subtitles"]';
    const missingInfo = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(missingSel)});
      return {
        subtitleStatus: card.querySelector('[data-discovery-subtitles]')?.getAttribute('data-discovery-subtitles'),
        cueCount: card.querySelectorAll('[data-subtitle-cue]').length,
        recovery: Array.from(card.querySelectorAll('[data-recovery-kind]')).map((el) => el.getAttribute('data-recovery-kind')),
        text: card.textContent.includes('缺合法伴随字幕'),
      };
    })()`);
    if (missingInfo.subtitleStatus !== 'missing' || missingInfo.cueCount !== 0 || !missingInfo.text) {
      throw new Error(`缺字幕状态异常：${JSON.stringify(missingInfo)}`);
    }
    if (!missingInfo.recovery.includes('open_transcript') || !missingInfo.recovery.includes('open_audio_position')) {
      throw new Error(`缺字幕恢复路径不足：${JSON.stringify(missingInfo)}`);
    }
    await clickSelector(`${missingSel} [data-recovery-kind="open_transcript"]`, '缺字幕：阅读授权文字稿');
    await waitFor(
      '缺字幕文字稿展开',
      async () => await evaluate(`Boolean(document.querySelector(${JSON.stringify(missingSel)})?.querySelector('[data-discovery-fulltext="true"]'))`),
    );

    const restrictedSel = '[data-candidate-id="disc-restricted-page"]';
    const restrictedInfo = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(restrictedSel)});
      return {
        recovery: Array.from(card.querySelectorAll('[data-recovery-kind]')).map((el) => el.getAttribute('data-recovery-kind')),
        readBtn: Boolean(card.querySelector('[data-discovery-read="true"]')),
        admitDisabled: card.querySelector('[data-discovery-admit="true"]')?.disabled === true,
      };
    })()`);
    if (!restrictedInfo.recovery.includes('request_authorization') || restrictedInfo.readBtn || !restrictedInfo.admitDisabled) {
      throw new Error(`受限网页门禁/恢复异常：${JSON.stringify(restrictedInfo)}`);
    }
    await clickSelector(`${restrictedSel} [data-discovery-check="true"]`, '受限网页尝试勾选');
    const restrictedAfterCheck = await evaluate(`document.querySelector(${JSON.stringify(restrictedSel)})?.querySelector('[data-discovery-admit="true"]')?.disabled === true`);
    if (!restrictedAfterCheck) throw new Error('受限网页勾选后不应可纳入');
    await clickSelector(`${restrictedSel} [data-recovery-kind="request_authorization"]`, '受限网页申请授权说明');
    await waitFor(
      '受限恢复说明出现',
      async () => await evaluate(`Boolean(document.querySelector(${JSON.stringify(restrictedSel)})?.querySelector('[data-discovery-recovery-note="true"]'))`),
    );

    const linkSel = '[data-candidate-id="disc-link-failed"]';
    const linkRecovery = await evaluate(`Array.from(document.querySelector(${JSON.stringify(linkSel)})?.querySelectorAll('[data-recovery-kind]') ?? []).map((el) => el.getAttribute('data-recovery-kind'))`);
    if (!linkRecovery.includes('open_snapshot') || !linkRecovery.includes('retry_with_consent')) {
      throw new Error(`链接失败恢复路径不足：${JSON.stringify(linkRecovery)}`);
    }
    await clickSelector(`${linkSel} [data-recovery-kind="open_snapshot"]`, '链接失败：查看授权快照');
    await waitFor(
      '链接失败快照说明出现',
      async () => await evaluate(`Boolean(document.querySelector(${JSON.stringify(linkSel)})?.querySelector('[data-discovery-recovery-note="true"]'))`),
    );
    await clickSelector(`${linkSel} [data-recovery-kind="retry_with_consent"]`, '链接失败：经确认重试');
    await waitFor(
      '重试确认出现',
      async () =>
        await evaluate(`(() => {
          const box = document.querySelector('[data-discovery-external="awaiting_confirmation"]');
          return Boolean(box) && box.textContent.includes('链接失效页');
        })()`),
    );
    await clickSelector('[data-discovery-external-cancel="true"]', '取消重试');
    ok('缺字幕不伪造字幕、受限网页不可准入、链接失败均给出可用恢复路径');

    // 仅让失效页标题出现在待发确认中，取消后仍能看到原先的本地候选。
    await waitFor('取消重试后保留原筛选和已纳入卡片', async () => await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(webSel)});
      return document.querySelector('[data-discovery-query-input]')?.value === '' &&
        document.querySelectorAll('[data-candidate-id]').length === 5 &&
        Boolean(card?.querySelector('[data-discovery-admitted]'));
    })()`), 2500);
    // 刷新回读：已纳入资料与已读勾选状态保留
    await send('Page.reload');
    await waitApp();
    await waitFor(
      '刷新后恢复发现区与已纳入状态',
      async () =>
        await evaluate(`(() => {
          const card = document.querySelector(${JSON.stringify(webSel)});
          const hasDoc = Array.from(document.querySelectorAll('.left-panel .doc-title')).some((el) => el.textContent.includes('工艺复核记录'));
          return Boolean(card) && Boolean(card.querySelector('[data-discovery-admitted]')) && hasDoc &&
            card.querySelector('[data-discovery-check="true"]')?.checked === true &&
            card.querySelector('[data-discovery-read-state="read"]') !== null;
        })()`),
    );
    ok('刷新后已纳入资料、全文已读与主动勾选状态保留');

    if (guard.violations.length > 0) throw new Error(`出现非本机或违规请求：${JSON.stringify(guard.violations)}`);
    if (pageErrors.length > 0) throw new Error(`页面异常：${JSON.stringify(pageErrors)}`);
    console.log(`[R7-1 冒烟] 全部通过：${steps.length} 组真实界面操作；违规外联 0；页面异常 0`);
  } finally {
    try {
      cdp?.close();
    } catch {
      // 忽略关闭异常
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
  console.error(`[R7-1 冒烟] 失败：${err?.message || err}`);
  process.exitCode = 1;
});
