#!/usr/bin/env node
// 循页 R6 局部修复本机回环回归：
// 仅访问 127.0.0.1，仅用项目内临时合成资料与本地测试音，不读仓外资料、不启用麦克风、不调用真实服务。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequestGuard, withReloadWait } from './smoke-test.mjs';
import { makeIsolatedToneWav } from '../tests/helpers/testTone.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');
const PROBE = process.argv.includes('--probe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logStep(label, value) {
  console.log(`[R6${PROBE ? '改前' : '复测'}] ${label}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`);
}

function assertOrProbe(ok, message, data) {
  if (ok) return true;
  if (PROBE) {
    console.log(`[R6改前·未通过] ${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`);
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
    for (const base of [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ]) {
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
    // 不读取、不向子进程传递任何 XUNYE_* 上游配置或密钥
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
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
      const statusRes = await fetch(`${baseUrl}/api/status`, {
        signal: AbortSignal.timeout(1500),
      });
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
      const text =
        typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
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
        pending.reject(
          new Error(`${pending.method}: ${message.error.message || JSON.stringify(message.error)}`),
        );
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
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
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

async function waitFor(description, check, timeout = 15000, interval = 90) {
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

function buildLongTempDoc(nonce) {
  const heading = `# R6 临时长稿 ${nonce}：抽检阈值与两个比例`;
  const sections = [
    {
      h: '一、先把四个格子和两个比例摆清楚',
      p: `这份临时长稿 ${nonce} 只做一件事：把抽检规则里的命中、误报、漏提醒和未提醒四种结果摆清楚，再用命中率和召回率把结论说准。命中率的分母是被提醒的全部记录，召回率的分母是真实问题的全部记录，两个分母不同，不能混着说。只要分母为 0，比例就必须写成条件未定义，绝不能改写成 0%。`,
    },
    {
      h: '二、抽检阈值 3 的基线记录',
      p: `抽检阈值设为 3 时，规则只提醒风险分达到 3 及以上的记录。把 100 条合成抽检记录摆进百格图，可以数出命中 17 条、误报 21 条、漏提醒 7 条。此时命中率是 17 比 38，召回率是 17 比 24。基线记录必须保留原始实心填充，任何推演值都要单独存放，不能覆盖原记录。`,
    },
    {
      h: '三、把抽检阈值从 3 调到 4',
      p: `把抽检阈值从 3 上调到 4 后，风险分刚好为 3 的记录不再触发提醒。重新逐格计数，可见误报减少，漏提醒增加，命中率与召回率此消彼长。推演以描边样式呈现，并在图头切换为琥珀签假设推演，同屏保留固定前提、原记录基准值和一键复原按钮。`,
    },
    {
      h: '四、批次差异要看分布',
      p: `甲批与乙批的记录数量接近，但风险分分布并不相同。只看总命中率会掩盖批次差异，所以复盘时要按批次分别展开百格图。先数清每个格子的真实条数，再比较抽检阈值变化对甲乙两批的影响，最后回到原始记录逐条核对。`,
    },
    {
      h: '五、误报复核的动作',
      p: `误报是规则提醒了但复核确认没有问题的记录。处理误报时先记录编号与风险分，再回到原文核对触发原因。把误报误画成朱红色会与答错混淆，因此百格图里的误报用琥珀斜线表示，复核说明放在图形外侧，不能把错误颜色和错误含义混在一起。`,
    },
    {
      h: '六、漏提醒的追查路径',
      p: `漏提醒是复核确认有真实问题、规则却没有提醒的记录。追查漏提醒时要先看风险分是否刚好低于抽检阈值，再看风险分字段有没有缺失。把抽检阈值从 3 降到 2 会减少漏提醒，但同时会增加提醒总数和误报，因此必须同时观察命中率与召回率。`,
    },
    {
      h: '七、复核三步法',
      p: `第一步叫还原现场，把题干里的已知条件、要求的问题和当时写下的第一步原样记下来。第二步叫对照依据，回到资料里找出与题目直接相关的段落，用自己的话写清对应关系。第三步叫换一道题，遮住答案，用条件不同的同类题把刚才的依据重新做一遍。`,
    },
    {
      h: '八、可改数图例边界',
      p: `原始资料记录一律用实心填充，用户拖动条件改数后切换为描边样式。颜色只负责区分数据类别：命中用黛蓝，误报用琥珀加斜线，未提醒空格用描边。填充方式与文字共同区分数据身份，图例和正文两处都要写明假设推演与原始记录的区别。`,
    },
    {
      h: '九、记录与复查',
      p: `每次复盘记录保留三样东西：原来的错法、对应的原文出处、换题后的结果。答对并解除待办后，隔日复查题在到期之前只显示锁定状态，不提前揭示答案。到达隔离时钟的到期时间后，才开放复查入口，并明确标注模拟测试记录不代表隔日实测。`,
    },
    {
      h: '十、下一次翻开前的检查清单',
      p: `先检查口径是否写清，再检查分布是否看过，最后检查一次是否只动了一个条件。抽检阈值改变后的推演值要与原记录基准并排核对，确认命中率、召回率、误报和漏提醒都按真实记录复算过，再决定要不要调整规则。`,
    },
    {
      h: '十一、长文复测补充说明',
      p: `为了让逐句稿足够长，这里再补充一段说明 ${nonce}。抽检阈值、命中率、召回率、误报和漏提醒这些词会在多段中重复出现，但每一段的含义和数字都不同。复测时要确认来源可以回到具体段落，而不是只看到一句空泛结论。`,
    },
    {
      h: '十二、长文复测的第二段补充',
      p: `继续补充第二段 ${nonce}：当抽检阈值、命中率与召回率同时出现在问题里，本地检索只会返回已勾选资料里的原文段落，并清楚标注未连接生成服务。回答里出现引用角标时，要能点回原文对应段落，看到它的版本、段号和原句。`,
    },
  ];
  const body = sections.map((s) => `## ${s.h}\n\n${s.p}`).join('\n\n');
  return {
    title: `R6长讲稿-${nonce}`,
    text: `${heading}\n\n${body}\n`,
  };
}

async function run() {
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error('缺少 dist/index.html，请先执行 npm run build');
  }
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r6-repair-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];

  try {
    const nonce = Date.now().toString(36);
    const tempDoc = buildLongTempDoc(nonce);
    const tempDocPath = path.join(tmpDir, `${tempDoc.title}.md`);
    await fsp.writeFile(tempDocPath, tempDoc.text, 'utf8');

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
    const wsUrl = await waitForDebugger(
      debugPort,
      () => chromeProc.exitCode !== null,
      () => chromeStderr,
    );
    cdp = await CdpConnection.connect(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = withReloadWait((method, params) => cdp.send(method, params, sessionId));

    await send('Page.enable');
    await send('DOM.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const details = params.exceptionDetails?.exception?.description;
      pageErrors.push(details || params.exceptionDetails?.text || '未知页面异常');
    });
    let fileChooserParams = null;
    cdp.on('Page.fileChooserOpened', (params, sid) => {
      if (sid !== sessionId) return;
      fileChooserParams = params;
    });

    // 本地回环语音桩：只由 CDP 应答，测试音为本项目原创隔离 WAV，不请求真实上游
    const LECTURE_TONE_SEC = 2.2;
    const audioMock = {
      audioAvailable: true,
      mode: 'ok',
      durationSec: LECTURE_TONE_SEC,
      requests: [],
      pendingDelayMs: 0,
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
        if (audioMock.mode === 'hang') {
          // 不响应，用于模拟超时/取消；请求最终会由页面 AbortController 取消
          return;
        }
        const bytes = makeIsolatedToneWav({
          durationSec: audioMock.durationSec,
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
    if (!process.argv.includes('--no-fetch')) {
      await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    }

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        const description =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          '未知页面异常';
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
        if (window.__r6) return true;
        const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        window.__r6 = {
          norm,
          visible,
          el(expr) { return (0, eval)(expr); },
          btn(label, scopeSel = 'body') {
            const root = document.querySelector(scopeSel);
            if (!root) return null;
            const list = Array.from(root.querySelectorAll('button, a, [role="button"]'))
              .filter((el) => visible(el) && !el.disabled);
            return (
              list.find((el) => norm(el.textContent) === label) ||
              list.find((el) => norm(el.getAttribute('aria-label')) === label) ||
              list.find((el) => norm(el.textContent).includes(label)) ||
              null
            );
          },
          rect(el) {
            const r = el.getBoundingClientRect();
            return {
              left: r.left, top: r.top, right: r.right, bottom: r.bottom,
              width: r.width, height: r.height,
              x: r.left + r.width / 2, y: r.top + r.height / 2,
            };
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
              left: Math.round(r.left), top: Math.round(r.top),
              right: Math.round(r.right), bottom: Math.round(r.bottom),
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

    const waitAppReady = async (description) => {
      try {
        await waitFor(
          description,
          async () =>
            await evaluate(`(() => {
              if (document.readyState !== 'complete') return false;
              if (!document.querySelector('.app') || document.querySelector('.app-loading')) return false;
              if (!document.querySelector('.topbar') || !document.querySelector('.left-panel') || !document.querySelector('.center-panel')) return false;
              if (document.querySelectorAll('.left-panel .doc-row').length === 0) return false;
              return true;
            })()`),
          30000,
          120,
        );
      } catch (err) {
        const debug = await evaluate(`(() => ({
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          bodyText: (document.body?.innerText || '').slice(0, 300),
          htmlLen: document.body?.innerHTML?.length ?? 0,
          hasApp: Boolean(document.querySelector('.app')),
          hasLoading: Boolean(document.querySelector('.app-loading')),
          docRows: document.querySelectorAll('.left-panel .doc-row').length,
          topbar: Boolean(document.querySelector('.topbar')),
          left: Boolean(document.querySelector('.left-panel')),
          center: Boolean(document.querySelector('.center-panel')),
        }))()`).catch((e) => ({ evaluateError: String(e) }));
        logStep(`等待失败诊断（${description}）`, { debug, pageErrors, violations: guard.violations });
        throw err;
      }
      await installHelpers();
      await sleep(320);
    };

    const navigateHome = async () => {
      await send('Page.navigate', { url: `${server.baseUrl}/?devtools=1` });
      await waitAppReady('首页加载完成');
    };

    const reloadHome = async () => {
      await send('Page.reload', { ignoreCache: false });
      await waitAppReady('刷新后首页恢复');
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

    const clearAndType = async (text) => {
      await pressKey('a', 'KeyA', 65, 2);
      await sleep(40);
      await pressKey('Backspace', 'Backspace', 8);
      await sleep(40);
      await send('Input.insertText', { text });
      await sleep(100);
    };

    const findTarget = async (expr, label) => {
      let info = await evaluate(`(() => { const el = (${expr}); return el ? window.__r6.hitInfo(el) : null; })()`);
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
        info = await evaluate(`(() => { const el = (${expr}); return el ? window.__r6.hitInfo(el) : null; })()`);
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
      await sleep(opts.after ?? 180);
      return info;
    };

    const clickButton = async (label, scopeSel = 'body', opts = {}) =>
      await realClick(`window.__r6.btn(${JSON.stringify(label)}, ${JSON.stringify(scopeSel)})`, label, opts);

    const measureOverflow = async (tag) => {
      const m = await evaluate(`(() => {
        const root = document.documentElement;
        const body = document.body;
        const hiddenInputs = Array.from(document.querySelectorAll('.cards-file-input')).map((el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            tag: el.tagName,
            ariaLabel: el.getAttribute('aria-label') || '',
            data: el.hasAttribute('data-review-test-file') ? 'review-test-file' : 'other',
            position: cs.position,
            top: Math.round(r.top), left: Math.round(r.left),
            bottom: Math.round(r.bottom), right: Math.round(r.right),
            width: Math.round(r.width), height: Math.round(r.height),
          };
        });
        const offenders = Array.from(document.querySelectorAll('body *'))
          .map((el) => {
            if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return null;
            if (el.closest('[aria-hidden="true"]')) return null;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return null;
            const r = el.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) return null;
            if (r.bottom <= innerHeight + 1) return null;
            if (cs.position === 'fixed') return null;
            return {
              tag: el.tagName,
              cls: typeof el.className === 'string' ? el.className.slice(0, 80) : '',
              position: cs.position,
              bottom: Math.round(r.bottom),
              top: Math.round(r.top),
            };
          })
          .filter(Boolean)
          .sort((a, b) => b.bottom - a.bottom)
          .slice(0, 8);
        return {
          innerWidth, innerHeight,
          scrollY: window.scrollY,
          rootScrollWidth: root.scrollWidth,
          rootScrollHeight: root.scrollHeight,
          rootClientHeight: root.clientHeight,
          bodyScrollHeight: body.scrollHeight,
          overflowX: root.scrollWidth - innerWidth,
          overflowY: root.scrollHeight - innerHeight,
          hiddenInputs,
          offenders,
        };
      })()`);
      logStep(`整页溢出测量 ${tag}`, {
        inner: `${m.innerWidth}x${m.innerHeight}`,
        rootScrollHeight: m.rootScrollHeight,
        bodyScrollHeight: m.bodyScrollHeight,
        overflowX: m.overflowX,
        overflowY: m.overflowY,
        hiddenInputs: m.hiddenInputs,
        offenders: m.offenders.slice(0, 4),
      });
      return m;
    };

    const importTempDoc = async () => {
      await send('Page.setInterceptFileChooserDialog', { enabled: true });
      fileChooserParams = null;
      await clickButton('添加资料', '.left-panel', { after: 60 });
      const chooser = await waitFor('导入文件选择器', async () => fileChooserParams, 8000);
      await send('DOM.setFileInputFiles', {
        files: [tempDocPath],
        backendNodeId: chooser.backendNodeId,
      });
      await send('Page.setInterceptFileChooserDialog', { enabled: false });
      await waitFor(
        '临时长稿导入完成',
        async () =>
          await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
            (el) => el.textContent.trim() === ${JSON.stringify(tempDoc.title)} || el.textContent.includes(${JSON.stringify(tempDoc.title)}),
          )`),
        30000,
        150,
      );
      await sleep(260);
      logStep('导入临时长稿', { title: tempDoc.title, chars: tempDoc.text.length });
    };

    const setDocCheck = async (onlyTitle) => {
      const rows = await evaluate(`Array.from(document.querySelectorAll('.doc-row')).map((row) => ({
        title: (row.querySelector('.doc-title')?.textContent || '').trim(),
        checked: row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true',
      }))`);
      for (const row of rows) {
        const want = onlyTitle === null ? row.checked : row.title === onlyTitle;
        if (row.checked !== want) {
          const expr = `(() => {
            const row = Array.from(document.querySelectorAll('.doc-row')).find((r) => (r.querySelector('.doc-title')?.textContent || '').trim() === ${JSON.stringify(row.title)});
            return row ? row.querySelector('[role="checkbox"]') : null;
          })()`;
          await realClick(expr, `资料勾选 ${row.title}`, { after: 160 });
        }
      }
      const after = await evaluate(`Array.from(document.querySelectorAll('.doc-row')).filter((row) => row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true').map((row) => (row.querySelector('.doc-title')?.textContent || '').trim())`);
      logStep('资料勾选状态', after);
      return after;
    };

    const switchTab = async (label) => {
      await clickButton(label, '.tabbar', { after: 160 });
      await waitFor(`标签「${label}」激活`, async () =>
        await evaluate(`(document.querySelector('.tab.is-active .tab-main')?.textContent || '').trim() === ${JSON.stringify(label)}`),
      );
    };

    const focusExpr = async (expr) =>
      await evaluate(`(() => {
        const el = (${expr});
        if (!el) return false;
        el.focus();
        return document.activeElement === el;
      })()`);

    const keyboardActivateFocused = async (key) => {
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

    const testRestoreRecordImport = async () => {
      const meta = await evaluate(`(() => {
        const input = document.querySelector('[data-review-test-file]');
        const btn = document.querySelector('[data-review-test-import]');
        if (!input || !btn) return null;
        const cs = getComputedStyle(input);
        const r = input.getBoundingClientRect();
        return {
          inputAria: input.getAttribute('aria-label'),
          inputType: input.type,
          accept: input.accept,
          position: cs.position,
          rectBottom: Math.round(r.bottom),
          rectTop: Math.round(r.top),
          innerHeight,
          buttonText: window.__r6.norm(btn.textContent),
        };
      })()`);
      assertOrProbe(
        meta && meta.inputAria === '选择仅测试记录 JSON 文件' && meta.inputType === 'file',
        '恢复测试记录隐藏输入缺少读屏名或类型',
        meta,
      );
      assertOrProbe(
        meta && meta.position === 'fixed' && meta.rectBottom <= meta.innerHeight + 1 && meta.rectTop >= -1,
        '恢复测试记录隐藏输入不在视口内',
        meta,
      );
      const openChooser = async (kind) => {
        await send('Page.setInterceptFileChooserDialog', { enabled: true });
        fileChooserParams = null;
        if (kind === 'mouse') {
          await realClick(`document.querySelector('[data-review-test-import]')`, '恢复测试记录', { after: 60 });
        } else {
          const focused = await focusExpr(`document.querySelector('[data-review-test-import]')`);
          assertOrProbe(focused, '恢复测试记录按钮无法键盘聚焦');
          await keyboardActivateFocused('Enter');
        }
        const chooser = await waitFor(
          `恢复测试记录文件选择器(${kind})`,
          async () => fileChooserParams,
          5000,
          80,
        );
        await send('Page.setInterceptFileChooserDialog', { enabled: false });
        fileChooserParams = null;
        const desc = await send('DOM.describeNode', {
          backendNodeId: chooser.backendNodeId,
        }).catch(() => null);
        const node = desc?.node ?? {};
        const attrs = {};
        const raw = node.attributes ?? [];
        for (let i = 0; i + 1 < raw.length; i += 2) attrs[raw[i]] = raw[i + 1];
        return {
          nodeName: node.nodeName ?? null,
          className: attrs.class ?? '',
          dataReviewTestFile: Object.prototype.hasOwnProperty.call(attrs, 'data-review-test-file'),
          ariaLabel: attrs['aria-label'] ?? '',
          inputType: attrs.type ?? '',
        };
      };
      const byMouse = await openChooser('mouse');
      logStep('恢复测试记录：鼠标触发文件选择器', byMouse);
      assertOrProbe(
        byMouse.nodeName === 'INPUT' && byMouse.dataReviewTestFile && byMouse.inputType === 'file',
        '鼠标触发恢复测试记录未落到隐藏 input',
        byMouse,
      );
      const byKeyboard = await openChooser('keyboard');
      logStep('恢复测试记录：键盘触发文件选择器', byKeyboard);
      assertOrProbe(
        byKeyboard.nodeName === 'INPUT' && byKeyboard.dataReviewTestFile && byKeyboard.inputType === 'file',
        '键盘触发恢复测试记录未落到隐藏 input',
        byKeyboard,
      );
    };

    // ============ 阶段 A：改前复现与回归：短屏首页 / 长文问答整页溢出 ============
    await setViewport(1440, 620);
    await navigateHome();
    const homeMeas = {};
    homeMeas['1440x620'] = await measureOverflow('首页 1440x620');
    for (const [w, h] of [[1280, 720], [1366, 768]]) {
      await setViewport(w, h);
      await reloadHome();
      homeMeas[`${w}x${h}`] = await measureOverflow(`首页 ${w}x${h}`);
    }

    // 在 1440×620 准备长文问答：先验证右栏「恢复测试记录」隐藏输入仍可导入/键盘触发/读屏命名，再导入临时长稿
    await setViewport(1440, 620);
    await reloadHome();
    await testRestoreRecordImport();
    await importTempDoc();
    await setDocCheck(tempDoc.title);
    await switchTab('问答');
    const qaBefore = await evaluate(`document.querySelectorAll('.qa-turn').length`);
    const qaInputExpr = `document.querySelector('.qa-textarea')`;
    await waitFor(
      '导入提示消失后操作输入区',
      async () => await evaluate(`!document.querySelector('.toast')`),
      6000,
      120,
    );
    await realClick(qaInputExpr, '问答输入框', { after: 120 });
    await clearAndType('抽检阈值从3调到4以后，命中率和召回率怎么变化？');
    const qaDraft = await evaluate(`document.querySelector('.qa-textarea')?.value || ''`);
    assertOrProbe(qaDraft.length > 8, '问答真实输入未生效', { qaDraft });
    await clickButton('提问', '.qa-inputbar', { after: 160 });
    await waitFor(
      '本地问答回答生成',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          if (turns.length <= ${qaBefore}) return false;
          const last = turns[turns.length - 1];
          return Boolean(last.querySelector('.qa-a')) && (last.textContent || '').length > 40 && !document.querySelector('.qa-turn-pending');
        })()`),
      20000,
      140,
    );
    const qaAnswerInfo = await evaluate(`(() => {
      const turns = document.querySelectorAll('.qa-turn');
      const last = turns[turns.length - 1];
      return { turns: turns.length, textLen: (last?.textContent || '').length, text: (last?.textContent || '').slice(0, 120) };
    })()`);
    logStep('第一次本地问答完成', qaAnswerInfo);
    const scrapeQaScroll = async () => {
      await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .qa-scroll');
        if (sc) { sc.scrollTop = sc.scrollHeight; sc.dispatchEvent(new Event('scroll', { bubbles: true })); }
        return sc ? { scrollTop: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight } : null;
      })()`);
      await sleep(200);
    };
    homeMeas['longQa1440x620'] = { ...(await scrapeQaScroll(), await measureOverflow('长文问答 1440x620')) };
    for (const [w, h] of [[1280, 720], [1366, 768]]) {
      await setViewport(w, h);
      await reloadHome();
      await switchTab('问答').catch(() => {});
      await waitFor('刷新后问答内容仍在', async () =>
        await evaluate(`document.querySelectorAll('.qa-turn').length >= ${qaBefore + 1}`),
      );
      await scrapeQaScroll();
      homeMeas[`longQa${w}x${h}`] = await measureOverflow(`长文问答 ${w}x${h}`);
    }
    for (const key of ['1440x620', '1280x720', '1366x768', 'longQa1440x620', 'longQa1280x720', 'longQa1366x768']) {
      const m = homeMeas[key];
      assertOrProbe(m.overflowX <= 0 && m.overflowY <= 0, `整页溢出（${key}）`, {
        overflowX: m.overflowX,
        overflowY: m.overflowY,
        hiddenInputs: m.hiddenInputs,
      });
      for (const h of m.hiddenInputs) {
        assertOrProbe(
          h.bottom <= m.innerHeight + 1 && h.top >= -1,
          `隐藏文件输入超出视口（${key}）`,
          h,
        );
      }
    }
    const firstInput = homeMeas['1440x620'].hiddenInputs.find((h) => h.data === 'review-test-file');
    logStep('首页关键值 1440x620', {
      rootScrollHeight1440x620: homeMeas['1440x620'].rootScrollHeight,
      reviewFileInputBottom: firstInput?.bottom ?? null,
    });

    // ============ 阶段 B：准备长讲稿 + 本地测试音，展开波形/字幕/分片清单后测量 ============
    await setViewport(1440, 900);
    await reloadHome();
    await switchTab('问答').catch(() => {});
    // 确保只勾选临时长稿
    await setDocCheck(tempDoc.title);
    // 打开朗读串讲（实验）：点击右栏实验区
    if (!await evaluate(`document.querySelector('[data-experiments]').open`)) {
      await realClick(`document.querySelector('[data-experiments] > summary')`, '更多 · 实验', { after: 160 });
    }
    const sixCellExpr = `document.querySelector('[data-experiment="lecture"]')`;
    await realClick(sixCellExpr, '实验区·朗读串讲（实验）', { after: 300 });
    await waitFor('听讲标签打开', async () =>
      await evaluate(`Boolean(document.querySelector('.lecture-page')) || Boolean(document.querySelector('.lecture-cover')) || Boolean(document.querySelector('.lecture-lines'))`),
    );
    // 若已处于听讲进行中，返回封面；随后重新编排确保基于当前勾选
    if (await evaluate(`Boolean(document.querySelector('.lecture-lines')) && !document.querySelector('.lecture-cover')`)) {
      await clickButton('返回封面', '.lecture-page', { after: 220 });
      await waitFor('返回听讲封面', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover'))`));
    }
    await waitFor('听讲封面出现', async () => await evaluate(`Boolean(document.querySelector('.lecture-cover'))`));
    await clickButton('重新编排', '.lecture-cover', { after: 280 });
    await waitFor(
      '重新编排后封面包含临时长稿',
      async () =>
        await evaluate(`(() => {
          const cover = document.querySelector('.lecture-cover');
          if (!cover) return false;
          const info = cover.querySelector('.lecture-cover-info')?.textContent || '';
          return cover.textContent.includes(${JSON.stringify(tempDoc.title)}) || info.length > 0;
        })()`),
      12000,
    );
    const coverInfo = await evaluate(`(() => {
      const cover = document.querySelector('.lecture-cover');
      return {
        title: (cover?.querySelector('.lecture-cover-title')?.textContent || '').trim(),
        info: (cover?.querySelector('.lecture-cover-info')?.textContent || '').replace(/\\s+/g, ' ').trim(),
      };
    })()`);
    logStep('讲稿封面信息', coverInfo);
    await clickButton('开始听讲', '.lecture-cover', { after: 300 });
    await waitFor('进入听讲逐句稿', async () =>
      await evaluate(`Boolean(document.querySelector('.lecture-audio-player')) && document.querySelectorAll('.lecture-line').length > 0`),
    );
    const lectureMeta = await evaluate(`(() => ({
      lineCount: document.querySelectorAll('.lecture-line').length,
      title: (document.querySelector('.lecture-head-title')?.textContent || '').trim(),
    }))()`);
    logStep('长讲稿已生成', lectureMeta);
    assertOrProbe(lectureMeta.lineCount >= 10, '讲稿句数不足', lectureMeta);

    const playerInfo = async () => await evaluate(`(() => {
      const player = document.querySelector('.lecture-audio-player');
      const controls = document.querySelector('.lecture-controls');
      const scroller = player?.closest('.tab-scroll');
      const wave = document.querySelector('.audio-waveform-canvas');
      const segs = Array.from(document.querySelectorAll('.lecture-audio-seg'));
      const audio = document.querySelector('.lecture-audio-element');
      const pr = player?.getBoundingClientRect();
      const cr = controls?.getBoundingClientRect();
      const sr = scroller?.getBoundingClientRect();
      const wr = wave?.getBoundingClientRect();
      return {
        playerHeight: pr ? Math.round(pr.height) : null,
        playerTop: pr ? Math.round(pr.top) : null,
        playerBottom: pr ? Math.round(pr.bottom) : null,
        controlsTop: cr ? Math.round(cr.top) : null,
        controlsBottom: cr ? Math.round(cr.bottom) : null,
        scrollerTop: sr ? Math.round(sr.top) : null,
        scrollerBottom: sr ? Math.round(sr.bottom) : null,
        overlapWithControls: pr && cr ? Math.max(0, Math.round(Math.min(pr.bottom, cr.bottom) - Math.max(pr.top, cr.top))) : null,
        coversScrollerBottom: pr && sr ? Math.round(pr.bottom - sr.bottom) : null,
        segCount: segs.length,
        readyCount: document.querySelectorAll('.lecture-audio-seg--ready').length,
        waveformVisible: Boolean(wave && wr && wr.width > 0 && wr.height > 0),
        subtitle: (document.querySelector('.lecture-audio-subtitle-text')?.textContent || '').trim().slice(0, 40),
        audioPaused: audio ? audio.paused : null,
        audioTime: audio ? Number(audio.currentTime.toFixed(2)) : null,
        detailsExpandedAttr: document.querySelector('.lecture-audio-details')?.hasAttribute('hidden') === false || null,
      };
    })()`);
    const expandDetailsIfAny = async () => {
      const hasToggle = await evaluate(`Boolean(window.__r6.btn('展开详情', '.lecture-audio-player')) || Boolean(window.__r6.btn('展开详情', '.lecture-audio-shell'))`);
      logStep('详情折叠开关存在', hasToggle);
      if (hasToggle) {
        await clickButton('展开详情', '.lecture-audio-player', { after: 200 }).catch(async () => {
          await clickButton('展开详情', '.lecture-audio-shell', { after: 200 });
        });
      }
      return hasToggle;
    };

    // 点击播放合成语音
    await clickButton('播放合成语音', '.lecture-audio-player', { after: 260 });
    const hadDetailsToggle = await expandDetailsIfAny();
    await waitFor(
      '全部分片就绪且真实波形/字幕/分片清单可见',
      async () =>
        await evaluate(`(() => {
          const segs = Array.from(document.querySelectorAll('.lecture-audio-seg'));
          if (segs.length === 0) return false;
          if (!segs.every((s) => s.classList.contains('lecture-audio-seg--ready'))) return false;
          const wave = document.querySelector('.audio-waveform-canvas');
          const wr = wave?.getBoundingClientRect();
          if (!wave || !wr || wr.width <= 0 || wr.height <= 0) return false;
          const subtitle = document.querySelector('.lecture-audio-subtitle-text')?.textContent || '';
          return subtitle.trim().length > 0;
        })()`),
      60000,
      180,
    );
    // 确保仍在播放；若已播完则点击播放
    const ensurePlaying = async () => {
      const state = await evaluate(`(() => {
        const a = document.querySelector('.lecture-audio-element');
        const playBtn = window.__r6.btn('播放', '.lecture-audio-player') || window.__r6.btn('播放合成语音', '.lecture-audio-player') || window.__r6.btn('暂停', '.lecture-audio-player');
        return { paused: a?.paused ?? true, ended: a?.ended ?? false, time: a?.currentTime ?? 0, btn: playBtn ? window.__r6.norm(playBtn.textContent) : null };
      })()`);
      if (state.paused) {
        if (state.btn === '暂停') return state;
        const picked = state.btn === '播放合成语音' || state.btn === '生成并播放' || state.btn === '播放已缓存分片' ? state.btn : '播放合成语音';
        await clickButton(picked, '.lecture-audio-player', { after: 260 });
        await waitFor('正篇音频播放中', async () => await evaluate(`(() => { const a = document.querySelector('.lecture-audio-element'); return Boolean(a && !a.paused); })()`), 5000);
      }
      return state;
    };

    const audioState = async () => await evaluate(`(() => {
      const a = document.querySelector('.lecture-audio-element');
      return {
        exists: Boolean(a),
        playing: Boolean(a && !a.paused),
        paused: a ? a.paused : null,
        ended: a ? a.ended : null,
        time: a ? Number(a.currentTime.toFixed(3)) : null,
      };
    })()`);

    const ensurePlayingNow = async (tag) => {
      await ensurePlaying();
      const deadline = Date.now() + 4500;
      let st = await audioState();
      while (Date.now() < deadline) {
        st = await audioState();
        if (st.playing && st.time <= 0.8) return st;
        if (!st.playing) await ensurePlaying();
        await sleep(90);
      }
      assertOrProbe(false, `正篇未处于可插话的播放位置（${tag}）`, st);
      return st;
    };

    const viewportAudit = async (tag) => {
      const info = await playerInfo();
      const m = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const bar = document.querySelector('.lecture-audio-player');
        const controls = document.querySelector('.lecture-controls');
        const last = document.querySelector('.lecture-line:last-child');
        const sr = sc?.getBoundingClientRect();
        const br = bar?.getBoundingClientRect();
        const cr = controls?.getBoundingClientRect();
        const root = document.documentElement;
        const details = document.querySelector('.lecture-audio-details');
        const dr = details?.getBoundingClientRect();
        const coarse = window.matchMedia ? window.matchMedia('(pointer: coarse)').matches : false;
        const btn = window.__r6.btn('插话', '.lecture-audio-player');
        const btnRect = btn ? window.__r6.hitInfo(btn) : null;
        const hasRootOverflow = root.scrollHeight > innerHeight + 1 || root.scrollWidth > innerWidth + 1;
        const rootOffenders = [];
        if (hasRootOverflow) {
          document.querySelectorAll('body *').forEach((el) => {
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return;
            const positioned = cs.position !== 'static';
            const inTabScroll = Boolean(el.closest('.tab-scroll'));
            if (!positioned && inTabScroll) return;
            if (r.bottom > innerHeight + 1) {
              rootOffenders.push({ tag: el.tagName, cls: String(el.className).slice(0, 80), position: cs.position, top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), inTabScroll });
            }
          });
        }
        const describeBox = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
            scrollH: el.scrollHeight, clientH: el.clientHeight, scrollTop: el.scrollTop,
            position: cs.position, overflow: cs.overflow, overflowY: cs.overflowY, height: cs.height, minHeight: cs.minHeight,
          };
        };
        const layoutInfo = !hasRootOverflow
          ? null
          : {
              root: { scrollH: root.scrollHeight, clientH: root.clientHeight, scrollTop: root.scrollTop, overflowY: getComputedStyle(root).overflowY, bodyOverflow: getComputedStyle(document.body).overflowY, winScrollY: window.scrollY },
              boxes: {
                app: describeBox('.app'), appBg: describeBox('.app-bg'), topbar: describeBox('.topbar'),
                workspace: describeBox('.workspace'), center: describeBox('.center-panel'), tabBody: describeBox('.tab-body'), tabScroll: describeBox('.tab-scroll'),
              },
              topbarChildren: (() => {
                const tb = document.querySelector('.topbar');
                if (!tb) return [];
                const out = [];
                for (const child of tb.children) {
                  const r = child.getBoundingClientRect();
                  const cs = getComputedStyle(child);
                  const prev = child.style.display;
                  child.style.display = 'none';
                  const hiddenH = root.scrollHeight;
                  child.style.display = prev;
                  out.push({ tag: child.tagName, cls: String(child.className).slice(0, 50), position: cs.position, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], hiddenH });
                }
                return out;
              })(),
              btnRects: (() => {
                const tb = document.querySelector('.topbar');
                if (!tb) return [];
                return [...tb.querySelectorAll('button')].map((b) => {
                  const r = b.getBoundingClientRect();
                  return { label: b.getAttribute('aria-label') || b.textContent.trim().slice(0, 12), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] };
                });
              })(),
            };
        const overflowSource = (() => {
          if (root.scrollHeight <= innerHeight + 1) return null;
          const base = root.scrollHeight;
          let node = document.body;
          const path = [];
          for (let depth = 0; depth < 18; depth++) {
            let found = null;
            for (const child of node.children) {
              const prev = child.style.display;
              child.style.display = 'none';
              const h = root.scrollHeight;
              child.style.display = prev;
              if (h < base - 1) { found = child; break; }
            }
            if (!found) break;
            path.push(found.tagName + '.' + String(found.className).slice(0, 70) + '#' + found.id);
            node = found;
          }
          return { base, path, leafClass: String(node.className).slice(0, 120), leafTag: node.tagName };
        })();
        return {
          rootOverflowX: root.scrollWidth - innerWidth,
          rootOverflowY: root.scrollHeight - innerHeight,
          innerWidth, innerHeight,
          bodyRect: (() => { const b = document.body.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height), scrollHeight: document.body.scrollHeight }; })(),
          rootOffenders: rootOffenders.slice(0, 12),
          overflowSource,
          layoutInfo,
          tabScrollHeight: sc?.scrollHeight ?? null,
          tabClientHeight: sc?.clientHeight ?? null,
          tabScrollWidth: sc?.scrollWidth ?? null,
          tabClientWidth: sc?.clientWidth ?? null,
          barHeight: br ? Math.round(br.height) : null,
          barBottom: br ? Math.round(br.bottom) : null,
          scrollerTop: sr ? Math.round(sr.top) : null,
          scrollerBottom: sr ? Math.round(sr.bottom) : null,
          controlsTop: cr ? Math.round(cr.top) : null,
          detailsVisible: Boolean(details && !details.hasAttribute('hidden') && dr && dr.width > 0 && dr.height > 0),
          detailsHeight: dr ? Math.round(dr.height) : null,
          coarse,
          interjectBtn: btnRect ? { width: btnRect.width, height: btnRect.height } : null,
          lineCount: document.querySelectorAll('.lecture-line').length,
        };
      })()`);
      let scrollCheck = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        if (!sc) return null;
        sc.scrollTop = sc.scrollHeight;
        return { scrollTop: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight };
      })()`);
      // 若返回正篇时的逐句跟随后续平滑滚动仍在进行，重复落到真正的可滚动底部并确认连续稳定
      let stableAtBottom = 0;
      for (let i = 0; i < 12; i += 1) {
        await sleep(150);
        scrollCheck = await evaluate(`(() => {
          const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
          if (!sc) return null;
          const max = sc.scrollHeight - sc.clientHeight;
          const atBottom = sc.scrollTop >= max - 2;
          if (!atBottom) sc.scrollTop = max;
          return { scrollTop: sc.scrollTop, max, atBottom };
        })()`);
        if (scrollCheck && scrollCheck.atBottom) {
          stableAtBottom += 1;
          if (stableAtBottom >= 2) break;
        } else {
          stableAtBottom = 0;
        }
      }
      await sleep(200);
      const reach = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const last = document.querySelector('.lecture-line:last-child');
        const controls = document.querySelector('.lecture-controls');
        const bar = document.querySelector('.lecture-audio-player');
        const lr = last?.getBoundingClientRect();
        const cr = controls?.getBoundingClientRect();
        const br = bar?.getBoundingClientRect();
        const sr = sc?.getBoundingClientRect();
        const ib = window.__r6.btn('插话', '.lecture-audio-player');
        const ibInfo = ib ? window.__r6.hitInfo(ib) : null;
        return {
          lastLineTop: lr ? Math.round(lr.top) : null,
          lastLineBottom: lr ? Math.round(lr.bottom) : null,
          controlsTop: cr ? Math.round(cr.top) : null,
          scrollerTop: sr ? Math.round(sr.top) : null,
          barTop: br ? Math.round(br.top) : null,
          barBottom: br ? Math.round(br.bottom) : null,
          barStuck: Boolean(br && sr && br.top >= sr.top - 2 && br.bottom <= (cr ? cr.top : innerHeight) + 2),
          interjectHittable: ibInfo ? ibInfo.hittable : null,
          scrollTop: sc?.scrollTop ?? null,
          max: sc ? sc.scrollHeight - sc.clientHeight : null,
        };
      })()`);
      logStep(`视口布局复测 ${tag}`, {
        inner: `${m.innerWidth}x${m.innerHeight}`,
        rootOverflowX: m.rootOverflowX,
        rootOverflowY: m.rootOverflowY,
        barHeight: info.playerHeight,
        overlapWithControls: info.overlapWithControls,
        coversScrollerBottom: info.coversScrollerBottom,
        tabScrollWidth: m.tabScrollWidth,
        tabClientWidth: m.tabClientWidth,
        tabScrollMax: scrollCheck?.max,
        detailsVisible: m.detailsVisible,
        detailsHeight: m.detailsHeight,
        waveformVisible: info.waveformVisible,
        segments: `${info.readyCount}/${info.segCount}`,
        subtitle: info.subtitle,
        controlsTop: m.controlsTop,
        lastLineTop: reach.lastLineTop,
        lastLineBottom: reach.lastLineBottom,
        barTopAfterScroll: reach.barTop,
        barStuck: reach.barStuck,
        interjectHittableAtBottom: reach.interjectHittable,
        coarse: m.coarse,
        interjectTouchTarget: m.interjectBtn,
      });
      assertOrProbe(m.rootOverflowX <= 0 && m.rootOverflowY <= 0, `整页溢出（${tag}）`, m);
      assertOrProbe((m.tabScrollWidth ?? 0) <= (m.tabClientWidth ?? 0) + 1, `中栏水平溢出（${tag}）`, m);
      assertOrProbe(info.playerHeight <= 240, `常驻播放器过高（${tag}）`, { playerHeight: info.playerHeight });
      assertOrProbe(info.overlapWithControls === 0, `播放器与底栏重叠（${tag}）`, info);
      assertOrProbe(
        m.detailsVisible && info.waveformVisible && info.segCount > 0 && info.readyCount === info.segCount && info.subtitle.length > 0,
        `详情未全部展开或波形/字幕/分片清单缺失（${tag}）`,
        {
          detailsVisible: m.detailsVisible,
          waveformVisible: info.waveformVisible,
          readyCount: info.readyCount,
          segCount: info.segCount,
          subtitle: info.subtitle,
        },
      );
      assertOrProbe((scrollCheck?.max ?? 0) > 80, `逐句稿没有可滚动空间（${tag}）`, scrollCheck);
      assertOrProbe(
        reach.lastLineBottom !== null && reach.controlsTop !== null && reach.lastLineBottom <= reach.controlsTop + 2,
        `逐句稿末句被底栏遮挡（${tag}）`,
        reach,
      );
      assertOrProbe(
        reach.barStuck === true && reach.interjectHittable === true,
        `滚到长稿末尾后常驻播放控件未吸顶或不可命中（${tag}）`,
        reach,
      );
      return { info, m, scrollCheck, reach };
    };

    const restartFromLineZero = async (mode, tag) => {
      await ensurePlaying();
      // 先把第一句滚回可见区，再选第一句正文内的非交互落点，避免窄屏居中点恰好落在句内“回原句/引用”按钮上
      await evaluate(`(() => { const el = document.querySelector('.lecture-line'); if (el) el.scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`);
      await sleep(280);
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
            let clearance = Infinity;
            for (const b of blockers) {
              const dx = Math.max(b.left - x, 0, x - b.right);
              const dy = Math.max(b.top - y, 0, y - b.bottom);
              clearance = Math.min(clearance, Math.hypot(dx, dy));
            }
            if (!best || clearance > best.clearance) {
              best = { x, y, clearance: Math.round(clearance), hitTag: hit.tagName, hitClass: typeof hit.className === 'string' ? hit.className.slice(0, 80) : '' };
            }
          }
        }
        return best ? { ...best, hittable: true, lineRect: { top: Math.round(r.top), bottom: Math.round(r.bottom) } } : { hittable: false, lineRect: { top: Math.round(r.top), bottom: Math.round(r.bottom) } };
      })()`);
      assertOrProbe(pt && pt.hittable, `第一句不可真实命中（${tag}）`, pt);
      if (mode === 'touch') await touchTap(pt.x, pt.y, 40);
      else await mouseClick(pt.x, pt.y, 30);
      await sleep(160);
      await waitFor('点句后从开头继续播放', async () => {
        const st = await audioState();
        const firstCurrent = await evaluate(`Boolean(document.querySelector('.lecture-line')?.classList.contains('is-current'))`);
        return st.playing && st.time <= 0.9 && firstCurrent;
      }, 4000, 80);
      const ok = await evaluate(`({
        drawerOpen: Boolean(document.querySelector('.drawer-left')),
        readerOpen: Boolean(document.querySelector('.reader-title')),
      })`);
      logStep(`点句回开头（${tag}）`, { ...(await audioState()), click: pt, ...ok });
      assertOrProbe(!ok.drawerOpen && !ok.readerOpen, `点句回开头时误触了句内交互控件（${tag}）`, { pt, ...ok });
    };

    const inspectInput = async () => await evaluate(`(() => {
      const input = document.querySelector('.lecture-interject-input');
      const panel = document.querySelector('.lecture-interject');
      const body = panel?.querySelector('.lecture-interject-body');
      const bar = document.querySelector('.lecture-audio-player');
      const controls = document.querySelector('.lecture-controls');
      const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
      if (!input || !panel) return null;
      const ir = input.getBoundingClientRect();
      const br = bar?.getBoundingClientRect();
      const cr = controls?.getBoundingClientRect();
      const sr = sc?.getBoundingClientRect();
      const cx = ir.left + ir.width / 2;
      const cy = ir.top + ir.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const bandTop = Math.max(sr ? sr.top : 0, br && br.height > 0 ? Math.min(br.bottom, sr ? sr.bottom : innerHeight) : (sr ? sr.top : 0));
      const bandBottom = Math.min(sr ? sr.bottom : innerHeight, cr && cr.height > 0 ? Math.max(cr.top, sr ? sr.top : 0) : (sr ? sr.bottom : innerHeight));
      const hitPoints = [0.15, 0.5, 0.85].map((ratio) => {
        const y = ir.top + ir.height * ratio;
        const at = document.elementFromPoint(cx, y);
        return {
          ratio,
          y: Math.round(y),
          isInput: Boolean(at && (at === input || input.contains(at))),
          tag: at?.tagName ?? null,
          cls: typeof at?.className === 'string' ? at.className.slice(0, 80) : '',
        };
      });
      const insideScrollerX = !sr || (ir.left >= sr.left - 0.5 && ir.right <= sr.right + 0.5);
      const fullyInBand =
        ir.width > 60 &&
        ir.height >= 20 &&
        bandBottom > bandTop &&
        ir.top >= bandTop - 0.5 &&
        ir.bottom <= bandBottom + 0.5 &&
        insideScrollerX &&
        ir.top >= 0 &&
        ir.bottom <= innerHeight;
      return {
        rect: { top: Math.round(ir.top), bottom: Math.round(ir.bottom), height: Math.round(ir.height), left: Math.round(ir.left), right: Math.round(ir.right) },
        rawRect: { top: Number(ir.top.toFixed(2)), bottom: Number(ir.bottom.toFixed(2)), left: Number(ir.left.toFixed(2)), right: Number(ir.right.toFixed(2)) },
        centerX: cx,
        centerY: cy,
        bandTop: Math.round(bandTop),
        bandBottom: Math.round(bandBottom),
        topClearance: Number((ir.top - bandTop).toFixed(2)),
        bottomClearance: Number((bandBottom - ir.bottom).toFixed(2)),
        barBottom: br ? Math.round(br.bottom) : null,
        controlsTop: cr ? Math.round(cr.top) : null,
        scrollerTop: sr ? Math.round(sr.top) : null,
        scrollerBottom: sr ? Math.round(sr.bottom) : null,
        hitIsInput: Boolean(hit && (hit === input || input.contains(hit))),
        hitTag: hit?.tagName ?? null,
        hitClass: typeof hit?.className === 'string' ? hit.className.slice(0, 100) : '',
        hitPoints,
        focused: document.activeElement === input,
        disabled: Boolean(input.disabled),
        bodyHidden: body ? body.hasAttribute('hidden') : null,
        fullyInBand,
        visibleBand: fullyInBand,
        inViewport: ir.top >= 0 && ir.bottom <= innerHeight && ir.left >= 0 && ir.right <= innerWidth,
      };
    })()`);

    const auditBranch = async () => await evaluate(`(() => {
      const panel = document.querySelector('.lecture-interject');
      const a = document.querySelector('.lecture-audio-element');
      const input = document.querySelector('.lecture-interject-input');
      const body = panel?.querySelector('.lecture-interject-body');
      const answerEl = panel?.querySelector('.lecture-interject-answer');
      const citationButtons = Array.from(panel?.querySelectorAll('.lecture-interject-citations button') || []);
      let snapshot = null;
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith('xunye:lecture-interject:')) {
          try { snapshot = JSON.parse(localStorage.getItem(key) || 'null'); } catch { snapshot = null; }
        }
      }
      return {
        branchCount: document.querySelectorAll('.lecture-interject').length,
        id: panel?.getAttribute('data-interject-id') ?? null,
        inDom: Boolean(panel),
        bodyHidden: body ? body.hasAttribute('hidden') : null,
        audioPaused: a ? a.paused : null,
        audioTime: a ? Number(a.currentTime.toFixed(3)) : null,
        status: (panel?.querySelector('.lecture-interject-status')?.textContent || '').trim(),
        head: panel ? (panel.querySelector('.lecture-interject-head')?.textContent || '').replace(/\\s+/g, ' ').trim() : '',
        scopeText: (panel?.querySelector('.lecture-interject-scope')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        sentence: (panel?.querySelector('.lecture-interject-sentence')?.textContent || '').trim(),
        questionValue: input ? input.value : null,
        answerText: answerEl ? (answerEl.textContent || '').trim() : null,
        answerStatusTag: panel ? (panel.querySelector('.lecture-interject-answer-head .tag')?.textContent || '').trim() : null,
        citations: citationButtons.length,
        firstCitation: (() => {
          const c = panel?.querySelector('.lecture-interject-citation');
          if (!c) return null;
          return {
            text: (c.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
            hasButton: Boolean(c.querySelector('button')),
          };
        })(),
        snapshot: snapshot ? {
          id: snapshot.id,
          phase: snapshot.phase,
          collapsed: snapshot.collapsed,
          anchor: snapshot.anchor,
          checkedDocIds: snapshot.checkedDocIds,
          checkedDocs: snapshot.checkedDocs,
          currentLine: snapshot.currentLine,
          restore: snapshot.restore ?? null,
          synth: snapshot.synth ?? null,
        } : null,
      };
    })()`);

    const waitSavedBranch = async (id) =>
      await waitFor(
        '插话快照落盘',
        async () => {
          const st = await auditBranch();
          return st.snapshot && st.snapshot.id === id ? st.snapshot : null;
        },
        3000,
        70,
      );

    const prepareRestoreCapture = async () =>
      await evaluate(`(() => {
        window.__r6RestoreCapture = null;
        if (window.__r6RestoreObserver?.disconnect) window.__r6RestoreObserver.disconnect();
        const panel = document.querySelector('.lecture-interject');
        if (!panel) return false;
        const grab = () => {
          const status = panel.querySelector('.lecture-interject-status')?.textContent || '';
          if (status.includes('已回正篇') && !window.__r6RestoreCapture) {
            const a = document.querySelector('.lecture-audio-element');
            const waveHead = document.querySelector('.lecture-audio-wave-head')?.textContent || '';
            const m = waveHead.match(/第\\s*(\\d+)\\s*片/);
            window.__r6RestoreCapture = {
              status: status.trim(),
              audioPaused: a ? a.paused : null,
              audioTime: a ? Number(a.currentTime.toFixed(3)) : null,
              segmentNo: m ? Number(m[1]) : null,
              waveHead: waveHead.replace(/\\s+/g, ' ').trim().slice(0, 100),
              capturedAt: Date.now(),
            };
          }
        };
        const mo = new MutationObserver(grab);
        mo.observe(panel, { subtree: true, childList: true, characterData: true, attributes: true });
        window.__r6RestoreObserver = mo;
        grab();
        return true;
      })()`);

    const verifyRestore = async (tag, anchor, expectedPlay = true) => {
      const capture = await waitFor(
        '回正篇后恢复状态出现',
        async () => await evaluate(`window.__r6RestoreCapture`),
        6000,
        60,
      );
      const saved = await waitFor(
        '回正篇后支线快照落盘',
        async () => {
          const st = await auditBranch();
          return st.snapshot && st.snapshot.phase === 'restored' ? st.snapshot : null;
        },
        3000,
        70,
      );
      const domStatus = await evaluate(`(document.querySelector('.lecture-interject-status')?.textContent || '').trim()`);
      const uiErrorMatch = capture.status.match(/误差\s*([0-9.]+)\s*秒/);
      const uiError = uiErrorMatch ? Number(uiErrorMatch[1]) : null;
      const restore = saved.restore ?? null;
      const actualGlobal =
        capture.segmentNo !== null && capture.audioTime !== null
          ? (capture.segmentNo - 1) * LECTURE_TONE_SEC + capture.audioTime
          : null;
      const actualError = actualGlobal !== null ? Math.abs(actualGlobal - anchor.globalTimeSec) : null;
      const audioAfter = await audioState();
      logStep(`回正篇实测（${tag}）`, {
        status: capture.status,
        uiError,
        actualError,
        anchorGlobal: Number(anchor.globalTimeSec.toFixed(3)),
        captured: { segmentNo: capture.segmentNo, audioTime: capture.audioTime, audioPaused: capture.audioPaused },
        restore: restore
          ? { audioRestored: restore.audioRestored, withinTolerance: restore.withinTolerance, errorSec: restore.errorSec, played: restore.played }
          : null,
        audioAfter,
        domStatus: domStatus.slice(0, 100),
      });
      assertOrProbe(Boolean(capture && capture.status.includes('已回正篇')), `回正篇后未显示已回正篇（${tag}）`, capture);
      assertOrProbe(
        restore && restore.audioRestored === true && restore.withinTolerance === true && restore.errorSec <= 1,
        `回正篇恢复误差超限（${tag}）`,
        restore,
      );
      assertOrProbe(uiError !== null && uiError <= 1, `界面显示的恢复误差超过 1 秒（${tag}）`, { uiError, status: capture.status });
      assertOrProbe(
        actualError !== null && actualError <= 1,
        `实际音频位置与插话锚点误差超过 1 秒（${tag}）`,
        { actualError, actualGlobal, anchorGlobal: anchor.globalTimeSec, capture },
      );
      if (expectedPlay) {
        assertOrProbe(
          capture.audioPaused === false && audioAfter.playing === true,
          `回正篇后未继续播放（${tag}）`,
          { capture, audioAfter },
        );
      }
      const collapsed = await evaluate(`(() => {
        const body = document.querySelector('.lecture-interject-body');
        return body ? body.hasAttribute('hidden') : null;
      })()`);
      assertOrProbe(collapsed === true, `回正篇后支线未折叠（${tag}）`, { collapsed });
      return { capture, restore, actualError, uiError };
    };

    const waitInputReady = async (mode, tag) => {
      // 首次打开即验收：不手动滚动、不靠延长等待；等两帧布局落稳后直接检查实际可见区与真实命中
      await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
      const initial = await inspectInput();
      const diagExtra = await evaluate(`(() => {
        const panel = document.querySelector('.lecture-interject');
        const pr = panel?.getBoundingClientRect();
        const sc = document.querySelector('.center-panel .tab-scroll') || document.querySelector('.tab-scroll');
        const sr = sc?.getBoundingClientRect();
        const body = panel?.querySelector('.lecture-interject-body');
        return {
          panelRect: pr ? { top: Math.round(pr.top), bottom: Math.round(pr.bottom), height: Math.round(pr.height) } : null,
          scrollerRect: sr ? { top: Math.round(sr.top), bottom: Math.round(sr.bottom), height: Math.round(sr.height) } : null,
          scrollTop: sc?.scrollTop ?? null,
          scrollMax: sc ? sc.scrollHeight - sc.clientHeight : null,
          bodyHidden: body ? body.hasAttribute('hidden') : null,
          activeClass: typeof document.activeElement?.className === 'string' ? document.activeElement.className : document.activeElement?.tagName,
          windowScrollY: window.scrollY,
        };
      })()`);
      logStep(`打开插话后输入框初态（${tag}）`, initial);
      assertOrProbe(
        Boolean(
          initial &&
            initial.fullyInBand &&
            initial.hitIsInput &&
            initial.hitPoints.every((p) => p.isInput) &&
            (mode === 'touch' || initial.focused) &&
            !initial.disabled,
        ),
        `首次打开插话输入框未完整处于可见区、未真实命中或未聚焦（触控需点按聚焦；${tag}）`,
        { initial, extra: diagExtra },
      );
      if (mode === 'mouse') {
        await mouseClick(initial.centerX, initial.centerY, 30);
        await sleep(140);
      } else if (mode === 'touch') {
        await touchTap(initial.centerX, initial.centerY, 40);
        await sleep(180);
      }
      const after = await inspectInput();
      logStep(`输入框聚焦结果（${tag}）`, {
        focused: after.focused,
        autoFocused: initial.focused,
        rect: after.rect,
        band: [after.bandTop, after.bandBottom],
        topClearance: after.topClearance,
        bottomClearance: after.bottomClearance,
        hit: after.hitIsInput,
        hitPoints: after.hitPoints,
      });
      assertOrProbe(
        after.focused === true && after.fullyInBand && after.hitPoints.every((p) => p.isInput),
        `插话输入框聚焦后不可用或移出可见区（${tag}）`,
        after,
      );
      return after;
    };

    await ensurePlaying();
    const playbackAfterReady = await playerInfo();
    logStep('全部分片就绪后播放器状态（1440×900）', {
      ...playbackAfterReady,
      audioMockRequests: audioMock.requests.length,
    });

    // 详情折叠/展开回归：默认常驻区只留必要控件与合成标识
    await clickButton('收起详情', '.lecture-audio-player', { after: 180 });
    const collapsedState = await evaluate(`(() => {
      const d = document.querySelector('.lecture-audio-details');
      const r = d?.getBoundingClientRect();
      const p = document.querySelector('.lecture-audio-player')?.getBoundingClientRect();
      const b = window.__r6.btn('展开详情', '.lecture-audio-player');
      return {
        hidden: d?.hasAttribute('hidden') ?? null,
        detailsH: r ? Math.round(r.height) : null,
        playerH: p ? Math.round(p.height) : null,
        toggleAria: b?.getAttribute('aria-expanded') ?? null,
      };
    })()`);
    logStep('详情折叠测试', collapsedState);
    assertOrProbe(collapsedState.hidden === true && collapsedState.detailsH === 0 && collapsedState.playerH <= 240, '详情收起失败或常驻区未保持紧凑', collapsedState);
    assertOrProbe(collapsedState.toggleAria === 'false', '折叠后 aria-expanded 状态错误', collapsedState);
    await clickButton('展开详情', '.lecture-audio-player', { after: 180 });
    await waitFor(
      '详情重新展开且真实波形恢复可见',
      async () =>
        await evaluate(`(() => {
          const d = document.querySelector('.lecture-audio-details');
          const w = document.querySelector('.audio-waveform-canvas');
          const r = d?.getBoundingClientRect();
          const wr = w?.getBoundingClientRect();
          const b = window.__r6.btn('收起详情', '.lecture-audio-player');
          return Boolean(d && !d.hasAttribute('hidden') && r && r.height > 0 && w && wr && wr.width > 0 && b?.getAttribute('aria-expanded') === 'true');
        })()`),
      3000,
      80,
    );
    await viewportAudit('1440x900');

    // 1366×768：展开详情后测量播放器与底栏重叠
    await setViewport(1366, 768);
    await sleep(350);
    const player1366 = await playerInfo();
    logStep('1366×768 播放器测量（全部展开）', player1366);
    assertOrProbe(
      player1366.playerHeight <= 240 && player1366.overlapWithControls === 0 && player1366.coversScrollerBottom <= 0,
      '1366×768 播放器常驻区过高或与底栏重叠',
      player1366,
    );
    await viewportAudit('1366x768');
    await restartFromLineZero('mouse', '1366x768');
    await ensurePlayingNow('1366x768');

    const QUESTION_TEXT = '抽检阈值从3调到4以后，命中率和召回率怎么变化？';

    const openInterjectWith = async (mode, tag, key = 'Enter') => {
      await ensurePlayingNow(tag);
      const btnExpr = `window.__r6.btn('插话', '.lecture-audio-player')`;
      const point = await findTarget(btnExpr, `插话按钮（${tag}）`);
      assertOrProbe(point.hittable && point.inViewport && !point.disabled, `插话按钮不可真实命中（${tag}）`, point);
      if (mode === 'touch') {
        assertOrProbe(point.width >= 44 && point.height >= 44, `触控插话按钮热区不足 44×44（${tag}）`, point);
      }
      const pressAt = Date.now();
      if (mode === 'mouse') {
        await mouseClick(point.x, point.y, 35);
      } else if (mode === 'touch') {
        await touchTap(point.x, point.y, 45);
      } else {
        const focused = await focusExpr(btnExpr);
        assertOrProbe(focused, `键盘无法聚焦插话按钮（${tag}）`);
        await keyboardActivateFocused(key);
      }
      await waitFor(
        `插话支线打开（${tag}）`,
        async () => {
          const st = await auditBranch();
          return st.inDom && st.audioPaused === true ? st : null;
        },
        3000,
        60,
      );
      await sleep(560);
      const st = await auditBranch();
      const saved = await waitSavedBranch(st.id);
      logStep(`插话已锁定（${tag}/${mode}）`, {
        id: st.id,
        wallMs: Date.now() - pressAt,
        status: st.status.slice(0, 70),
        anchor: {
          segmentIndex: saved.anchor.segmentIndex,
          localTimeSec: Number(saved.anchor.localTimeSec.toFixed(3)),
          globalTimeSec: Number(saved.anchor.globalTimeSec.toFixed(3)),
          wasPlaying: saved.anchor.wasPlaying,
          pauseLatencyMs: saved.anchor.pauseLatencyMs,
          withinBudget: saved.anchor.withinBudget,
        },
        checkedDocs: saved.checkedDocs?.map((d) => d.title) ?? null,
        sentence: st.sentence.slice(0, 48),
      });
      assertOrProbe(st.branchCount === 1, `插话支线数量异常（${tag}）`, { branchCount: st.branchCount });
      assertOrProbe(st.audioPaused === true, `插话后正篇未暂停（${tag}）`, st);
      assertOrProbe(saved.anchor.wasPlaying === true, `插话未记录播放中状态（${tag}）`, saved.anchor);
      assertOrProbe(
        saved.anchor.withinBudget === true && Number(saved.anchor.pauseLatencyMs) <= 100,
        `插话暂停预算超限（${tag}）`,
        saved.anchor,
      );
      assertOrProbe(Array.isArray(saved.checkedDocIds) && saved.checkedDocIds.length === 1, `插话勾选快照数量异常（${tag}）`, { checkedDocIds: saved.checkedDocIds });
      assertOrProbe(st.scopeText.includes(tempDoc.title), `插话勾选快照未锁定临时长稿（${tag}）`, { scopeText: st.scopeText });
      const input = await waitInputReady(mode, tag);
      return { st, saved, input, point };
    };

    const typeQuestionAndSubmit = async (mode, tag) => {
      const hadFocus = await evaluate(`document.activeElement === document.querySelector('.lecture-interject-input')`);
      if (!hadFocus) {
        const pt = await findTarget(`document.querySelector('.lecture-interject-input')`, `输入框（${tag}）`);
        if (mode === 'touch') await touchTap(pt.x, pt.y, 40);
        else await mouseClick(pt.x, pt.y, 30);
        await sleep(150);
      }
      const focused = await evaluate(`document.activeElement === document.querySelector('.lecture-interject-input')`);
      assertOrProbe(focused, `输入框未聚焦，无法提问（${tag}）`);
      await pressKey('a', 'KeyA', 65, 2);
      await sleep(30);
      await pressKey('Backspace', 'Backspace', 8);
      await sleep(30);
      await send('Input.insertText', { text: QUESTION_TEXT });
      await sleep(180);
      const val = await evaluate(`document.querySelector('.lecture-interject-input')?.value || ''`);
      assertOrProbe(val === QUESTION_TEXT, `插话输入框真实输入失败（${tag}）`, { val });
      const submitExpr = `window.__r6.btn('短答核源', '.lecture-interject-ask')`;
      if (mode === 'mouse') {
        const pt = await findTarget(submitExpr, `短答核源（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `短答核源不可命中（${tag}）`, pt);
        await mouseClick(pt.x, pt.y, 30);
      } else if (mode === 'touch') {
        const pt = await findTarget(submitExpr, `短答核源（${tag}）`);
        assertOrProbe(pt.hittable && pt.width >= 44 && pt.height >= 44 && !pt.disabled, `触控短答核源热区不足或不可命中（${tag}）`, pt);
        await touchTap(pt.x, pt.y, 45);
      } else {
        let focusedSubmit = false;
        for (let i = 0; i < 6; i += 1) {
          await pressKey('Tab', 'Tab', 9);
          await sleep(100);
          const f = await evaluate(`(() => {
            const a = document.activeElement;
            return {
              isSubmit: a === window.__r6.btn('短答核源', '.lecture-interject-ask'),
              text: (a?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30),
            };
          })()`);
          if (f.isSubmit) {
            focusedSubmit = true;
            break;
          }
        }
        if (!focusedSubmit) {
          const ok = await focusExpr(submitExpr);
          assertOrProbe(ok, `键盘无法聚焦短答核源（${tag}）`);
        }
        logStep(`键盘提交按钮焦点（${tag}）`, { focusedSubmit });
        await keyboardActivateFocused('Enter');
      }
      await waitFor(
        `已核源短答出现（${tag}）`,
        async () => {
          const st = await auditBranch();
          return st.answerText && st.answerText.length > 20 && st.answerStatusTag === '已核源短答' ? st : null;
        },
        5000,
        90,
      );
      const st = await auditBranch();
      logStep(`短答已显示（${tag}）`, {
        statusTag: st.answerStatusTag,
        answer: (st.answerText || '').slice(0, 80),
        citations: st.citations,
        firstCitation: st.firstCitation?.text?.slice(0, 90),
        scope: st.scopeText.slice(0, 70),
        status: st.status.slice(0, 70),
      });
      assertOrProbe(st.answerStatusTag === '已核源短答', `短答未核源（${tag}）`, st);
      assertOrProbe(st.citations >= 1 && st.firstCitation && st.firstCitation.hasButton, `短答缺少可回原句引用（${tag}）`, st);
      assertOrProbe(
        st.answerText.includes('抽检') || st.answerText.includes('命中率') || st.answerText.includes('召回率') || st.answerText.includes('阈值'),
        `短答未围绕问题核源（${tag}）`,
        { answer: st.answerText },
      );
      assertOrProbe(st.scopeText.includes(tempDoc.title), `短答未按暂停时勾选快照核源（${tag}）`, { scopeText: st.scopeText });
      return st;
    };

    const verifySource = async (mode, tag, closeMode) => {
      const citeExpr = `window.__r6.btn('回原句', '.lecture-interject-citations')`;
      if (mode === 'keyboard') {
        let ready = false;
        for (let i = 0; i < 8; i += 1) {
          const isCite = await evaluate(`(() => {
            const a = document.activeElement;
            return Boolean(a && a.closest('.lecture-interject-citations') && (a.textContent || '').includes('回原句'));
          })()`);
          if (isCite) {
            ready = true;
            break;
          }
          await pressKey('Tab', 'Tab', 9);
          await sleep(90);
        }
        if (!ready) {
          const ok = await focusExpr(citeExpr);
          assertOrProbe(ok, `键盘无法聚焦引文回原句（${tag}）`);
        }
        await keyboardActivateFocused('Enter');
      } else {
        const pt = await findTarget(citeExpr, `引文回原句（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `引文回原句不可命中（${tag}）`, pt);
        if (mode === 'touch') {
          assertOrProbe(pt.width >= 44 && pt.height >= 44, `触控引文回原句热区不足（${tag}）`, pt);
          await touchTap(pt.x, pt.y, 45);
        } else {
          await mouseClick(pt.x, pt.y, 30);
        }
      }
      await sleep(220);
      await waitFor(
        `左栏打开原文阅读器（${tag}）`,
        async () =>
          await evaluate(`(() => {
            const t = document.querySelector('.reader-title');
            if (!t) return false;
            const r = t.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (t.textContent || '').includes(${JSON.stringify(tempDoc.title)});
          })()`),
        5000,
        90,
      );
      const opened = await evaluate(`(() => {
        const t = document.querySelector('.reader-title');
        const panel = document.querySelector('.lecture-interject');
        return {
          readerTitle: (t?.textContent || '').trim(),
          panelStill: Boolean(panel),
          drawerOpen: Boolean(document.querySelector('.drawer-left')),
        };
      })()`);
      logStep(`核源回原句（${tag}）`, opened);
      assertOrProbe(opened.panelStill, `核源打开原文后插话支线丢失（${tag}）`, opened);
      if (closeMode === 'escape') {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        });
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        });
        await sleep(300);
      } else {
        const closeExpr = `innerWidth <= 600 ? document.querySelector('.drawer-left .reader-head .btn-ghost') : window.__r6.btn('关闭资料面板', '.drawer-left')`;
        const pt = await findTarget(closeExpr, `关闭资料面板（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `关闭资料面板不可命中（${tag}）`, pt);
        if (mode === 'touch') {
          assertOrProbe(pt.width >= 44 && pt.height >= 44, `触控关闭资料面板热区不足（${tag}）`, pt);
          await touchTap(pt.x, pt.y, 45);
        } else {
          await mouseClick(pt.x, pt.y, 30);
        }
        await sleep(320);
      }
      await waitFor(
        `原文阅读器已收起（${tag}）`,
        async () =>
          await evaluate(`(() => {
            const t = document.querySelector('.reader-title');
            const r = t ? t.getBoundingClientRect() : null;
            const drawer = document.querySelector('.drawer-left');
            if (drawer) return false;
            return !t || !r || r.width === 0 || r.height === 0;
          })()`),
        3000,
        80,
      );
      const closed = await evaluate(`(() => {
        const t = document.querySelector('.reader-title');
        const r = t ? t.getBoundingClientRect() : null;
        return {
          readerGone: !t || r.width === 0 || r.height === 0,
          drawerOpen: Boolean(document.querySelector('.drawer-left')),
          branchCount: document.querySelectorAll('.lecture-interject').length,
        };
      })()`);
      logStep(`核源返回（${tag}）`, closed);
      assertOrProbe(closed.readerGone && !closed.drawerOpen && closed.branchCount === 1, `核源返回后状态异常（${tag}）`, closed);
      return opened;
    };

    const cancelInterject = async (mode, tag) => {
      const before = await auditBranch();
      const cancelExpr = `window.__r6.btn('取消插话', '.lecture-interject-ask')`;
      if (mode === 'keyboard') {
        const ok = await focusExpr(cancelExpr);
        assertOrProbe(ok, `键盘无法聚焦取消插话（${tag}）`);
        await keyboardActivateFocused('Enter');
      } else {
        const pt = await findTarget(cancelExpr, `取消插话（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `取消插话不可命中（${tag}）`, pt);
        if (mode === 'touch') {
          assertOrProbe(pt.width >= 44 && pt.height >= 44, `触控取消插话热区不足（${tag}）`, pt);
          await touchTap(pt.x, pt.y, 45);
        } else {
          await mouseClick(pt.x, pt.y, 30);
        }
      }
      await waitFor(
        `插话已取消（${tag}）`,
        async () => {
          const st = await auditBranch();
          return st.status.includes('插话已取消') ? st : null;
        },
        3000,
        80,
      );
      const after = await auditBranch();
      logStep(`取消插话（${tag}）`, {
        afterStatus: after.status,
        answerPreserved: Boolean(after.answerText),
        citations: after.citations,
      });
      assertOrProbe(after.status.includes('插话已取消'), `取消后状态未更新（${tag}）`, after);
      if (before.answerText) {
        assertOrProbe(after.answerText === before.answerText, `取消后文字短答未保留（${tag}）`, {
          before: before.answerText,
          after: after.answerText,
        });
      }
      return after;
    };

    const returnMainAndVerify = async (mode, tag, anchor) => {
      await prepareRestoreCapture();
      const retExpr = `window.__r6.btn('回正篇', '.lecture-interject-head-actions')`;
      const point = await findTarget(retExpr, `回正篇（${tag}）`);
      assertOrProbe(point.hittable && !point.disabled, `回正篇不可命中（${tag}）`, point);
      if (mode === 'touch') {
        assertOrProbe(point.width >= 44 && point.height >= 44, `触控回正篇热区不足（${tag}）`, point);
        await touchTap(point.x, point.y, 45);
      } else if (mode === 'mouse') {
        await mouseClick(point.x, point.y, 30);
      } else {
        const ok = await focusExpr(retExpr);
        assertOrProbe(ok, `键盘无法聚焦回正篇（${tag}）`);
        await keyboardActivateFocused('Enter');
      }
      return await verifyRestore(tag, anchor, true);
    };

    const quickFlow = async (mode, tag, opts = {}) => {
      const opened = await openInterjectWith(mode, tag);
      await typeQuestionAndSubmit(mode, tag);
      if (opts.source !== false) {
        await verifySource(mode, tag, mode === 'touch' ? 'drawer' : 'escape');
      }
      if (opts.cancel !== false) {
        await cancelInterject(mode, tag);
      }
      return await returnMainAndVerify(mode, tag, opened.saved.anchor);
    };

    const keyboardFullFlow = async (tag) => {
      const opened = await openInterjectWith('keyboard', tag, 'Enter');
      await typeQuestionAndSubmit('keyboard', tag);
      await verifySource('keyboard', tag, 'escape');
      await cancelInterject('keyboard', tag);
      return await returnMainAndVerify('keyboard', tag, opened.saved.anchor);
    };

    const synthFailFlow = async (mode, tag) => {
      const opened = await openInterjectWith(mode, tag);
      await typeQuestionAndSubmit(mode, tag);
      audioMock.mode = 'fail';
      try {
        const synthExpr = `window.__r6.btn('合成短答语音', '.lecture-interject-audio-block')`;
        const pt = await findTarget(synthExpr, `合成短答语音（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `短答合成按钮不可命中（${tag}）`, pt);
        if (mode === 'touch') {
          assertOrProbe(pt.width >= 44 && pt.height >= 44, `触控合成短答语音热区不足（${tag}）`, pt);
          await touchTap(pt.x, pt.y, 45);
        } else {
          await mouseClick(pt.x, pt.y, 30);
        }
        await waitFor(
          `短答合成失败状态（${tag}）`,
          async () => {
            const st = await auditBranch();
            return st.status.includes('合成失败') && Boolean(st.answerText) ? st : null;
          },
          5000,
          90,
        );
        const failed = await auditBranch();
        const audioPresent = await evaluate(`Boolean(document.querySelector('.lecture-interject-audio-element'))`);
        logStep(`短答合成失败保留文字（${tag}）`, {
          status: failed.status.slice(0, 120),
          answerPreserved: Boolean(failed.answerText),
          citations: failed.citations,
          audioPresent,
        });
        assertOrProbe(Boolean(failed.answerText) && failed.citations >= 1, `合成失败后文字短答未保留（${tag}）`, failed);
        assertOrProbe(audioPresent === false, `合成失败后不应出现短答音轨（${tag}）`, { audioPresent });
        audioMock.mode = 'ok';
        return await returnMainAndVerify(mode, tag, opened.saved.anchor);
      } finally {
        audioMock.mode = 'ok';
      }
    };

    const synthPlayEndFlow = async (tag) => {
      const opened = await openInterjectWith('mouse', tag);
      await typeQuestionAndSubmit('mouse', tag);
      audioMock.durationSec = 0.85;
      await prepareRestoreCapture();
      try {
        const synthExpr = `window.__r6.btn('合成短答语音', '.lecture-interject-audio-block')`;
        const pt = await findTarget(synthExpr, `合成短答语音（${tag}）`);
        assertOrProbe(pt.hittable && !pt.disabled, `短答合成按钮不可命中（${tag}）`, pt);
        await mouseClick(pt.x, pt.y, 30);
        const audioReady = await waitFor(
          '短答合成语音加载',
          async () =>
            await evaluate(`(() => {
              const a = document.querySelector('.lecture-interject-audio-element');
              if (!a || !a.src) return null;
              return { paused: a.paused, ended: a.ended, time: Number(a.currentTime.toFixed(3)), readyState: a.readyState };
            })()`),
          5000,
          80,
        );
        logStep(`短答合成语音已就绪（${tag}）`, audioReady);
        await sleep(260);
        const stateNow = await evaluate(`(() => {
          const a = document.querySelector('.lecture-interject-audio-element');
          return a ? { paused: a.paused, ended: a.ended } : null;
        })()`);
        if (stateNow && stateNow.paused && !stateNow.ended) {
          const playExpr = `window.__r6.btn('播放短答语音', '.lecture-interject-audio-block')`;
          const pb = await findTarget(playExpr, `播放短答语音（${tag}）`);
          assertOrProbe(pb.hittable && !pb.disabled, `播放短答语音不可命中（${tag}）`, pb);
          await mouseClick(pb.x, pb.y, 30);
        }
        const restored = await verifyRestore(tag, opened.saved.anchor, true);
        const branchAfter = await auditBranch();
        const audioLeft = await evaluate(`Boolean(document.querySelector('.lecture-interject-audio-element'))`);
        logStep(`短答播放完自动回正篇（${tag}）`, {
          phase: branchAfter.snapshot?.phase,
          synth: branchAfter.snapshot?.synth?.status,
          restore: branchAfter.snapshot?.restore,
          audioElementLeft: audioLeft,
        });
        assertOrProbe(branchAfter.snapshot?.phase === 'restored', `短答播完未自动回正篇（${tag}）`, branchAfter.snapshot);
        assertOrProbe(branchAfter.snapshot?.synth?.status === 'ended', `短答合成语音未播放完成（${tag}）`, branchAfter.snapshot?.synth);
        assertOrProbe(audioLeft === false, `短答播完后音频元素未清理（${tag}）`, { audioLeft });
        return restored;
      } finally {
        audioMock.durationSec = LECTURE_TONE_SEC;
      }
    };

    const wheelFollowCheck = async (tag) => {
      await waitFor(
        '逐句跟随高亮出现',
        async () => await evaluate(`document.querySelectorAll('.lecture-line.is-following').length >= 1`),
        2500,
        80,
      );
      const before = await evaluate(`(() => {
        const lines = Array.from(document.querySelectorAll('.lecture-line'));
        const idx = lines.findIndex((l) => l.classList.contains('is-following'));
        const sc = document.querySelector('.center-panel .tab-scroll');
        return {
          followingIndex: idx,
          lineText: idx >= 0 ? (lines[idx].textContent || '').slice(0, 40) : null,
          scrollTop: sc?.scrollTop ?? null,
          followStatus: (document.querySelector('.lecture-follow-status')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        };
      })()`);
      const point = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll');
        if (!sc) return null;
        const sr = sc.getBoundingClientRect();
        const bar = document.querySelector('.lecture-audio-player').getBoundingClientRect();
        const controls = document.querySelector('.lecture-controls').getBoundingClientRect();
        const lines = Array.from(document.querySelectorAll('.lecture-line'));
        for (const line of lines) {
          const r = line.getBoundingClientRect();
          const cy = r.top + r.height / 2;
          if (r.height > 0 && cy > bar.bottom + 12 && cy < controls.top - 12) {
            const hit = document.elementFromPoint(sr.left + sr.width / 2, cy);
            if (hit && (hit === line || line.contains(hit))) {
              return { x: sr.left + sr.width / 2, y: cy, lineText: (line.textContent || '').slice(0, 30) };
            }
          }
        }
        return null;
      })()`);
      assertOrProbe(Boolean(point), `未找到可翻稿的可见逐句稿行（${tag}）`, { before });
      await send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: point.x,
        y: point.y,
        deltaX: 0,
        deltaY: 280,
      });
      await sleep(340);
      const pausedInfo = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll');
        const btn = window.__r6.btn('回当前句', '.lecture-audio-player');
        const status = document.querySelector('.lecture-follow-status')?.textContent || '';
        return {
          hasReturnBtn: Boolean(btn),
          followText: status.replace(/\\s+/g, ' ').trim(),
          scrollTop: sc?.scrollTop ?? null,
        };
      })()`);
      logStep(`翻稿暂停跟随（${tag}）`, { before, point, pausedInfo });
      assertOrProbe(
        pausedInfo.hasReturnBtn && pausedInfo.followText.includes('自动跟随已暂停'),
        `翻稿未暂停自动跟随或缺少回当前句（${tag}）`,
        pausedInfo,
      );
      const pt = await findTarget(`window.__r6.btn('回当前句', '.lecture-audio-player')`, `回当前句（${tag}）`);
      assertOrProbe(pt.hittable && pt.inViewport && !pt.disabled, `回当前句不可命中（${tag}）`, pt);
      await mouseClick(pt.x, pt.y, 30);
      await sleep(450);
      const resumed = await evaluate(`(() => {
        const sc = document.querySelector('.center-panel .tab-scroll');
        const btn = window.__r6.btn('回当前句', '.lecture-audio-player');
        const lines = Array.from(document.querySelectorAll('.lecture-line'));
        return {
          hasReturnBtn: Boolean(btn),
          scrollTop: sc?.scrollTop ?? null,
          followingIndex: lines.findIndex((l) => l.classList.contains('is-following')),
          followText: (document.querySelector('.lecture-audio-status-row .lecture-follow-status')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        };
      })()`);
      logStep(`回当前句恢复跟随（${tag}）`, resumed);
      assertOrProbe(!resumed.hasReturnBtn && resumed.followingIndex >= 0, `回当前句未恢复自动跟随（${tag}）`, resumed);
    };

    const touchHoldFlow = async (tag) => {
      await ensurePlayingNow(tag);
      const btnExpr = `window.__r6.btn('插话', '.lecture-audio-player')`;
      const point = await findTarget(btnExpr, `触控插话按钮（${tag}）`);
      assertOrProbe(point.hittable && point.width >= 44 && point.height >= 44 && !point.disabled, `触控插话按钮热区不足或不可命中（${tag}）`, point);
      const pressAt = Date.now();
      await send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: point.x, y: point.y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
      });
      await sleep(45);
      const early = await auditBranch();
      await sleep(150);
      const held = await auditBranch();
      logStep(`触控按住约 200ms（${tag}）`, {
        wallMs: Date.now() - pressAt,
        earlyPaused: early.audioPaused,
        earlyBranches: early.branchCount,
        heldPaused: held.audioPaused,
        heldBranches: held.branchCount,
        heldAnchor: held.snapshot?.anchor
          ? { pauseLatencyMs: held.snapshot.anchor.pauseLatencyMs, withinBudget: held.snapshot.anchor.withinBudget }
          : null,
      });
      assertOrProbe(early.audioPaused === true && early.branchCount === 1, `触控按下后 100ms 内未暂停并锁定（${tag}）`, early);
      assertOrProbe(held.audioPaused === true && held.branchCount === 1, `触控按住 200ms 时未保持锁定（${tag}）`, held);
      const idAtPress = held.id;
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(420);
      const after = await auditBranch();
      logStep(`触控按住松开后（${tag}）`, { id: after.id, branches: after.branchCount, sameBranch: after.id === idAtPress });
      assertOrProbe(after.branchCount === 1 && after.id === idAtPress, `触控松开后重复或替换支线（${tag}）`, after);
      const saved = await waitSavedBranch(idAtPress);
      return await returnMainAndVerify('touch', tag, saved.anchor);
    };

    const touchCancelFlow = async (tag) => {
      await ensurePlayingNow(tag);
      const btnExpr = `window.__r6.btn('插话', '.lecture-audio-player')`;
      const point = await findTarget(btnExpr, `触控插话按钮（${tag}）`);
      assertOrProbe(point.hittable && !point.disabled, `触控插话按钮不可命中（${tag}）`, point);
      await send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: point.x, y: point.y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
      });
      await sleep(140);
      const pressed = await auditBranch();
      const idAtPress = pressed.id;
      await send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await sleep(380);
      const after = await auditBranch();
      await sleep(280);
      const later = await auditBranch();
      logStep(`触控取消（${tag}）`, {
        pressedPaused: pressed.audioPaused,
        pressedBranches: pressed.branchCount,
        afterId: after.id,
        afterBranches: after.branchCount,
        afterPaused: after.audioPaused,
        laterBranches: later.branchCount,
      });
      assertOrProbe(pressed.audioPaused === true && pressed.branchCount === 1, `触控取消前未完成按下锁定（${tag}）`, pressed);
      assertOrProbe(after.branchCount === 1 && after.id === idAtPress && later.branchCount === 1, `触控取消后出现重复支线（${tag}）`, { after, later });
      assertOrProbe(after.audioPaused === true && later.audioPaused === true, `触控取消后正篇状态异常（${tag}）`, { after, later });
      const saved = await waitSavedBranch(idAtPress);
      return await returnMainAndVerify('touch', tag, saved.anchor);
    };

    // ============ 阶段 C：实时按住「插话」200ms 复现 ============
    const beforePress = await evaluate(`(() => {
      const a = document.querySelector('.lecture-audio-element');
      const rects = Array.from(document.querySelectorAll('.lecture-interject')).map((el) => el.getAttribute('data-interject-id'));
      return { paused: a?.paused ?? null, time: a ? Number(a.currentTime.toFixed(3)) : null, branches: rects, activeEl: document.activeElement?.tagName || '' };
    })()`);
    const interjectBtnExpr = `window.__r6.btn('插话', '.lecture-audio-player')`;
    const interjectPoint = await evaluate(`(() => {
      const el = ${interjectBtnExpr};
      if (!el) return null;
      const info = window.__r6.hitInfo(el);
      return info;
    })()`);
    logStep('插话按钮命中信息', interjectPoint);
    assertOrProbe(interjectPoint && interjectPoint.hittable && !interjectPoint.disabled, '插话按钮不可真实命中', interjectPoint);
    await ensurePlaying();

    const pressAt = Date.now();
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: interjectPoint.x, y: interjectPoint.y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: interjectPoint.x,
      y: interjectPoint.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleep(40);
    const stateEarly = await evaluate(`(() => {
      const a = document.querySelector('.lecture-audio-element');
      const branches = Array.from(document.querySelectorAll('.lecture-interject')).map((el) => el.getAttribute('data-interject-id'));
      return { paused: a?.paused ?? null, time: a ? Number(a.currentTime.toFixed(3)) : null, branches, observedAtMs: ${Date.now()} - ${pressAt} };
    })()`);
    await sleep(140);
    const state200 = await evaluate(`(() => {
      const a = document.querySelector('.lecture-audio-element');
      const branches = Array.from(document.querySelectorAll('.lecture-interject')).map((el) => el.getAttribute('data-interject-id'));
      const panel = document.querySelector('.lecture-interject');
      const snapshot = (() => {
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (key && key.startsWith('xunye:lecture-interject:')) {
            try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
          }
        }
        return null;
      })();
      return {
        paused: a?.paused ?? null,
        time: a ? Number(a.currentTime.toFixed(3)) : null,
        branches,
        heldMs: ${Date.now()} - ${pressAt},
        panelText: panel ? (panel.querySelector('.lecture-interject-head')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 220) : null,
        snapshot: snapshot ? {
          id: snapshot.id,
          anchor: snapshot.anchor,
          checkedDocIds: snapshot.checkedDocIds,
          checkedDocs: snapshot.checkedDocs,
          currentLine: snapshot.currentLine,
        } : null,
      };
    })()`);
    logStep('按下早期状态（仍按住）', stateEarly);
    logStep('按下 200ms 状态（松开前）', state200);
    const pressedPaused = state200.paused === true && state200.branches.length >= 1;
    const pressedWithin100 =
      stateEarly.paused === true &&
      stateEarly.branches.length === 1 &&
      Boolean(state200.snapshot?.anchor?.withinBudget) &&
      Number(state200.snapshot?.anchor?.pauseLatencyMs) <= 100;
    assertOrProbe(pressedPaused, '按住 200ms 松开前正篇未暂停并锁定插话支线', state200);
    assertOrProbe(pressedWithin100, '按下后 100ms 内未暂停并锁定', {
      stateEarly,
      anchor: state200.snapshot?.anchor,
    });
    const branchIdAtPress = state200.branches[0] || null;
    const pressSnapshot = state200.snapshot;

    // 松开：不得重复建支线
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: interjectPoint.x,
      y: interjectPoint.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(360);
    const afterRelease = await evaluate(`(() => {
      const a = document.querySelector('.lecture-audio-element');
      const branches = Array.from(document.querySelectorAll('.lecture-interject')).map((el) => el.getAttribute('data-interject-id'));
      const head = document.querySelector('.lecture-interject-head');
      const sentence = (document.querySelector('.lecture-interject-sentence')?.textContent || '').trim();
      const scope = (document.querySelector('.lecture-interject-scope')?.textContent || '').replace(/\\s+/g, ' ').trim();
      return {
        paused: a?.paused ?? null,
        branches,
        head: head ? head.textContent.replace(/\\s+/g, ' ').trim().slice(0, 260) : null,
        sentence: sentence.slice(0, 80),
        scope,
      };
    })()`);
    logStep('松开 360ms 后状态', afterRelease);
    assertOrProbe(afterRelease.branches.length === 1, '松开后出现重复插话支线', afterRelease);
    if (branchIdAtPress) {
      assertOrProbe(afterRelease.branches[0] === branchIdAtPress, '松开后支线被替换或重复创建', afterRelease);
    }
    if (pressSnapshot) {
      assertOrProbe(
        pressSnapshot.anchor.withinBudget === true && pressSnapshot.anchor.pauseLatencyMs <= 100,
        '页面记录的暂停响应超出 100ms 预算',
        pressSnapshot.anchor,
      );
      const holdCheckedTitles = (pressSnapshot.checkedDocs ?? []).map((d) => d.title);
      const holdCurrentLineText = pressSnapshot.currentLine?.text ?? '';
      assertOrProbe(
        pressSnapshot.checkedDocIds.length === 1 && holdCheckedTitles.includes(tempDoc.title),
        '插话快照未锁定勾选资料',
        { checkedDocIds: pressSnapshot.checkedDocIds, checkedDocs: pressSnapshot.checkedDocs },
      );
      assertOrProbe(Boolean(holdCurrentLineText) && afterRelease.sentence.startsWith(holdCurrentLineText.slice(0, 16)), '插话未锁定当前句', {
        currentLine: pressSnapshot.currentLine,
        sentence: afterRelease.sentence,
      });
    }

    // 输入框滚到中间后，真实命中应落在输入框；改前预期被波形遮挡
    const inputExpr = `document.querySelector('.lecture-interject-input')`;
    await evaluate(`(() => { const el = ${inputExpr}; if (el) el.scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`);
    await sleep(360);
    const inputCenter = await evaluate(`(() => {
      const el = ${inputExpr};
      const panel = document.querySelector('.lecture-interject');
      if (!el) return null;
      const info = window.__r6.hitInfo(el);
      const pr = panel?.getBoundingClientRect();
      return {
        ...info,
        scrollerScrollTop: document.querySelector('.center-panel .tab-scroll')?.scrollTop ?? null,
        panelTop: pr ? Math.round(pr.top) : null,
        panelBottom: pr ? Math.round(pr.bottom) : null,
      };
    })()`);
    logStep('输入框滚到中间后的命中（改前复现）', {
      x: Math.round(inputCenter?.x ?? 0),
      y: Math.round(inputCenter?.y ?? 0),
      hittable: inputCenter?.hittable,
      hitTag: inputCenter?.hitTag,
      hitClass: inputCenter?.hitClass,
      rect: inputCenter ? { top: inputCenter.top, bottom: inputCenter.bottom, height: inputCenter.height } : null,
    });
    if (inputCenter) {
      await mouseClick(inputCenter.x, inputCenter.y, 40);
      await sleep(160);
      const clickResult = await evaluate(`(() => {
        const el = ${inputExpr};
        const active = document.activeElement;
        const waveform = document.querySelector('.audio-waveform-canvas');
        return {
          textareaFocused: active === el,
          activeTag: active?.tagName || '',
          activeClass: typeof active?.className === 'string' ? active.className.slice(0, 80) : '',
          hitAfter: (() => { const hit = document.elementFromPoint(${inputCenter.x}, ${inputCenter.y}); return hit ? hit.tagName + '.' + (typeof hit.className === 'string' ? hit.className.slice(0, 80) : '') : null; })(),
          waveformExists: Boolean(waveform),
        };
      })()`);
      logStep('点击输入框中心后的焦点与命中', clickResult);
      assertOrProbe(
        inputCenter.hittable && clickResult.textareaFocused,
        '插话输入框滚到中间后不可命中/不可聚焦',
        { inputCenter, clickResult },
      );
    }
    assertOrProbe(Boolean(hadDetailsToggle), '播放器缺少可折叠详情入口', { hadDetailsToggle });

    // 1366×768 按住支线：真实输入、短答核源、核源回原句、取消、回正篇
    await typeQuestionAndSubmit('mouse', '1366x768-按住');
    await verifySource('mouse', '1366x768-按住', 'escape');
    await cancelInterject('mouse', '1366x768-按住');
    const holdAnchor = pressSnapshot?.anchor ?? (await waitSavedBranch(branchIdAtPress)).anchor;
    await returnMainAndVerify('mouse', '1366x768-按住', holdAnchor);

    // 1280×720：布局 + 鼠标快点完整链 + 短答合成失败回原处
    await setViewport(1280, 720);
    await viewportAudit('1280x720');
    await restartFromLineZero('mouse', '1280x720');
    await quickFlow('mouse', '1280x720-快点', { source: true, cancel: true });
    await synthFailFlow('mouse', '1280x720-合成失败');

    // 1440×620：短屏布局 + 鼠标完整链
    await setViewport(1440, 620);
    await viewportAudit('1440x620');
    await restartFromLineZero('mouse', '1440x620');
    await quickFlow('mouse', '1440x620-快点', { source: true, cancel: true });

    // 1440×900：当前句跟随 + 键盘全链 + 支线短答播完自动回正篇
    await setViewport(1440, 900);
    await viewportAudit('1440x900');
    await restartFromLineZero('mouse', '1440x900');
    await wheelFollowCheck('1440x900');
    await keyboardFullFlow('1440x900-键盘');
    await synthPlayEndFlow('1440x900-支线播完');

    // 390×844：触控布局 + 触控完整链 + 触控按住 200ms + 触控取消
    await setViewport(390, 844, { mobile: true, touch: true });
    await viewportAudit('390x844');
    await restartFromLineZero('touch', '390x844');
    await quickFlow('touch', '390x844-触控', { source: true, cancel: true });
    await touchHoldFlow('390x844-触控按住');
    await touchCancelFlow('390x844-触控取消');

    // 320×640：最小屏触控布局 + 触控完整链
    await setViewport(320, 640, { mobile: true, touch: true });
    await viewportAudit('320x640');
    await restartFromLineZero('touch', '320x640');
    await quickFlow('touch', '320x640-触控', { source: true, cancel: true });

    // 输出所有阶段测量总览
    logStep('汇总(R6 局部修复复测)', {
      home1440x620ScrollHeight: homeMeas['1440x620'].rootScrollHeight,
      home1440x620OverflowY: homeMeas['1440x620'].overflowY,
      longQa1440x620OverflowY: homeMeas['longQa1440x620'].overflowY,
      player1366Height: player1366.playerHeight,
      player1366Overlap: player1366.overlapWithControls,
      pressedPausedBeforeRelease: state200.paused,
      pressedBranchBeforeRelease: state200.branches.length,
      pressedHoldMs: state200.heldMs,
      inputCenterHittable: inputCenter?.hittable,
      branchCountAfterRelease: afterRelease.branches.length,
      audioMockSynthRequests: audioMock.requests.length,
      guardViolations: guard.violations.length,
      pageErrors: pageErrors.length,
    });

    assertOrProbe(guard.violations.length === 0, '检测到非本机请求或无效地址', guard.violations);
    assertOrProbe(pageErrors.length === 0, '页面出现未捕获异常', pageErrors);
    console.log('R6 局部修复探针完成（仅本机回环、本地隔离测试音）');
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

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() ===
    import.meta.url.toLowerCase();

if (isMain) {
  run()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error(`R6 局部修复检查失败：${err?.stack || err}`);
      process.exitCode = 1;
    });
}
