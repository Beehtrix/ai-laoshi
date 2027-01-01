#!/usr/bin/env node
// 循页 R0-1 本地回环冒烟：仅访问 127.0.0.1，不连接上游，不访问外网。
// 通过本机 Chrome 无头浏览器验证：手写笔记 → 连续摘录不同文本置顶 → 刷新回读。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseCardsCsv } from '../src/lib/cardReview.ts';
import { installLegacyProfile } from './legacy-profile.mjs';
installLegacyProfile();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 纯字符串判定请求地址：只允许本机回环；非本机与无效输入都明确记为违规。
// 注意：这里以及全脚本都不得声明名为 URL 的常量，避免遮蔽全局 URL 构造器。
export function classifyRequestUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { allowed: false, reason: 'invalid' };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    // 解析失败不能静默放行，必须归为违规以便记入 violations
    return { allowed: false, reason: 'invalid' };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'about:' || protocol === 'data:' || protocol === 'blob:') {
    return { allowed: true, reason: 'internal' };
  }
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') {
    return { allowed: false, reason: 'invalid' };
  }
  const host = parsed.hostname.toLowerCase();
  const octets = host.split('.').map((part) => Number(part));
  const isLoopbackIpv4 =
    octets.length === 4 &&
    octets[0] === 127 &&
    octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    host.split('.').every((part) => /^\d{1,3}$/.test(part));
  const isLoopback =
    host === 'localhost' || host === '::1' || host === '[::1]' || isLoopbackIpv4;
  if (!isLoopback) return { allowed: false, reason: 'non_local' };
  return { allowed: true, reason: 'local' };
}

export function createRequestGuard() {
  const violations = [];
  const allowed = [];
  return {
    violations,
    allowed,
    check(raw) {
      const verdict = classifyRequestUrl(raw);
      const entry = { url: typeof raw === 'string' ? raw : String(raw), reason: verdict.reason };
      if (verdict.allowed) allowed.push(entry);
      else violations.push(entry);
      return verdict;
    },
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// 生成临时合成 PDF（仅含 ASCII 正文，供真实导入与阅读器验证）
export function buildSyntheticPdf(lines) {
  const escapePdfText = (s) =>
    String(s)
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  const contentLines = ['BT', '/F1 14 Tf', '72 720 Td'];
  lines.forEach((line, i) => {
    if (i > 0) contentLines.push('0 -24 Td');
    contentLines.push(`(${escapePdfText(line)}) Tj`);
  });
  contentLines.push('ET');
  const stream = contentLines.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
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
        if (status.connected !== false) {
          throw new Error('上游生成服务未被禁用，拒绝继续冒烟');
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

// 旧冒烟有多套 CDP 客户端。刷新命令的回执可能早于导航提交，等文档换代再检查回读。
export function withReloadWait(request) {
  return async (method, params = {}) => {
    if (method !== 'Page.reload') return request(method, params);
    const loader = async () => (await request('Page.getFrameTree', {})).frameTree.frame.loaderId;
    const prior = await loader();
    const result = await request(method, params);
    await waitFor('刷新后进入新文档', async () => {
      const current = await loader();
      return Boolean(current && current !== prior);
    }, 12000, 50);
    return result;
  };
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
    ws.addEventListener('close', () => {
      for (const call of connection.pending.values()) call.reject(new Error(call.method + ' 浏览器连接断开'));
      connection.pending.clear();
    });
    ws.addEventListener('message', (event) => {
      const text =
        typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
      connection.handleMessage(JSON.parse(text));
    });
    return connection;
  }

  send(method, params = {}, sessionId) {
    if (method !== 'Page.reload') return this.request(method, params, sessionId);
    return withReloadWait((name, args) => this.request(name, args, sessionId))(method, params);
  }

  request(method, params, sessionId) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + ' 浏览器命令超时'));
      }, 30000);
      this.pending.set(id, {
        method,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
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

async function waitFor(description, check, timeout = 15000, interval = 100) {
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
  throw new Error(
    `等待超时：${description}${lastError ? `（${lastError.message || lastError}）` : ''}`,
  );
}

async function runSmoke() {
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error('缺少 dist/index.html，请先执行 npm run build');
  }
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge，无法执行界面冒烟');

  const server = await startLocalServer();
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-smoke-'));
  let chromeProc = null;
  let cdp = null;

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
        '--window-size=1440,1000',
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
    const send = (method, params) => cdp.send(method, params, sessionId);

    await send('Page.enable');
    await send('DOM.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const pageErrors = [];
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

    // 所有请求先过纯字符串守卫：允许本机回环继续，其余记录违规并直接阻断。
    const guard = createRequestGuard();
    // R3-3 本地回环桩：仅用于验证外发前确认与取消零请求，全部由 CDP 本地应答，不接触真实上游。
    const r33Mock = {
      statusConnected: false,
      model: 'local-mock-model',
      chatResponse: null,
      chatRequests: [],
      legacyChatRequests: [],
      statusFulfilled: 0,
    };
    cdp.on('Fetch.requestPaused', async (params, sid) => {
      if (sid !== sessionId) return;
      const requestUrl = params.request?.url ?? '';
      let verdict;
      try {
        verdict = guard.check(requestUrl);
      } catch (err) {
        // 守卫本身异常也不能吞掉外联记录
        guard.violations.push({
          url: requestUrl,
          reason: `guard_error:${err?.message || err}`,
        });
        verdict = { allowed: false };
      }
      if (verdict.allowed) {
        let pathname = '';
        try {
          pathname = new URL(requestUrl).pathname;
        } catch {
          pathname = '';
        }
        if (
          r33Mock.statusConnected &&
          pathname === '/api/status' &&
          (params.request.method || 'GET') === 'GET'
        ) {
          r33Mock.statusFulfilled += 1;
          const body = Buffer.from(
            JSON.stringify({
              connected: true,
              model: r33Mock.model,
              text: { available: true, model: r33Mock.model },
              audio: { available: false },
            }),
            'utf8',
          ).toString('base64');
          try {
            await send('Fetch.fulfillRequest', {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
              body,
            });
          } catch {
            // 本地测试桩应答失败不记为外联违规
          }
          return;
        }
        if (pathname === '/api/chat' && r33Mock.chatResponse) {
          // 旧一次性接口不应再被前端主链调用；若出现则记录并在本机拒绝
          r33Mock.legacyChatRequests.push({
            method: params.request.method,
            postData: params.request.postData ?? '',
            url: requestUrl,
          });
          const body = Buffer.from(
            JSON.stringify({ error: 'legacy_chat_disabled_for_main_chain' }),
            'utf8',
          ).toString('base64');
          try {
            await send('Fetch.fulfillRequest', {
              requestId: params.requestId,
              responseCode: 410,
              responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
              body,
            });
          } catch {
            // 本地测试桩应答失败不记为外联违规
          }
          return;
        }
        if (pathname === '/api/chat/stream' && r33Mock.chatResponse) {
          r33Mock.chatRequests.push({
            method: params.request.method,
            postData: params.request.postData ?? '',
            url: requestUrl,
            headers: params.request.headers ?? {},
          });
          const mockReply = r33Mock.chatResponse;
          if (mockReply.httpStatus && mockReply.httpStatus !== 200) {
            const body = Buffer.from(
              JSON.stringify(mockReply.errorBody ?? { error: 'mock_error' }),
              'utf8',
            ).toString('base64');
            try {
              await send('Fetch.fulfillRequest', {
                requestId: params.requestId,
                responseCode: mockReply.httpStatus,
                responseHeaders: [
                  { name: 'content-type', value: 'application/json; charset=utf-8' },
                ],
                body,
              });
            } catch {
              // 本地测试桩应答失败不记为外联违规
            }
            return;
          }
          const streamEvents = Array.isArray(mockReply.events)
            ? mockReply.events
            : [
                { type: 'delta', seq: 1, text: mockReply.text ?? '' },
                { type: 'done', seq: 2, model: mockReply.model ?? r33Mock.model },
              ];
          const hasDone = streamEvents.some((event) => event.type === 'done');
          const sseText =
            streamEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') +
            (hasDone ? 'data: [DONE]\n\n' : '');
          const body = Buffer.from(sseText, 'utf8').toString('base64');
          try {
            await send('Fetch.fulfillRequest', {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [
                { name: 'content-type', value: 'text/event-stream; charset=utf-8' },
                { name: 'cache-control', value: 'no-store' },
              ],
              body,
            });
          } catch {
            // 本地测试桩应答失败不记为外联违规
          }
          return;
        }
        try {
          await send('Fetch.continueRequest', { requestId: params.requestId });
        } catch {
          // 仅内部资源放行失败，不影响对非本机请求的记录
        }
      } else {
        try {
          await send('Fetch.failRequest', {
            requestId: params.requestId,
            errorReason: 'BlockedByClient',
          });
        } catch {
          // 违规已在 guard.violations 中记录
        }
      }
    });
    cdp.on('Network.webSocketCreated', (params, sid) => {
      if (sid === sessionId && params.url) guard.check(params.url);
    });
    await send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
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
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          '未知页面异常';
        throw new Error(`页面求值失败：${description}`);
      }
      return res.result?.value;
    };

    const nonce = Date.now().toString(36);
    const noteTitle = `手写标题-${nonce}`;
    const noteBody = `手写正文-${nonce}-这一行必须保留`;

    const readExcerptRows = async () =>
      await evaluate(`(() => Array.from(document.querySelectorAll('.excerpt-row')).map((row) => ({
        text: (row.querySelector('.excerpt-text')?.textContent ?? '').trim(),
        meta: (row.querySelector('.excerpt-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      })))()`);

    const readIdbWorkspace = async () =>
      await evaluate(`new Promise((resolve, reject) => {
        const req = indexedDB.open('xunye-db');
        req.onerror = () => reject(new Error('无法打开 IndexedDB'));
        req.onsuccess = () => {
          const db = req.result;
          try {
            if (!db.objectStoreNames.contains('nb_workspaces')) {
              resolve(null);
              return;
            }
            const tx = db.transaction(['kv', 'notebooks', 'nb_workspaces'], 'readonly');
            const activeReq = tx.objectStore('kv').get('xunye.meta.activeNotebook');
            const notebooksReq = tx.objectStore('notebooks').getAll();
            const wsAllReq = tx.objectStore('nb_workspaces').getAll();
            tx.onerror = () => reject(new Error('读取学习本工作区失败'));
            tx.oncomplete = () => {
              const activeId = activeReq.result && activeReq.result.value;
              const notebooks = notebooksReq.result || [];
              const notebook =
                notebooks.find((item) => item.id === activeId) ||
                notebooks.find((item) => item.isDefault) ||
                notebooks[0];
              const records = wsAllReq.result || [];
              const rec = records.find((item) => item.notebookId === (notebook && notebook.id));
              const ws = rec && rec.workspace;
              resolve(ws ? {
                notebookId: rec.notebookId,
                notes: ws.notes,
                excerpts: ws.excerpts,
                activeTabId: ws.activeTabId,
              } : null);
            };
          } catch (err) {
            reject(err);
          }
        };
      })`);

    const openDoc = async (title) => {
      const readerTitle = await evaluate(
        `document.querySelector('.reader-title')?.textContent.trim() ?? ''`,
      );
      if (readerTitle) {
        await evaluate(`(() => {
          const back = document.querySelector('.reader-head .btn-ghost');
          if (back) back.click();
          return Boolean(back);
        })()`);
        await waitFor('返回资料列表', async () =>
          await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        );
      }
      const clicked = await evaluate(`(() => {
        const target = ${JSON.stringify(title)};
        const btn = Array.from(document.querySelectorAll('.doc-title')).find(
          (el) => el.textContent.trim() === target,
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `未找到资料《${title}》`);
      await waitFor(`打开阅读器《${title}》`, async () =>
        await evaluate(
          `document.querySelector('.reader-title')?.textContent.trim() === ${JSON.stringify(title)}`,
        ),
      );
    };

    // S8 先走真实三键并撤销。旧摘录入口取消，以下只在测试库装入 bf59340 样本，
    // 按本轮动态资料、修订和精确字符区间重新绑定。保留原右栏/存笔记/制卡/刷新检查。
    const legacySelections = JSON.parse(fs.readFileSync(path.join(ROOT,'tests/fixtures/v221-excerpts.json'),'utf8'));
    const saveAndRestoreLegacy = async expected => {
      await waitFor('划词三键',()=>evaluate("document.querySelectorAll('.selection-bar button').length===3"));
      assert(await evaluate(`Array.from(document.querySelectorAll('.selection-bar button')).map(b=>b.textContent).join('/')==='展开讲讲/加入对话/记进笔记'`),'划词按钮顺序');
      const title = await evaluate("document.querySelector('.reader-title').textContent.trim()");
      const before=await readIdbWorkspace();
      const body=await evaluate("document.querySelector('.note-body')?.value");
      await evaluate("document.querySelector('.selection-bar [data-save-picked]').click()");
      let entry;
      await waitFor('真实笔记条目原样追加',async()=>{
        const current=await readIdbWorkspace();
        const note=current?.notes.find(n=>n.entries?.at(-1)?.text===expected);
        entry=note?.entries.at(-1);
        return entry?.kind==='citation' && note.body.includes(expected) && (!body||note.body.startsWith(body));
      });
      const ref=entry.sourceRefs[0], a=ref.anchor;
      assert(a&&a.quote===expected&&a.end-a.start===expected.length&&a.notebookId===before.notebookId&&a.revisionId===ref.revisionId,'追加原文区间或修订错误');
      await evaluate("document.querySelector('[data-undo-entry]').click()");
      await waitFor('撤销本次追加',async()=>{
        const saved=await readIdbWorkspace();
        return saved?.notes.every(n=>!n.entries?.some(e=>e.id===entry.id)) && saved.excerpts.length===before.excerpts.length;
      });
      const slot=before.excerpts.length;
      const sample=legacySelections[(slot+1)%2];
      const row={...sample,id:'legacy-'+entry.id,createdAt:entry.createdAt,seq:1+Math.max(0,...before.excerpts.map(e=>e.seq||0)),
        docId:a.sourceId,docTitle:ref.docTitle,chunkId:ref.chunkId??null,paragraphNo:ref.paragraphNo,text:expected,
        anchor:a,notebookId:a.notebookId,revisionId:a.revisionId,revisionNo:ref.revisionNo,revisionTitle:ref.docTitle,sourceRef:ref};
      assert(await evaluate(`new Promise((ok,no)=>{
        const req=indexedDB.open('xunye-db');
        req.onerror=()=>no(req.error);
        req.onsuccess=()=>{
          const db=req.result, tx=db.transaction(['nb_workspaces','nb_docs'],'readwrite');
          const row=${JSON.stringify(row)}, ws=tx.objectStore('nb_workspaces'), all=ws.getAll(), docs=tx.objectStore('nb_docs').getAll();
          docs.onsuccess=()=>{
            const rec=all.result.find(r=>r.notebookId===row.notebookId);
            const source=docs.result.find(d=>d.id===row.docId&&d.notebookId===row.notebookId);
            if(!source||source.readerText.slice(row.anchor.start,row.anchor.end)!==row.text){tx.abort();return}
            rec.workspace.excerpts.unshift(row);ws.put(rec);
          };
          tx.oncomplete=()=>{db.close();ok(true)};
          tx.onabort=()=>{db.close();ok(false)};
        };
      })`),'新旧回读所用锚点必须与 IndexedDB 原文逐字一致');
      await send('Page.reload',{ignoreCache:true});
      await waitFor('兼容样本回读',()=>evaluate(`Array.from(document.querySelectorAll('.excerpt-text')).some(el=>el.textContent.trim()===${JSON.stringify(expected)})`));
    };
    const takeExcerpt = async (paragraphIndex, charCount) => {
      const info = await evaluate(`(() => {
        const p = document.querySelectorAll('.reader-p')[${paragraphIndex}];
        if (!p) return { error: '缺少阅读段落' };
        const full = p.textContent || '';
        if (full.length < 4) return { error: '段落过短' };
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        const nodes = [];
        let node;
        while ((node = walker.nextNode())) {
          if (node.nodeValue && node.nodeValue.length) nodes.push(node);
        }
        if (nodes.length === 0) return { error: '段落无文本节点' };
        const start = 0;
        const end = Math.min(full.length, ${charCount});
        const range = document.createRange();
        let pos = 0;
        let started = false;
        for (const textNode of nodes) {
          const len = textNode.nodeValue.length;
          if (!started && start >= pos && start < pos + len) {
            range.setStart(textNode, start - pos);
            started = true;
          }
          if (started && end <= pos + len) {
            range.setEnd(textNode, Math.max(0, end - pos));
            break;
          }
          pos += len;
        }
        if (!started || range.collapsed) return { error: '无法建立选区' };
        const sel = window.getSelection();
        if (!sel) return { error: '无选区对象' };
        sel.removeAllRanges();
        sel.addRange(range);
        const text = sel.toString().replace(/\\s+/g, ' ').trim();
        if (text.length < 2) return { error: '选区过短' };
        const rect = range.getBoundingClientRect();
        p.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + Math.min(4, Math.max(1, rect.width / 2)),
            clientY: rect.top + Math.min(4, Math.max(1, rect.height / 2)),
          }),
        );
        return { text };
      })()`);
      assert(!info.error, `摘录选区失败：${info.error || ''}`);
      await saveAndRestoreLegacy(info.text);
      return { text: info.text, paragraphNo: paragraphIndex + 1 };
    };

    await send('Page.navigate', { url: `${server.baseUrl}/` });
    await waitFor(
      '应用就绪（本地资料与未连接状态）',
      async () =>
        await evaluate(`(() => {
          const app = document.querySelector('.app');
          const docs = document.querySelectorAll('.doc-title');
          const statusText = document.querySelector('[data-qa-service="offline"]')?.textContent ?? '';
          return Boolean(app && docs.length >= 1 && statusText.includes('AI 暂时没连上'));
        })()`),
      25000,
    );

    // R2-6：读取实际初始演示份数，并独立断言目标为 4 份相互关联的干净示例
    const EXPECTED_DEMO_DOCS = 4;
    const EXPECTED_DEMO_TITLES = ['筛查规则复盘笔记', '错题复盘三步法', '抽检记录_100条', '复盘记录样张'];
    const initialDemoState = await evaluate(`(() => ({
      docCount: document.querySelectorAll('.doc-row').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
    }))()`);
    const initialDemoCount = initialDemoState.docCount;
    assert(
      initialDemoCount === EXPECTED_DEMO_DOCS,
      `R2-6：初始演示资料份数应为 ${EXPECTED_DEMO_DOCS}，实际为 ${initialDemoCount}（${initialDemoState.titles.join('、')}）`,
    );
    assert(
      initialDemoState.titles.join('|') === EXPECTED_DEMO_TITLES.join('|'),
      `R2-6：初始演示资料应为四份相互关联的干净示例且保持顺序（实际：${initialDemoState.titles.join('、')}）`,
    );
    assert(
      initialDemoState.checked === initialDemoCount,
      `R2-6：初始演示资料应全部勾选（实勾 ${initialDemoState.checked} / 共 ${initialDemoCount}）`,
    );
    const initialBlindLeak = await evaluate(`(() => {
      const text = document.body.innerText || '';
      return text.includes('盲测材料') || text.includes('随机核验编号') || text.includes('blind-qa');
    })()`);
    assert(!initialBlindLeak, 'R2-6：首屏演示资料出现盲测问题或答案');

    // 1) 新建手写笔记。左栏已收为导入，搜索仍可新建笔记。
    const createHandwrittenNote = async () => {
      await evaluate("document.querySelector('.command-btn').click()");
      await waitFor('搜索打开', async () => evaluate("Boolean(document.querySelector('.palette-input'))"));
      await evaluate(`(() => {
        const input = document.querySelector('.palette-input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '新建笔记');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor('可新建笔记', async () => evaluate(`document.querySelector('[data-command-id="new-note"]')?.textContent.includes('新建笔记')`));
      await evaluate(`document.querySelector('[data-command-id="new-note"]').click()`);
    };
    await createHandwrittenNote();
    await waitFor('笔记编辑区', async () =>
      await evaluate(`Boolean(document.querySelector('.note-title') && document.querySelector('.note-body'))`),
    );
    await evaluate(`(() => {
      const setVal = (selector, value) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      };
      return setVal('.note-title', ${JSON.stringify(noteTitle)}) &&
        setVal('.note-body', ${JSON.stringify(noteBody)});
    })()`);
    await waitFor('手写内容进入笔记', async () =>
      await evaluate(`document.querySelector('.note-title')?.value === ${JSON.stringify(noteTitle)} &&
        document.querySelector('.note-body')?.value === ${JSON.stringify(noteBody)}`),
    );

    // 2) 第一次摘录（记录实际选中的正文与来源）
    const sourceA = '筛查规则复盘笔记';
    await openDoc(sourceA);
    const excerptAInfo = await takeExcerpt(0, 16);
    const excerptA = excerptAInfo.text;
    await waitFor('第一条摘录写入右栏', async () =>
      await evaluate(`document.querySelectorAll('.excerpt-row').length >= 1`),
    );
    const rowsAfterA = await readExcerptRows();
    assert(rowsAfterA[0]?.text === excerptA, '摘录未写入笔记：第一条摘录正文不匹配实际选区');
    assert(
      rowsAfterA[0]?.meta.includes(`《${sourceA}》`),
      `摘录未写入笔记：第一条摘录来源不正确（${rowsAfterA[0]?.meta || ''}）`,
    );

    // 3) 连续第二次摘录不同文本，新项应置顶
    const sourceB = '错题复盘三步法';
    await openDoc(sourceB);
    const excerptBInfo = await takeExcerpt(1, 18);
    const excerptB = excerptBInfo.text;
    assert(excerptA !== excerptB, '两次摘录选中了相同文本，样本无效');
    await waitFor('第二条摘录写入右栏', async () =>
      await evaluate(`document.querySelectorAll('.excerpt-row').length >= 2`),
    );
    const rowsAfterB = await readExcerptRows();
    assert(rowsAfterB[0]?.text === excerptB, '摘录未写入笔记：新摘录未置顶');
    assert(
      rowsAfterB[0]?.meta.includes(`《${sourceB}》`),
      `摘录未写入笔记：新摘录来源不正确（${rowsAfterB[0]?.meta || ''}）`,
    );
    assert(rowsAfterB[1]?.text === excerptA, '摘录未写入笔记：旧摘录正文丢失或被改动');
    assert(
      rowsAfterB[1]?.meta.includes(`《${sourceA}》`),
      `摘录未写入笔记：旧摘录来源丢失（${rowsAfterB[1]?.meta || ''}）`,
    );

    // 4) 手写内容仍在；每条摘录均有“写入笔记”入口，只点击最新置顶的一条
    const noteDuring = await evaluate(`({
      title: document.querySelector('.note-title')?.value ?? '',
      body: document.querySelector('.note-body')?.value ?? '',
    })`);
    assert(noteDuring.title === noteTitle, '手写内容丢失：笔记标题被改动');
    assert(noteDuring.body === noteBody, '手写内容丢失：笔记正文被改动');

    const writeEntryStates = await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.excerpt-row'));
      return rows.map((row) =>
        Array.from(row.querySelectorAll('.excerpt-actions button')).some(
          (btn) => btn.textContent.trim() === '写入笔记',
        ),
      );
    })()`);
    assert(
      writeEntryStates.length >= 2 && writeEntryStates.every(Boolean),
      `摘录写入笔记：每条摘录都应提供“写入笔记”入口（${JSON.stringify(writeEntryStates)}）`,
    );
    assert(
      rowsAfterB[0]?.meta.includes(`第 ${excerptBInfo.paragraphNo} 段`),
      `摘录未记录段落位置：新摘录缺少第 ${excerptBInfo.paragraphNo} 段（${rowsAfterB[0]?.meta || ''}）`,
    );
    assert(
      rowsAfterB[1]?.meta.includes(`第 ${excerptAInfo.paragraphNo} 段`),
      `摘录未记录段落位置：旧摘录缺少第 ${excerptAInfo.paragraphNo} 段（${rowsAfterB[1]?.meta || ''}）`,
    );
    const clickedTopWrite = await evaluate(`(() => {
      const row = document.querySelector('.excerpt-row');
      if (!row) return false;
      const btn = Array.from(row.querySelectorAll('.excerpt-actions button')).find(
        (el) => el.textContent.trim() === '写入笔记',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(clickedTopWrite, '摘录写入笔记：未能点击最新置顶摘录的“写入笔记”');

    await waitFor('最新置顶摘录写入当前笔记', async () => {
      const body = await evaluate(`document.querySelector('.note-body')?.value ?? ''`);
      return body.includes(excerptB);
    });
    const noteAfterWrite = await evaluate(`({
      title: document.querySelector('.note-title')?.value ?? '',
      body: document.querySelector('.note-body')?.value ?? '',
    })`);
    assert(noteAfterWrite.title === noteTitle, '摘录写入笔记：笔记标题被意外改动');
    assert(
      noteAfterWrite.body.startsWith(noteBody),
      '摘录写入笔记：已有手写正文未原样保留',
    );
    assert(
      noteAfterWrite.body.includes(`《${sourceB}》`),
      '摘录写入笔记：笔记正文缺少选中摘录的来源名称',
    );
    assert(
      noteAfterWrite.body.includes(`第 ${excerptBInfo.paragraphNo} 段`),
      `摘录写入笔记：笔记正文缺少段落位置第 ${excerptBInfo.paragraphNo} 段`,
    );
    assert(
      noteAfterWrite.body.includes(excerptB),
      '摘录写入笔记：笔记正文缺少选中摘录的原文',
    );
    assert(
      !noteAfterWrite.body.includes(excerptA),
      '摘录写入笔记：未选中的另一条摘录原文被混入笔记',
    );
    assert(
      !noteAfterWrite.body.includes(`《${sourceA}》`),
      '摘录写入笔记：未选中的另一条摘录来源被混入笔记',
    );

    // 5) 验证笔记与摘录已真实写入 IndexedDB（等待 240ms 防抖保存落地）
    let saved = null;
    const persistDeadline = Date.now() + 6000;
    while (Date.now() < persistDeadline) {
      saved = await readIdbWorkspace();
      const noteSaved =
        Array.isArray(saved?.notes) &&
        saved.notes.some(
          (note) => note.title === noteTitle && note.body === noteAfterWrite.body,
        );
      const excerptsSaved =
        Array.isArray(saved?.excerpts) &&
        saved.excerpts.length >= 2 &&
        saved.excerpts[0]?.text === excerptB &&
        saved.excerpts[0]?.docTitle === sourceB &&
        saved.excerpts[1]?.text === excerptA &&
        saved.excerpts[1]?.docTitle === sourceA;
      if (noteSaved && excerptsSaved) break;
      await sleep(120);
    }
    const persistedNote =
      Array.isArray(saved?.notes) &&
      saved.notes.some(
        (note) => note.title === noteTitle && note.body === noteAfterWrite.body,
      );
    const persistedExcerpts =
      Array.isArray(saved?.excerpts) &&
      saved.excerpts.length >= 2 &&
      saved.excerpts[0]?.text === excerptB &&
      saved.excerpts[0]?.docTitle === sourceB &&
      saved.excerpts[1]?.text === excerptA &&
      saved.excerpts[1]?.docTitle === sourceA;
    if (!persistedNote || !persistedExcerpts) {
      throw new Error('摘录未写入笔记：IndexedDB 工作区未持久化写入后的笔记或最新摘录');
    }

    // 6) 刷新回读
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      '刷新后回读',
      async () =>
        await evaluate(`Boolean(document.querySelector('.app') &&
          document.querySelector('.note-title') &&
          document.querySelector('.note-body')?.value.includes(${JSON.stringify(excerptB)}) &&
          document.querySelectorAll('.excerpt-row').length >= 2)`),
      25000,
    );
    const afterReload = await evaluate(`({
      activeTab: document.querySelector('.tab.is-active')?.textContent.trim() ?? '',
      noteTitle: document.querySelector('.note-title')?.value ?? '',
      noteBody: document.querySelector('.note-body')?.value ?? '',
      rows: Array.from(document.querySelectorAll('.excerpt-row')).map((row) => ({
        text: (row.querySelector('.excerpt-text')?.textContent ?? '').trim(),
        meta: (row.querySelector('.excerpt-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      })),
    })`);
    assert(afterReload.activeTab.includes('笔记'), '刷新回读失败：当前未停留在笔记标签');
    assert(afterReload.noteTitle === noteTitle, '刷新回读失败：手写笔记标题丢失');
    assert(afterReload.noteBody === noteAfterWrite.body, '刷新回读失败：写入摘录后的笔记正文不一致');
    assert(afterReload.noteBody.startsWith(noteBody), '刷新回读失败：手写正文未保留');
    assert(
      afterReload.noteBody.includes(`《${sourceB}》`) &&
        afterReload.noteBody.includes(`第 ${excerptBInfo.paragraphNo} 段`) &&
        afterReload.noteBody.includes(excerptB),
      '刷新回读失败：笔记正文缺少摘录原文、出处或段落位置',
    );
    assert(
      !afterReload.noteBody.includes(excerptA) && !afterReload.noteBody.includes(`《${sourceA}》`),
      '刷新回读失败：未选中的摘录被混入笔记',
    );
    assert(afterReload.rows[0]?.text === excerptB, '刷新回读失败：置顶摘录正文丢失');
    assert(
      afterReload.rows[0]?.meta.includes(`《${sourceB}》`) &&
        afterReload.rows[0]?.meta.includes(`第 ${excerptBInfo.paragraphNo} 段`),
      '刷新回读失败：置顶摘录来源或段落位置丢失',
    );
    assert(afterReload.rows[1]?.text === excerptA, '刷新回读失败：早期摘录正文丢失');
    assert(
      afterReload.rows[1]?.meta.includes(`《${sourceA}》`) &&
        afterReload.rows[1]?.meta.includes(`第 ${excerptAInfo.paragraphNo} 段`),
      '刷新回读失败：早期摘录来源或段落位置丢失',
    );

    // —— 阶段 1：临时合成 PDF 导入与阅读器正文 ——
    const pdfTitle = `synthetic-pdf-${nonce}`;
    const pdfLine1 = `Synthetic PDF import probe ${nonce}: reader body verification.`;
    const pdfLine2 = `Second paragraph confirms text extraction for ${nonce}.`;
    const pdfPath = path.join(profileDir, `${pdfTitle}.pdf`);
    await fsp.writeFile(pdfPath, buildSyntheticPdf([pdfLine1, pdfLine2]));
    const importRect = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.left-panel [data-import]')).find(
        (el) => el.textContent.trim() === '添加资料',
      );
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    assert(importRect, 'PDF 导入：未找到“添加资料”按钮');
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    fileChooserParams = null;
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: importRect.x,
      y: importRect.y,
      button: 'left',
      clickCount: 1,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: importRect.x,
      y: importRect.y,
      button: 'left',
      clickCount: 1,
    });
    const chooser = await waitFor('PDF 导入文件选择器', async () => fileChooserParams, 8000);
    assert(
      chooser && typeof chooser.backendNodeId === 'number',
      'PDF 导入：文件选择器未返回可写入的文件输入节点',
    );
    await send('DOM.setFileInputFiles', {
      files: [pdfPath],
      backendNodeId: chooser.backendNodeId,
    });
    await send('Page.setInterceptFileChooserDialog', { enabled: false });
    await waitFor(
      'PDF 导入完成并出现在资料列表',
      async () =>
        await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
          (el) => el.textContent.trim() === ${JSON.stringify(pdfTitle)},
        )`),
      25000,
    );
    const pdfRow = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.doc-title')).find(
        (el) => el.textContent.trim() === ${JSON.stringify(pdfTitle)},
      );
      const row = btn?.closest('.doc-row');
      if (!row) return null;
      return {
        type: row.querySelector('.tag-type')?.textContent.trim() ?? '',
        meta: (row.querySelector('.doc-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      };
    })()`);
    assert(pdfRow && pdfRow.type === 'pdf', `PDF 导入：资料列表未显示 pdf 类型（${JSON.stringify(pdfRow)}）`);
    // 首次导入已切到 PDF。先验证这一步，再手动全选，给下一个本地检索和百格图场景恢复示例范围。
    const afterPdf = await evaluate(`Array.from(document.querySelectorAll('.doc-row'))
      .filter(row => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
      .map(row => row.querySelector('.doc-title').textContent.trim())`);
    assert(afterPdf.length === 1 && afterPdf[0] === pdfTitle, 'P0 首次成功导入未切换到 PDF');
    await evaluate(`Array.from(document.querySelectorAll('.left-panel button')).find(btn =>
      btn.textContent.trim() === '选择全部')?.click()`);
    await waitFor('重新勾回四份示例和 PDF', async () =>
      await evaluate(`document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length === 5`));
    const openedPdf = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.doc-title')).find(
        (el) => el.textContent.trim() === ${JSON.stringify(pdfTitle)},
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(openedPdf, 'PDF 导入：无法打开新导入的资料');
    await waitFor(
      'PDF 阅读器打开并显示标题',
      async () =>
        await evaluate(
          `document.querySelector('.reader-title')?.textContent.trim() === ${JSON.stringify(pdfTitle)}`,
        ),
      10000,
    );
    const pdfReader = await evaluate(`(() => {
      const blocks = document.querySelector('.reader-blocks');
      const paras = Array.from(document.querySelectorAll('.reader .reader-p')).map(
        (el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      );
      return {
        body: (blocks?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        paras,
      };
    })()`);
    assert(
      pdfReader.paras.length >= 1,
      'PDF 阅读：阅读器未渲染正文段落',
    );
    assert(
      pdfReader.body.includes(`probe ${nonce}`) &&
        pdfReader.body.includes('reader body verification') &&
        pdfReader.body.includes(`text extraction for ${nonce}`),
      `PDF 阅读：阅读器正文与合成 PDF 内容不一致（${pdfReader.body.slice(0, 160)}）`,
    );

    // —— 阶段 2：真实检索词、点击命中并定位高亮段落 ——
    const qaTabClicked = await evaluate(`(() => {
      const tab = Array.from(document.querySelectorAll('.tab-main')).find(
        (el) => el.textContent.trim().includes('问答'),
      );
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
    assert(qaTabClicked, '检索定位：未找到问答标签');
    await waitFor(
      '问答输入框就绪',
      async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );
    const searchTerm = '还原现场';
    const retrievalTitle = '错题复盘三步法';
    const filledSearch = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(searchTerm)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    assert(filledSearch, '检索定位：未能向提问框输入检索词');
    await waitFor(
      '检索词进入输入框并启用提交',
      async () =>
        await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(searchTerm)} &&
          Boolean(document.querySelector('.qa-send') && !document.querySelector('.qa-send').disabled)`),
    );
    const submittedSearch = await evaluate(`(() => {
      const btn = document.querySelector('.qa-send');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(submittedSearch, '检索定位：未能提交检索词');
    await waitFor(
      '本地检索命中结果出现',
      async () => await evaluate(`document.querySelectorAll('.hit-item').length >= 1`),
      15000,
    );
    const firstHit = await evaluate(`(() => {
      document.querySelector('[data-qa-hit-evidence] > summary')?.click();
      const item = document.querySelector('.hit-item');
      if (!item) return null;
      return {
        source: (item.querySelector('.hit-source')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        text: (item.querySelector('.hit-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        actions: Array.from(item.querySelectorAll('button')).map((el) => el.textContent.trim()),
      };
    })()`);
    assert(
      firstHit && firstHit.source.includes(`《${retrievalTitle}》`),
      `检索定位：首条命中来源不是《${retrievalTitle}》（${JSON.stringify(firstHit)}）`,
    );
    assert(
      firstHit.text.includes(searchTerm),
      '检索定位：命中结果正文不包含检索词',
    );
    const clickedHit = await evaluate(`(() => {
      const item = document.querySelector('.hit-item');
      if (!item) return false;
      const btn = Array.from(item.querySelectorAll('button')).find(
        (el) => el.textContent.trim() === '在原文中查看',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(clickedHit, '检索定位：命中结果缺少可点击的“在原文中查看”');
    await waitFor(
      '点击命中结果后打开正确资料并高亮段落',
      async () =>
        await evaluate(`(() => {
          const title = document.querySelector('.reader-title')?.textContent.trim() ?? '';
          if (title !== ${JSON.stringify(retrievalTitle)}) return false;
          return document.querySelectorAll('.reader .reader-hit').length > 0 &&
            document.querySelectorAll('.reader .reader-p.is-hit').length > 0;
        })()`),
      10000,
    );
    const highlight = await evaluate(`(() => ({
      title: document.querySelector('.reader-title')?.textContent.trim() ?? '',
      markText: Array.from(document.querySelectorAll('.reader .reader-hit'))
        .map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim())
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim(),
      hitParaText: Array.from(document.querySelectorAll('.reader .reader-p.is-hit'))
        .map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim())
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim(),
    }))()`);
    const normalizeText = (s) => s.replace(/\s+/g, ' ').trim();
    assert(highlight.title === retrievalTitle, '检索定位：阅读器打开的资料不正确');
    assert(
      normalizeText(firstHit.text).includes(normalizeText(highlight.markText)) &&
        normalizeText(highlight.markText).includes(searchTerm),
      `检索定位：阅读器高亮句未落在命中段落或未包含检索词（hit=${JSON.stringify(firstHit.text)} mark=${JSON.stringify(highlight.markText)}）`,
    );
    assert(
      normalizeText(highlight.hitParaText).includes(normalizeText(highlight.markText)) &&
        highlight.hitParaText.includes(searchTerm) &&
        normalizeText(highlight.hitParaText).includes(normalizeText(firstHit.text)),
      `检索定位：高亮段落未对应包含检索词的命中内容（hit=${JSON.stringify(firstHit.text)} para=${JSON.stringify(highlight.hitParaText)}）`,
    );

    // —— 阶段 3：百格图初始统计、改条件推演与复原 ——
    const deriveQuestion = '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？';
    const filledDerive = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(deriveQuestion)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    assert(filledDerive, '百格图推演：未能向提问框输入推演问题');
    await waitFor(
      '推演问题进入输入框并启用提交',
      async () =>
        await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(deriveQuestion)} &&
          Boolean(document.querySelector('.qa-send') && !document.querySelector('.qa-send').disabled)`),
    );
    const submittedDerive = await evaluate(`(() => {
      const btn = document.querySelector('.qa-send');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(submittedDerive, '百格图推演：未能提交推演问题');
    await waitFor(
      '百格图推演渲染完成',
      async () => await evaluate(`Boolean(document.querySelector('.qa-turn:not(.qa-turn-pending) .freq-deduce[data-fd-state]'))`),
      15000,
    );
    const readGridState = async () =>
      await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const lastTurn = turns[turns.length - 1] || null;
        const fig = lastTurn ? lastTurn.querySelector('.freq-deduce') : null;
        if (!fig) return null;
        const slider = fig.querySelector('[data-fd-threshold]');
        const resetBtn = fig.querySelector('[data-fd-reset]');
        const svg = fig.querySelector('[data-fd-grid]');
        const text = (el) => (el?.textContent ?? '').replace(/\\s+/g, ' ').trim();
        return {
          metrics: [
            text(fig.querySelector('[data-fd-metric="precision"]')),
            text(fig.querySelector('[data-fd-metric="recall"]')),
          ],
          counts: text(fig.querySelector('[data-fd-counts]')),
          tags: Array.from(fig.querySelectorAll('.fd-titlewrap .tag')).map((el) => text(el)),
          threshold: slider ? Number(slider.value) : null,
          condition: text(fig.querySelector('[data-fd-condition]')),
          baseline: text(fig.querySelector('[data-fd-baseline]')),
          gridLabel: svg?.getAttribute('aria-label') ?? '',
          resetDisabled: resetBtn ? resetBtn.disabled : null,
          gridCount: lastTurn ? lastTurn.querySelectorAll('[data-fd-grid], .df-grid').length : 0,
          freqCount: lastTurn ? lastTurn.querySelectorAll('.freq-deduce').length : 0,
        };
      })()`);
    const gridInitial = await readGridState();
    assert(gridInitial, '百格图推演：未渲染百格图');
    assert(
      gridInitial.tags.includes('原始记录') && !gridInitial.tags.includes('假设推演'),
      `百格图推演：初始图头不是原始记录（${JSON.stringify(gridInitial.tags)}）`,
    );
    assert(
      gridInitial.threshold === 3 && gridInitial.condition === '风险分 ≥ 3 才提醒',
      `百格图推演：初始门槛不正确（${gridInitial.threshold} / ${gridInitial.condition}）`,
    );
    assert(
      gridInitial.metrics[0] === '44.7%' && gridInitial.metrics[1] === '70.8%',
      `百格图推演：初始统计不正确（${JSON.stringify(gridInitial.metrics)}）`,
    );
    assert(
      gridInitial.counts.includes('命中 17 条') &&
        gridInitial.counts.includes('误报 21 条') &&
        gridInitial.counts.includes('漏提醒 7 条') &&
        gridInitial.counts.includes('未提醒 62 条'),
      `百格图推演：初始计数不正确（${gridInitial.counts}）`,
    );
    assert(
      gridInitial.baseline.includes('命中率 44.7%') &&
        gridInitial.baseline.includes('召回率 70.8%'),
      `百格图推演：初始基准说明不正确（${gridInitial.baseline}）`,
    );
    assert(
      gridInitial.gridLabel.includes('命中 17 条，误报 21 条，未提醒 62 条'),
      `百格图推演：初始百格图标签不正确（${gridInitial.gridLabel}）`,
    );
    assert(gridInitial.resetDisabled === true, '百格图推演：初始状态“复原”应为禁用');
    assert(
      gridInitial.gridCount === 1 && gridInitial.freqCount === 1,
      `百格图推演：该回答内应恰好只有 1 张百格图（grid=${gridInitial.gridCount} freq=${gridInitial.freqCount}）`,
    );
    const movedThreshold = await evaluate(`(() => {
      const el = document.querySelector('.freq-deduce [data-fd-threshold]');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '4');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert(movedThreshold, '百格图推演：未能修改门槛条件');
    await waitFor(
      '门槛改为 4 后重算为假设推演',
      async () => {
        const state = await readGridState();
        return Boolean(
          state &&
            state.threshold === 4 &&
            state.tags.includes('假设推演') &&
            state.metrics[0] === '72.2%',
        );
      },
      5000,
    );
    const gridChanged = await readGridState();
    assert(
      gridChanged.tags.includes('假设推演') && !gridChanged.tags.includes('原始记录'),
      `百格图推演：改条件后图头未切换为假设推演（${JSON.stringify(gridChanged.tags)}）`,
    );
    assert(
      gridChanged.condition === '风险分 ≥ 4 才提醒',
      `百格图推演：改条件后显示条件不正确（${gridChanged.condition}）`,
    );
    assert(
      gridChanged.metrics[0] === '72.2%' && gridChanged.metrics[1] === '54.2%',
      `百格图推演：改条件后统计不正确（${JSON.stringify(gridChanged.metrics)}）`,
    );
    assert(
      gridChanged.counts.includes('命中 13 条') &&
        gridChanged.counts.includes('误报 5 条') &&
        gridChanged.counts.includes('漏提醒 11 条') &&
        gridChanged.counts.includes('未提醒 82 条'),
      `百格图推演：改条件后计数不正确（${gridChanged.counts}）`,
    );
    assert(
      gridChanged.gridLabel.includes('命中 13 条，误报 5 条，未提醒 82 条'),
      `百格图推演：改条件后百格图标签不正确（${gridChanged.gridLabel}）`,
    );
    assert(
      gridChanged.baseline === gridInitial.baseline,
      '百格图推演：改条件后原记录基准被篡改',
    );
    assert(gridChanged.resetDisabled === false, '百格图推演：假设推演时“复原”应可用');
    const clickedReset = await evaluate(`(() => {
      const btn = document.querySelector('.freq-deduce [data-fd-reset]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert(clickedReset, '百格图推演：未能点击“复原”');
    await waitFor(
      '复原回原始基线',
      async () => {
        const state = await readGridState();
        return Boolean(
          state &&
            state.threshold === 3 &&
            state.tags.includes('原始记录') &&
            !state.tags.includes('假设推演'),
        );
      },
      5000,
    );
    const gridRestored = await readGridState();
    assert(
      gridRestored.metrics[0] === gridInitial.metrics[0] &&
        gridRestored.metrics[1] === gridInitial.metrics[1] &&
        gridRestored.counts === gridInitial.counts &&
        gridRestored.condition === gridInitial.condition &&
        gridRestored.baseline === gridInitial.baseline &&
        gridRestored.gridLabel === gridInitial.gridLabel &&
        gridRestored.resetDisabled === true,
      `百格图推演：复原后与初始基线不一致（${JSON.stringify(gridRestored)}）`,
    );

    // —— R4-1：资料推演百格（从已勾选原文的互斥观测频数推演） ——
    await waitFor(
      '资料推演百格渲染完成',
      async () => await evaluate(`Boolean(document.querySelector('.freq-deduce[data-fd-state]'))`),
      5000,
    );
    const readFreqDeduceState = async () =>
      await evaluate(`(() => {
        const sec = document.querySelector('.freq-deduce');
        if (!sec) return null;
        const slider = sec.querySelector('[data-fd-threshold]');
        const svg = sec.querySelector('[data-fd-grid]');
        const narrationEl = sec.querySelector('[data-fd-narration]');
        const liveEl = sec.querySelector('[data-fd-live]');
        const resetBtn = sec.querySelector('[data-fd-reset]');
        const manifest = sec.querySelector('[data-fd-manifest]');
        const text = (el) => (el?.textContent ?? '').replace(/\\s+/g, ' ').trim();
        return {
          state: sec.getAttribute('data-fd-state'),
          tag: text(sec.querySelector('[data-fd-state-tag]')),
          threshold: slider ? Number(slider.value) : null,
          min: slider?.getAttribute('min') ?? null,
          max: slider?.getAttribute('max') ?? null,
          step: slider?.getAttribute('step') ?? null,
          condition: text(sec.querySelector('[data-fd-condition]')),
          precision: text(sec.querySelector('[data-fd-metric="precision"]')),
          recall: text(sec.querySelector('[data-fd-metric="recall"]')),
          cells: svg ? svg.querySelectorAll('[data-fd-cell]').length : 0,
          hitCells: svg ? svg.querySelectorAll('[data-fd-cell="hit"]').length : 0,
          fpCells: svg ? svg.querySelectorAll('[data-fd-cell="fp"]').length : 0,
          unremindedCells: svg ? svg.querySelectorAll('[data-fd-cell="unreminded"]').length : 0,
          fill: svg?.getAttribute('data-fd-fill') ?? '',
          aria: svg?.getAttribute('aria-label') ?? '',
          narration: text(narrationEl),
          live: text(liveEl),
          formulas: Array.from(sec.querySelectorAll('[data-fd-formula]')).map((el) => text(el)),
          baseline: text(sec.querySelector('[data-fd-baseline]')),
          resetDisabled: resetBtn ? resetBtn.disabled : null,
          manifestText: text(manifest),
          version: text(sec.querySelector('[data-fd-version]')),
          traceCount: sec.querySelectorAll('[data-fd-trace]').length,
          traceSample: text(sec.querySelector('[data-fd-trace]')),
          notesCount: sec.querySelectorAll('[data-fd-same-denominator-notes]').length,
        };
      })()`);
    const setFreqThreshold = async (value) =>
      await evaluate(`(() => {
        const el = document.querySelector('.freq-deduce [data-fd-threshold]');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(String(value))});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
    const freqInitial = await readFreqDeduceState();
    assert(freqInitial, 'R4-1：未渲染资料推演百格');
    assert(
      freqInitial.state === 'original' &&
        freqInitial.tag === '原始记录' &&
        freqInitial.threshold === 3 &&
        freqInitial.min === '1' &&
        freqInitial.max === '6' &&
        freqInitial.step === '1' &&
        freqInitial.condition === '风险分 ≥ 3 才提醒',
      `R4-1：初始参数/状态不正确（${JSON.stringify(freqInitial)}）`,
    );
    assert(
      freqInitial.precision === '44.7%' &&
        freqInitial.recall === '70.8%' &&
        freqInitial.cells === 100 &&
        freqInitial.hitCells === 17 &&
        freqInitial.fpCells === 21 &&
        freqInitial.unremindedCells === 62 &&
        freqInitial.fill === 'solid',
      `R4-1：初始百格与比例不正确（${JSON.stringify(freqInitial)}）`,
    );
    assert(
      freqInitial.aria === freqInitial.narration &&
        freqInitial.live === freqInitial.narration &&
        freqInitial.narration.includes('原始记录（风险分 ≥ 3 才提醒）') &&
        freqInitial.narration.includes('命中 17 条') &&
        freqInitial.narration.includes('44.7%') &&
        freqInitial.narration.includes('合计 100 格') &&
        freqInitial.formulas[0].includes('44.7%') &&
        freqInitial.formulas[2].includes('= 100 格'),
      `R4-1：算式、口述与读屏未同步（${JSON.stringify({ aria: freqInitial.aria, narration: freqInitial.narration, formulas: freqInitial.formulas })}）`,
    );
    assert(
      freqInitial.baseline.includes('命中率 44.7%') &&
        freqInitial.baseline.includes('召回率 70.8%') &&
        freqInitial.baseline.includes('命中 17 条') &&
        freqInitial.baseline.includes('误报 21 条') &&
        freqInitial.resetDisabled === true,
      `R4-1：原记录基准或复原禁用态不正确（${JSON.stringify(freqInitial)}）`,
    );
    assert(
      freqInitial.manifestText.includes('下限 1') &&
        freqInitial.manifestText.includes('上限 6') &&
        freqInitial.manifestText.includes('步长 1') &&
        freqInitial.manifestText.includes('固定前提') &&
        freqInitial.manifestText.includes('只在末步四舍五入至一位小数') &&
        freqInitial.version === 'xunye-freq-deduce/1.0.0' &&
        freqInitial.traceCount === 10 &&
        freqInitial.traceSample.includes('条') &&
        freqInitial.notesCount === 0,
      `R4-1：参数/前提/版本/频数追溯不完整（${JSON.stringify(freqInitial)}）`,
    );
    assert(await setFreqThreshold(4), 'R4-1：未能拖动阈值到 4');
    await waitFor(
      '阈值改为 4 后切换为假设推演',
      async () => {
        const state = await readFreqDeduceState();
        return Boolean(
          state &&
            state.state === 'hypothesis' &&
            state.tag === '假设推演' &&
            state.threshold === 4 &&
            state.precision === '72.2%' &&
            state.fill === 'outline',
        );
      },
      5000,
    );
    const freqHyp = await readFreqDeduceState();
    assert(
      freqHyp.condition === '风险分 ≥ 4 才提醒' &&
        freqHyp.recall === '54.2%' &&
        freqHyp.cells === 100 &&
        freqHyp.hitCells === 13 &&
        freqHyp.fpCells === 5 &&
        freqHyp.unremindedCells === 82,
      `R4-1：假设推演百格不正确（${JSON.stringify(freqHyp)}）`,
    );
    assert(
      freqHyp.aria === freqHyp.narration &&
        freqHyp.live === freqHyp.narration &&
        freqHyp.narration.includes('假设推演（风险分 ≥ 4 才提醒）') &&
        freqHyp.narration.includes('命中 13 条') &&
        freqHyp.narration.includes('72.2%') &&
        freqHyp.narration.includes('54.2%') &&
        freqHyp.formulas[0].includes('72.2%') &&
        freqHyp.formulas[2].includes('13 格'),
      `R4-1：推演态算式、口述与读屏不同步（${JSON.stringify({ aria: freqHyp.aria, narration: freqHyp.narration, formulas: freqHyp.formulas })}）`,
    );
    assert(
      freqHyp.baseline === freqInitial.baseline &&
        freqHyp.resetDisabled === false &&
        freqHyp.manifestText.includes('固定前提') &&
        freqHyp.traceCount === 10,
      `R4-1：推演态未保留原值或复原不可用（${JSON.stringify(freqHyp)}）`,
    );
    assert(await setFreqThreshold(6), 'R4-1：未能拖动阈值到关闭提醒');
    await waitFor(
      '分母为 0 显示条件未定义',
      async () => {
        const state = await readFreqDeduceState();
        return Boolean(
          state &&
            state.threshold === 6 &&
            state.precision === '分母是 0，算不出来' &&
            state.recall === '0.0%' &&
            state.unremindedCells === 100,
        );
      },
      5000,
    );
    const freqZero = await readFreqDeduceState();
    assert(
      freqZero.formulas[0].includes('分母是 0') &&
        freqZero.formulas[0].includes('分母是 0，算不出来') &&
        !freqZero.formulas[0].includes('0.0%') &&
        freqZero.aria === freqZero.narration &&
        freqZero.live === freqZero.narration &&
        freqZero.narration.includes('分母是 0，算不出来') &&
        freqZero.cells === 100 &&
        freqZero.fill === 'outline',
      `R4-1：零分母未显示条件未定义或读屏不同步（${JSON.stringify(freqZero)}）`,
    );
    const clickedFreqReset = await evaluate(`(() => {
      const btn = document.querySelector('.freq-deduce [data-fd-reset]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert(clickedFreqReset, 'R4-1：未能点击资料推演“复原”');
    await waitFor(
      '资料推演复原回原始记录',
      async () => {
        const state = await readFreqDeduceState();
        return Boolean(
          state &&
            state.state === 'original' &&
            state.tag === '原始记录' &&
            state.threshold === 3 &&
            state.precision === '44.7%' &&
            state.fill === 'solid',
        );
      },
      5000,
    );
    const freqRestored = await readFreqDeduceState();
    assert(
      freqRestored.precision === freqInitial.precision &&
        freqRestored.recall === freqInitial.recall &&
        freqRestored.cells === 100 &&
        freqRestored.hitCells === freqInitial.hitCells &&
        freqRestored.fpCells === freqInitial.fpCells &&
        freqRestored.unremindedCells === freqInitial.unremindedCells &&
        freqRestored.condition === freqInitial.condition &&
        freqRestored.baseline === freqInitial.baseline &&
        freqRestored.aria === freqRestored.narration &&
        freqRestored.live === freqRestored.narration &&
        freqRestored.resetDisabled === true,
      `R4-1：复原后与初始原始记录不一致（${JSON.stringify(freqRestored)}）`,
    );
    console.log(
      'R4-1 通过：互斥观测频数百格总格恒 100，参数/上下限/步长/固定前提/版本可查，频数带单位可追溯；阈值 3→4 切描边与假设推演并保留原值，阈值 6 说明分母为零时无法计算，复原回原始实心基线，算式/口述/读屏同步',
    );

    // —— R1-1：顶栏学习本多本操作、切本恢复、同名资料隔离与删除确认 ——
    const readerStillOpen = await evaluate(`Boolean(document.querySelector('.reader-title'))`);
    if (readerStillOpen) {
      await evaluate(`(() => {
        const back = document.querySelector('.reader-head .btn-ghost');
        if (back) back.click();
        return true;
      })()`);
      await waitFor('R1-1 前返回资料列表', async () =>
        await evaluate(`Boolean(document.querySelector('.doc-list'))`),
      );
    }
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 620,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(180);

    const defaultName = '默认学习本';
    const defaultDraft = `切本草稿-${nonce}`;
    const draftFilled = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(defaultDraft)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    assert(draftFilled, 'R1-1：默认学习本问答草稿未能输入');
    await waitFor(
      '默认本草稿进入输入框',
      async () =>
        await evaluate(
          `document.querySelector('.qa-textarea')?.value === ${JSON.stringify(defaultDraft)}`,
        ),
    );

    const selectedSeedText = await evaluate(`(() => {
      const el = document.querySelector('.qa-turn .qa-local-text') || document.querySelector('.qa-turn .qa-q-text');
      if (!el) return '';
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      if (!node || !node.textContent) return '';
      const raw = node.textContent;
      let start = 0;
      while (start < raw.length && /\\s/.test(raw[start])) start++;
      let end = start;
      while (end < raw.length && end - start < 18 && !/\\s/.test(raw[end])) end++;
      const text = raw.slice(start, end).trim();
      if (text.length < 4) return '';
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const sel = window.getSelection();
      if (!sel) return '';
      sel.removeAllRanges();
      sel.addRange(range);
      const scroller = document.querySelector('.center-panel .tab-scroll');
      scroller?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return text;
    })()`);
    assert(selectedSeedText.length >= 4, 'R1-1：未能选中默认本问答文本建立选区');

    const defaultScroll = await evaluate(`(() => {
      const el = document.querySelector('.center-panel .qa-scroll');
      if (!el) return -1;
      const max = el.scrollHeight - el.clientHeight;
      if (max < 80) return -max;
      el.scrollTop = Math.min(160, max);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      return el.scrollTop;
    })()`);
    assert(defaultScroll >= 80, `R1-1：默认本问答区无法建立滚动锚点（${defaultScroll}）`);

    const layoutBeforeNudge = await evaluate(`(() => ({
      left: Number(document.querySelector('.resizer[aria-label="调整左栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
      right: Number(document.querySelector('.resizer[aria-label="调整右栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
    }))()`);
    const nudgedLayout = await evaluate(`(() => {
      const left = document.querySelector('.resizer[aria-label="调整左栏宽度"]');
      const right = document.querySelector('.resizer[aria-label="调整右栏宽度"]');
      if (!left || !right) return false;
      left.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      left.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      right.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      right.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      return true;
    })()`);
    assert(nudgedLayout, 'R1-1：未找到左右宽度调节条');
    await waitFor(
      '左右栏宽度调整生效',
      async () => {
        const now = await evaluate(`(() => ({
          left: Number(document.querySelector('.resizer[aria-label="调整左栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
          right: Number(document.querySelector('.resizer[aria-label="调整右栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
        }))()`);
        return now.left !== layoutBeforeNudge.left && now.right !== layoutBeforeNudge.right;
      },
      5000,
    );
    await sleep(120);
    const settledColumns = async () => {
      await evaluate(`(async()=>{
        const grid=document.querySelector('.workspace');
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        await Promise.all(grid.getAnimations().map(a=>a.finished.catch(()=>{})));
      })()`);
    };
    await settledColumns();
    const defaultBaseline = await evaluate(`(() => ({
      activeTab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      tabs: Array.from(document.querySelectorAll('.tab-main')).map((el) => el.textContent.trim()),
      qaTurns: document.querySelectorAll('.qa-turn').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      docCount: document.querySelectorAll('.doc-row').length,
      left: Number(document.querySelector('.resizer[aria-label="调整左栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
      right: Number(document.querySelector('.resizer[aria-label="调整右栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
      leftPx: Math.round(document.querySelector('.left-panel')?.getBoundingClientRect().width ?? 0),
      rightPx: Math.round(document.querySelector('.right-panel')?.getBoundingClientRect().width ?? 0),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      scrollTop: document.querySelector('.center-panel .qa-scroll')?.scrollTop ?? -1,
      excerptRows: document.querySelectorAll('.excerpt-row').length,
      sixCells: document.querySelectorAll('.six-cell').length,
    }))()`);
    assert(
      defaultBaseline.activeTab.includes('问答') &&
        defaultBaseline.tabs.join('|') === '问答|笔记' &&
        defaultBaseline.sixCells === 4,
      `R1-1：默认本初始标签或四格研习室状态异常（${JSON.stringify(defaultBaseline)}）`,
    );
    assert(
      defaultBaseline.draft === defaultDraft &&
        defaultBaseline.checked === defaultBaseline.docCount &&
        defaultBaseline.docCount === initialDemoCount + 1,
      `R1-1/R2-6：默认本草稿或勾选基线异常（初始 ${initialDemoCount} + 合成 PDF 1 份，实际 ${JSON.stringify(defaultBaseline)}）`,
    );
    assert(
      defaultBaseline.docCount === EXPECTED_DEMO_DOCS + 1,
      `R2-6：导入合成 PDF 后默认本独立目标份数应为 ${EXPECTED_DEMO_DOCS + 1}，实际 ${defaultBaseline.docCount}`,
    );
    assert(
      Math.abs(defaultBaseline.scrollTop - defaultScroll) <= 2,
      `R1-1：默认本滚动锚点未建立（${defaultBaseline.scrollTop} vs ${defaultScroll}）`,
    );
    assert(
      defaultBaseline.left === layoutBeforeNudge.left + 16 ||
        defaultBaseline.left > layoutBeforeNudge.left,
      'R1-1：左栏宽度调整未生效',
    );

    const readTopNotebook = async () =>
      await evaluate(`(() => {
        const nameEl = document.querySelector('.nb-current-name');
        const trigger = document.querySelector('.nb-trigger');
        return {
          name: (nameEl?.textContent ?? '').trim(),
          pos: (document.querySelector('.nb-current-pos')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          font: nameEl ? getComputedStyle(nameEl).fontFamily : '',
          switching: trigger ? Boolean(trigger.disabled) : true,
        };
      })()`);
    const openNotebookMenu = async () => {
      const already = await evaluate(`Boolean(document.querySelector('.nb-pop'))`);
      if (already) return;
      await waitFor(
        '顶栏学习本按钮可用',
        async () =>
          await evaluate(
            `Boolean(document.querySelector('.nb-trigger') && !document.querySelector('.nb-trigger').disabled)`,
          ),
      );
      const clicked = await evaluate(`(() => {
        const btn = document.querySelector('.nb-trigger');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, 'R1-1：未找到顶栏学习本切换按钮');
      await waitFor('学习本菜单打开', async () =>
        await evaluate(`Boolean(document.querySelector('.nb-pop'))`),
      );
    };
    const closeNotebookMenu = async () => {
      const open = await evaluate(`Boolean(document.querySelector('.nb-pop'))`);
      if (!open) return;
      await evaluate(`(() => {
        const btn = document.querySelector('.nb-trigger');
        if (btn) btn.click();
        return true;
      })()`);
      await waitFor('学习本菜单关闭', async () =>
        await evaluate(`!document.querySelector('.nb-pop')`),
      );
    };
    const readMenu = async () =>
      await evaluate(`(() => ({
        position: (document.querySelector('.nb-position')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        rows: Array.from(document.querySelectorAll('.nb-row')).map((row) => ({
          id: row.getAttribute('data-notebook-id') || '',
          index: (row.querySelector('.nb-index')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          name: (row.querySelector('.nb-row-name')?.textContent ?? '').trim(),
          active: row.classList.contains('is-active'),
          hasDelete: Array.from(row.querySelectorAll('button')).some((btn) => btn.textContent.trim() === '删除'),
          protectedText: (row.querySelector('.nb-protected')?.textContent ?? '').trim(),
        })),
        createVisible: Array.from(document.querySelectorAll('.nb-pop button')).some(
          (btn) => btn.textContent.trim() === '新建空本',
        ),
      }))()`);
    const switchToNotebook = async (name) => {
      await openNotebookMenu();
      const clicked = await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.nb-row')).find(
          (item) => (item.querySelector('.nb-row-name')?.textContent ?? '').trim() === ${JSON.stringify(name)},
        );
        const btn = row?.querySelector('.nb-row-main');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `R1-1：学习本菜单中未找到《${name}》`);
      await waitFor(
        `切换到学习本《${name}》`,
        async () => {
          const top = await readTopNotebook();
          return top.name === name && !top.switching;
        },
        20000,
      );
    };
    const createNotebookViaUi = async (name) => {
      const menuOpen = await evaluate(`Boolean(document.querySelector('.nb-pop'))`);
      if (!menuOpen) await openNotebookMenu();
      const toggled = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.nb-pop button')).find(
          (el) => el.textContent.trim() === '新建空本',
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(toggled, 'R1-1：学习本菜单缺少“新建空本”按钮');
      await waitFor('新建空本输入框出现', async () =>
        await evaluate(`Boolean(document.querySelector('.nb-create-input'))`),
      );
      const filled = await evaluate(`(() => {
        const el = document.querySelector('.nb-create-input');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(name)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(filled, 'R1-1：无法输入新学习本名称');
      await waitFor(
        '新学习本名称就绪',
        async () =>
          await evaluate(`document.querySelector('.nb-create-input')?.value === ${JSON.stringify(name)} &&
            Boolean(document.querySelector('.nb-create-submit') && !document.querySelector('.nb-create-submit').disabled)`),
      );
      const submitted = await evaluate(`(() => {
        const btn = document.querySelector('.nb-create-submit');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(submitted, 'R1-1：无法提交新建空本');
      await waitFor(
        `切换到新建学习本《${name}》`,
        async () => {
          const top = await readTopNotebook();
          return top.name === name && !top.switching;
        },
        20000,
      );
    };
    const importViaUi = async (filePath, expectedTitle) => {
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const importRect = await evaluate(`(() => {
            const btn = Array.from(document.querySelectorAll('.left-panel [data-import]')).find(
              (el) => el.textContent.trim() === '添加资料',
            );
            if (!btn) return null;
            const rect = btn.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, disabled: btn.disabled };
          })()`);
          assert(importRect && !importRect.disabled, 'R1-1：未找到可用的资料导入按钮');
          await send('Page.setInterceptFileChooserDialog', { enabled: true });
          fileChooserParams = null;
          await send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: importRect.x,
            y: importRect.y,
            button: 'left',
            clickCount: 1,
          });
          await send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: importRect.x,
            y: importRect.y,
            button: 'left',
            clickCount: 1,
          });
          const chooser = await waitFor('临时资料文件选择器', async () => fileChooserParams, 8000);
          assert(
            chooser && typeof chooser.backendNodeId === 'number',
            'R1-1：文件选择器未返回输入节点',
          );
          await send('DOM.setFileInputFiles', {
            files: [filePath],
            backendNodeId: chooser.backendNodeId,
          });
          await send('Page.setInterceptFileChooserDialog', { enabled: false });
          await waitFor(
            `资料《${expectedTitle}》导入完成`,
            async () =>
              await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
                (el) => el.textContent.trim() === ${JSON.stringify(expectedTitle)},
              )`),
            25000,
          );
          return;
        } catch (err) {
          lastError = err;
          if (!String(err?.message || '').includes('No node found') || attempt === 2) throw err;
          try {
            await send('Page.setInterceptFileChooserDialog', { enabled: false });
          } catch {
            // 忽略重试前关闭拦截器的失败
          }
          fileChooserParams = null;
          await sleep(250);
        }
      }
      throw lastError;
    };
    const fillQaViaUi = async (value) => {
      const filled = await evaluate(`(() => {
        const el = document.querySelector('.qa-textarea');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(filled, 'R1-1：未能填写问答输入框');
      await waitFor(
        '问答输入框内容就绪',
        async () =>
          await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(value)}`),
      );
    };

    // R2-6：四份干净演示与可手动导入勘误拆开，按实际初始数验证 +1 / -1 并独立断言目标份数
    const errataTitle = '勘误_复盘记录样张';
    const errataPath = path.join(ROOT, 'samples', '勘误_复盘记录样张.md');
    assert(fs.existsSync(errataPath), `R2-6：缺少可手动导入的勘误文件 ${errataPath}`);
    const errataBefore = await evaluate(`(() => ({
      docCount: document.querySelectorAll('.doc-row').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
    }))()`);
    assert(
      errataBefore.docCount === initialDemoCount + 1,
      `R2-6：导入勘误前默认本份数应为初始 ${initialDemoCount} + 1，实际 ${errataBefore.docCount}`,
    );
    assert(
      errataBefore.docCount === EXPECTED_DEMO_DOCS + 1,
      `R2-6：导入勘误前默认本独立目标份数应为 ${EXPECTED_DEMO_DOCS + 1}，实际 ${errataBefore.docCount}`,
    );
    assert(
      !errataBefore.titles.some((title) => title.includes('勘误')),
      `R2-6：勘误文件不应自动种入演示资料（${errataBefore.titles.join('、')}）`,
    );
    await importViaUi(errataPath, errataTitle);
    const errataAfterImport = await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.doc-row'));
      const target = rows.find(
        (row) => row.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(errataTitle)},
      );
      return {
        docCount: rows.length,
        checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
        newChecked: target?.querySelector('.checkbox-hit')?.getAttribute('aria-checked') ?? '',
        titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
      };
    })()`);
    assert(
      errataAfterImport.docCount === errataBefore.docCount + 1 &&
        errataAfterImport.checked === errataBefore.checked + 1 &&
        errataAfterImport.newChecked === 'true',
      `R2-6：手动导入勘误后份数或勾选未按实际初始数 +1（前 ${JSON.stringify(errataBefore)} 后 ${JSON.stringify(errataAfterImport)}）`,
    );
    assert(
      errataAfterImport.docCount === EXPECTED_DEMO_DOCS + 2,
      `R2-6：手动导入勘误后独立目标份数应为 ${EXPECTED_DEMO_DOCS + 2}，实际 ${errataAfterImport.docCount}`,
    );
    const errataRemoved = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.doc-row')).find(
        (el) => el.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(errataTitle)},
      );
      const btn = row?.querySelector('.doc-remove');
      if (!btn) return false;
      const originalConfirm = window.confirm;
      window.confirm = () => true;
      try {
        btn.click();
      } finally {
        window.confirm = originalConfirm;
      }
      return true;
    })()`);
    assert(errataRemoved, 'R2-6：未找到勘误资料的移除按钮');
    await waitFor(
      '移除手动导入的勘误后份数回落',
      async () =>
        await evaluate(`!Array.from(document.querySelectorAll('.doc-title')).some(
          (el) => el.textContent.trim() === ${JSON.stringify(errataTitle)},
        ) && document.querySelectorAll('.doc-row').length === ${errataBefore.docCount}`),
      10000,
    );
    const errataAfterRemove = await evaluate(`(() => ({
      docCount: document.querySelectorAll('.doc-row').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
    }))()`);
    assert(
      errataAfterRemove.docCount === errataAfterImport.docCount - 1 &&
        errataAfterRemove.checked === errataBefore.checked,
      `R2-6：移除勘误后份数或勾选未回落（前 ${JSON.stringify(errataAfterImport)} 后 ${JSON.stringify(errataAfterRemove)}）`,
    );
    assert(
      errataAfterRemove.docCount === EXPECTED_DEMO_DOCS + 1,
      `R2-6：移除勘误后独立目标份数应为 ${EXPECTED_DEMO_DOCS + 1}，实际 ${errataAfterRemove.docCount}`,
    );
    await sleep(320);

    const topInitial = await readTopNotebook();
    assert(topInitial.name === defaultName, `R1-1：顶栏初始学习本名不正确（${topInitial.name}）`);
    assert(
      topInitial.font.includes('Noto Sans SC') && !/SimSun|Noto Serif|Mono/i.test(topInitial.font),
      `R1-1：顶栏学习本名未使用无衬线字体（${topInitial.font}）`,
    );
    assert(topInitial.pos.includes('第 1 / 1 本'), `R1-1：顶栏当前位置不正确（${topInitial.pos}）`);

    await openNotebookMenu();
    const menuInitial = await readMenu();
    assert(
      menuInitial.position.includes('当前位置：第 1 / 1 本'),
      `R1-1：学习本菜单当前位置不正确（${menuInitial.position}）`,
    );
    assert(
      menuInitial.rows.length === 1 &&
        menuInitial.rows[0].active &&
        menuInitial.rows[0].protectedText === '不可删除' &&
        !menuInitial.rows[0].hasDelete,
      `R1-1：默认学习本保护不正确（${JSON.stringify(menuInitial.rows)}）`,
    );
    assert(menuInitial.createVisible, 'R1-1：学习本菜单缺少“新建空本”入口');

    const nameA = `临时学习本-A-${nonce}`;
    const renameA = `临时本-甲-${nonce}`;
    const nameB = `临时学习本-B-${nonce}`;
    const nameC = `待删测试本-${nonce}`;
    await createNotebookViaUi(nameA);

    const topA = await readTopNotebook();
    assert(topA.name === nameA && topA.pos.includes('第 2 / 2 本'), `R1-1：新建空本后顶栏位置不正确（${JSON.stringify(topA)}）`);
    const emptyA = await evaluate(`(() => ({
      docRows: document.querySelectorAll('.doc-row').length,
      scope: (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim(),
      activeTab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      qaTurns: document.querySelectorAll('.qa-turn').length,
      qaEmpty: Boolean(document.querySelector('.qa-empty')),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      excerptRows: document.querySelectorAll('.excerpt-row').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
    }))()`);
    assert(
      emptyA.docRows === 0 && emptyA.qaTurns === 0 && emptyA.qaEmpty && emptyA.draft === '' && emptyA.excerptRows === 0 && emptyA.checked === 0,
      `R1-1：新建空本出现其他学习本内容串入（${JSON.stringify(emptyA)}）`,
    );
    assert(
      emptyA.scope.includes('已勾选 0 / 0 份'),
      `R1-1：空本勾选范围未清零（${emptyA.scope}）`,
    );

    const emptyDraft = `空本草稿-${nonce}`;
    await fillQaViaUi(emptyDraft);
    const emptySend = await evaluate(`(() => {
      const btn = document.querySelector('.qa-send');
      const foot = (document.querySelector('[data-qa-scope]')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim();
      return {
        disabled: btn ? btn.disabled : null,
        title: btn?.getAttribute('data-tip') ?? '',
        foot,
      };
    })()`);
    assert(
      emptySend.disabled === true,
      `R1-1：空本无勾选时发送按钮未真正禁用（${JSON.stringify(emptySend)}）`,
    );
    assert(
      emptySend.title.includes('请先勾选资料') &&
        emptySend.foot.includes('依据 0 份资料') && await evaluate(`Boolean(document.querySelector('button[data-qa-scope="0"]:enabled'))`),
      `R1-1：空本无勾选时缺少到左侧选择的提示（${JSON.stringify(emptySend)}）`,
    );
    await fillQaViaUi('');

    const numericSeed = parseInt(nonce.slice(-5), 36);
    const digitsA = String(1000 + (numericSeed % 8000)).padStart(4, '0');
    const digitsB = String(1000 + ((numericSeed + 3719) % 8000)).padStart(4, '0');
    assert(digitsA !== digitsB, 'R1-1：同名临时资料数字未区分');
    const sameDocName = '同名临时资料';
    const tempDirA = path.join(profileDir, `r1-src-a-${nonce}`);
    const tempDirB = path.join(profileDir, `r1-src-b-${nonce}`);
    await fsp.mkdir(tempDirA, { recursive: true });
    await fsp.mkdir(tempDirB, { recursive: true });
    const fileA = path.join(tempDirA, `${sameDocName}.md`);
    const fileB = path.join(tempDirB, `${sameDocName}.md`);
    await fsp.writeFile(
      fileA,
      `# ${sameDocName}\n\n用于学习本隔离验证的专属数字 ${digitsA}。\n\n第一段：记录命中率与召回率的核算口径，配合抽检阈值核对。\n\n第二段：记录误报复核和抽样复核步骤，仅属于学习本甲。\n\n第三段：保留现场笔记与还原步骤，便于定位原文。\n`,
      'utf8',
    );
    await fsp.writeFile(
      fileB,
      `# ${sameDocName}\n\n用于学习本隔离验证的专属数字 ${digitsB}。\n\n第一段：记录错题复盘与还原现场的步骤，仅属于学习本乙。\n\n第二段：补充说明，仅供学习本乙使用。\n`,
      'utf8',
    );

    await importViaUi(fileA, sameDocName);
    const docStateA = await evaluate(`(() => ({
      docRows: document.querySelectorAll('.doc-row').length,
      titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
      scope: (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim(),
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
    }))()`);
    assert(
      docStateA.docRows === 1 &&
        docStateA.titles[0] === sameDocName &&
        docStateA.checked === 1 &&
        docStateA.scope.includes('已勾选 1 / 1 份'),
      `R1-1：临时资料甲导入或勾选状态不正确（${JSON.stringify(docStateA)}）`,
    );
    await openDoc(sameDocName);
    const readerA1 = await evaluate(`document.querySelector('.reader-blocks')?.textContent ?? ''`);
    assert(
      readerA1.includes(digitsA) && !readerA1.includes(digitsB),
      'R1-1：临时资料甲阅读器正文数字不正确或混入乙资料',
    );

    await openNotebookMenu();
    const renameStarted = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.nb-row')).find(
        (item) => (item.querySelector('.nb-row-name')?.textContent ?? '').trim() === ${JSON.stringify(nameA)},
      );
      const btn = row && Array.from(row.querySelectorAll('button')).find(
        (el) => el.textContent.trim() === '改名',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(renameStarted, 'R1-1：未找到当前学习本的内联改名入口');
    await waitFor('内联改名输入框出现', async () =>
      await evaluate(`Boolean(document.querySelector('.nb-rename-input'))`),
    );
    const renameFilled = await evaluate(`(() => {
      const el = document.querySelector('.nb-rename-input');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(renameA)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    assert(renameFilled, 'R1-1：无法输入内联改名内容');
    await waitFor(
      '内联改名输入就绪',
      async () =>
        await evaluate(`document.querySelector('.nb-rename-input')?.value === ${JSON.stringify(renameA)} &&
          Boolean(document.querySelector('.nb-rename-save') && !document.querySelector('.nb-rename-save').disabled)`),
    );
    await evaluate(`document.querySelector('.nb-rename-save')?.click()`);
    await waitFor(
      '内联改名保存并更新顶栏',
      async () => {
        const top = await readTopNotebook();
        return top.name === renameA && !top.switching;
      },
      10000,
    );
    const renamedMenu = await readMenu();
    assert(
      renamedMenu.rows.some((row) => row.name === renameA && row.active) &&
        !renamedMenu.rows.some((row) => row.name === nameA),
      `R1-1：内联改名未正确更新菜单（${JSON.stringify(renamedMenu.rows)}）`,
    );

    await createNotebookViaUi(nameB);
    const topB = await readTopNotebook();
    assert(
      topB.name === nameB && topB.pos.includes('第 3 / 3 本'),
      `R1-1：第二本临时学习本顶栏位置不正确（${JSON.stringify(topB)}）`,
    );
    const emptyB = await evaluate(`(() => ({
      docRows: document.querySelectorAll('.doc-row').length,
      qaTurns: document.querySelectorAll('.qa-turn').length,
      qaEmpty: Boolean(document.querySelector('.qa-empty')),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      excerptRows: document.querySelectorAll('.excerpt-row').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
    }))()`);
    assert(
      emptyB.docRows === 0 && emptyB.qaTurns === 0 && emptyB.qaEmpty && emptyB.draft === '' && emptyB.excerptRows === 0 && emptyB.checked === 0,
      `R1-1：第二本新学习本出现内容串入（${JSON.stringify(emptyB)}）`,
    );

    await importViaUi(fileB, sameDocName);
    const docStateB = await evaluate(`(() => ({
      docRows: document.querySelectorAll('.doc-row').length,
      titles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
      scope: (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim(),
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
    }))()`);
    assert(
      docStateB.docRows === 1 &&
        docStateB.titles[0] === sameDocName &&
        docStateB.checked === 1 &&
        docStateB.scope.includes('已勾选 1 / 1 份'),
      `R1-1：同名临时资料乙导入或勾选状态不正确（${JSON.stringify(docStateB)}）`,
    );
    await openDoc(sameDocName);
    const readerB1 = await evaluate(`document.querySelector('.reader-blocks')?.textContent ?? ''`);
    assert(
      readerB1.includes(digitsB) && !readerB1.includes(digitsA),
      'R1-1：同名临时资料乙阅读器正文数字不正确或混入甲资料',
    );

    await switchToNotebook(renameA);
    await waitFor(
      '切回学习本甲后资料回读',
      async () =>
        await evaluate(`document.querySelectorAll('.doc-row').length === 1 &&
          document.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(sameDocName)} &&
          document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length === 1`),
      15000,
    );
    await openDoc(sameDocName);
    const readerA2 = await evaluate(`document.querySelector('.reader-blocks')?.textContent ?? ''`);
    assert(
      readerA2.includes(digitsA) && !readerA2.includes(digitsB),
      'R1-1：来回切换后学习本甲同名资料内容串本',
    );

    await switchToNotebook(defaultName);
    await waitFor(
      '切回默认本后草稿恢复',
      async () =>
        await evaluate(
          `document.querySelector('.qa-textarea')?.value === ${JSON.stringify(defaultDraft)}`,
        ),
      8000,
    );
    await waitFor(
      '默认本文本选区恢复',
      async () =>
        await evaluate(
          `(window.getSelection()?.toString() ?? '').includes(${JSON.stringify(selectedSeedText)})`,
        ),
      8000,
    );
    await waitFor(
      '默认本滚动锚点恢复',
      async () => {
        const top = await evaluate(
          `document.querySelector('.center-panel .qa-scroll')?.scrollTop ?? -1`,
        );
        return Math.abs(top - defaultScroll) <= 2;
      },
      8000,
    );
    await settledColumns();
    const restoredDefault = await evaluate(`(() => ({
      name: (document.querySelector('.nb-current-name')?.textContent ?? '').trim(),
      pos: (document.querySelector('.nb-current-pos')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      activeTab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      tabs: Array.from(document.querySelectorAll('.tab-main')).map((el) => el.textContent.trim()),
      qaTurns: document.querySelectorAll('.qa-turn').length,
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      docCount: document.querySelectorAll('.doc-row').length,
      docTitles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
      left: Number(document.querySelector('.resizer[aria-label="调整左栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
      right: Number(document.querySelector('.resizer[aria-label="调整右栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
      leftPx: Math.round(document.querySelector('.left-panel')?.getBoundingClientRect().width ?? 0),
      rightPx: Math.round(document.querySelector('.right-panel')?.getBoundingClientRect().width ?? 0),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      selection: window.getSelection()?.toString() ?? '',
      scrollTop: document.querySelector('.center-panel .qa-scroll')?.scrollTop ?? -1,
      excerptRows: document.querySelectorAll('.excerpt-row').length,
    }))()`);
    assert(
      restoredDefault.name === defaultName &&
        restoredDefault.pos.includes('第 1 / 3 本'),
      `R1-1：切回默认本后顶栏不正确（${JSON.stringify(restoredDefault)}）`,
    );
    assert(
      restoredDefault.activeTab.includes('问答') &&
        restoredDefault.tabs.join('|') === defaultBaseline.tabs.join('|') &&
        restoredDefault.qaTurns === defaultBaseline.qaTurns,
      `R1-1：切回默认本后标签、活动项或问答记录未恢复（${JSON.stringify(restoredDefault)}）`,
    );
    assert(
      restoredDefault.draft === defaultDraft,
      'R1-1：切回默认本后问答草稿未恢复',
    );
    assert(
      restoredDefault.selection.includes(selectedSeedText),
      'R1-1：切回默认本后文本选区未恢复',
    );
    assert(
      Math.abs(restoredDefault.scrollTop - defaultScroll) <= 2,
      `R1-1：切回默认本后滚动锚点未恢复（${restoredDefault.scrollTop} vs ${defaultScroll}）`,
    );
    assert(
      restoredDefault.left === defaultBaseline.left &&
        restoredDefault.right === defaultBaseline.right &&
        Math.abs(restoredDefault.leftPx - defaultBaseline.leftPx) <= 2 &&
        Math.abs(restoredDefault.rightPx - defaultBaseline.rightPx) <= 2,
      `R1-1：切回默认本后左右宽度未恢复（${JSON.stringify(restoredDefault)} vs ${JSON.stringify(defaultBaseline)}）`,
    );
    assert(
      restoredDefault.checked === defaultBaseline.checked &&
        restoredDefault.docCount === defaultBaseline.docCount &&
        !restoredDefault.docTitles.includes(sameDocName) &&
        restoredDefault.excerptRows === defaultBaseline.excerptRows,
      `R1-1：切回默认本后勾选、资料或摘录被串改（${JSON.stringify(restoredDefault)}）`,
    );

    await createNotebookViaUi(nameC);
    await createHandwrittenNote();
    await waitFor('待删测试本生成一篇笔记', async () =>
      await evaluate(`Boolean(document.querySelector('.note-title'))`),
    );

    const openDeleteConfirmFor = async (name) => {
      await openNotebookMenu();
      const clicked = await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.nb-row')).find(
          (item) => (item.querySelector('.nb-row-name')?.textContent ?? '').trim() === ${JSON.stringify(name)},
        );
        const btn = row && Array.from(row.querySelectorAll('button')).find(
          (el) => el.textContent.trim() === '删除',
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `R1-1：未找到《${name}》的删除入口`);
      await waitFor('删除影响确认框出现', async () =>
        await evaluate(`Boolean(document.querySelector('.nb-confirm'))`),
      );
      await waitFor('删除影响统计加载完成', async () =>
        await evaluate(`Boolean(document.querySelector('.nb-confirm-impact'))`),
      );
    };

    await openDeleteConfirmFor(nameC);
    const confirmInfo = await evaluate(`(() => ({
      title: (document.querySelector('.nb-confirm .t-section')?.textContent ?? '').trim(),
      impact: (document.querySelector('.nb-confirm-impact')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      meta: Array.from(document.querySelectorAll('.nb-confirm .t-meta'))
        .map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim())
        .join(' '),
      buttons: Array.from(document.querySelectorAll('.nb-confirm button')).map((el) => el.textContent.trim()),
    }))()`);
    assert(
      confirmInfo.title.includes(`删除学习本《${nameC}》`) &&
        confirmInfo.impact.includes('0 份资料') &&
        confirmInfo.impact.includes('1 篇笔记') &&
        confirmInfo.impact.includes('1 项产物') &&
        confirmInfo.meta.includes('删除后不可恢复') &&
        confirmInfo.meta.includes('默认学习本受保护，不可删除'),
      `R1-1：删除影响确认信息不完整（${JSON.stringify(confirmInfo)}）`,
    );
    const cancelDelete = await evaluate(`(() => {
      const btn = document.querySelector('.nb-confirm-cancel');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(cancelDelete, 'R1-1：删除确认框缺少取消按钮');
    await waitFor('取消删除后确认框关闭', async () =>
      await evaluate(`!document.querySelector('.nb-confirm')`),
    );
    const afterCancelTop = await readTopNotebook();
    assert(afterCancelTop.name === nameC, 'R1-1：取消删除后学习本被错误切换');
    await openNotebookMenu();
    const menuAfterCancel = await readMenu();
    assert(
      menuAfterCancel.rows.some((row) => row.name === nameC),
      'R1-1：取消删除后临时学习本被错误删除',
    );

    await openDeleteConfirmFor(nameC);
    const confirmDelete = await evaluate(`(() => {
      const btn = document.querySelector('.nb-confirm-ok');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(confirmDelete, 'R1-1：删除确认框缺少确认删除按钮');
    await waitFor(
      '确认删除临时本并回退默认本',
      async () => {
        const top = await readTopNotebook();
        return top.name === defaultName && !top.switching;
      },
      20000,
    );
    await openNotebookMenu();
    const menuAfterDelete = await readMenu();
    assert(
      !menuAfterDelete.rows.some((row) => row.name === nameC),
      'R1-1：确认删除后临时学习本仍在列表中',
    );
    assert(
      menuAfterDelete.rows.some(
        (row) =>
          row.name === defaultName && row.protectedText === '不可删除' && !row.hasDelete,
      ),
      'R1-1：删除后默认学习本保护状态异常',
    );
    assert(
      menuAfterDelete.rows.some((row) => row.name === renameA) &&
        menuAfterDelete.rows.some((row) => row.name === nameB),
      'R1-1：删除临时本误伤其他学习本',
    );
    const topAfterDelete = await readTopNotebook();
    assert(
      topAfterDelete.name === defaultName && topAfterDelete.pos.includes('第 1 / 3 本'),
      `R1-1：删除后回退位置不正确（${JSON.stringify(topAfterDelete)}）`,
    );
    await closeNotebookMenu();

    await switchToNotebook(nameB);
    await waitFor(
      '刷新前学习本乙资料列表就绪',
      async () =>
        await evaluate(`document.querySelectorAll('.doc-row').length === 1 &&
          document.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(sameDocName)}`),
      15000,
    );
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      '刷新后恢复到学习本乙',
      async () => {
        const ready = await evaluate(`Boolean(document.querySelector('.app') && document.querySelector('.nb-trigger'))`);
        if (!ready) return false;
        const top = await readTopNotebook();
        return top.name === nameB && !top.switching;
      },
      30000,
    );
    await waitFor(
      '刷新后学习本乙资料回读',
      async () =>
        await evaluate(`document.querySelectorAll('.doc-row').length === 1 &&
          document.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(sameDocName)} &&
          document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length === 1`),
      15000,
    );
    await openDoc(sameDocName);
    const readerB2 = await evaluate(`document.querySelector('.reader-blocks')?.textContent ?? ''`);
    assert(
      readerB2.includes(digitsB) && !readerB2.includes(digitsA),
      'R1-1：刷新后学习本乙同名资料内容不正确或混入甲资料',
    );
    await switchToNotebook(renameA);
    await waitFor(
      '刷新后学习本甲资料回读',
      async () =>
        await evaluate(`document.querySelectorAll('.doc-row').length === 1 &&
          document.querySelector('.doc-title')?.textContent.trim() === ${JSON.stringify(sameDocName)} &&
          document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length === 1`),
      15000,
    );
    await openDoc(sameDocName);
    const readerA3 = await evaluate(`document.querySelector('.reader-blocks')?.textContent ?? ''`);
    assert(
      readerA3.includes(digitsA) && !readerA3.includes(digitsB),
      'R1-1：刷新后学习本甲同名资料内容不正确或混入乙资料',
    );
    await switchToNotebook(defaultName);
    await waitFor(
      '刷新后切回默认本选区恢复',
      async () =>
        await evaluate(
          `(window.getSelection()?.toString() ?? '').includes(${JSON.stringify(selectedSeedText)})`,
        ),
      8000,
    );
    await waitFor(
      '刷新后切回默认本草稿与宽度恢复',
      async () => {
        const state = await evaluate(`(() => ({
          draft: document.querySelector('.qa-textarea')?.value ?? '',
          left: Number(document.querySelector('.resizer[aria-label="调整左栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
          right: Number(document.querySelector('.resizer[aria-label="调整右栏宽度"]')?.getAttribute('aria-valuenow') ?? 0),
          docCount: document.querySelectorAll('.doc-row').length,
        }))()`);
        return (
          state.draft === defaultDraft &&
          state.left === defaultBaseline.left &&
          state.right === defaultBaseline.right &&
          state.docCount === defaultBaseline.docCount
        );
      },
      12000,
    );
    const defaultAfterRefresh = await evaluate(`(() => ({
      name: (document.querySelector('.nb-current-name')?.textContent ?? '').trim(),
      pos: (document.querySelector('.nb-current-pos')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      activeTab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      checked: document.querySelectorAll('.doc-row .checkbox-hit[aria-checked="true"]').length,
      docCount: document.querySelectorAll('.doc-row').length,
      docTitles: Array.from(document.querySelectorAll('.doc-title')).map((el) => el.textContent.trim()),
      excerptRows: document.querySelectorAll('.excerpt-row').length,
      selection: window.getSelection()?.toString() ?? '',
    }))()`);
    assert(
      defaultAfterRefresh.name === defaultName &&
        defaultAfterRefresh.pos.includes('第 1 / 3 本') &&
        defaultAfterRefresh.activeTab.includes('问答') &&
        defaultAfterRefresh.draft === defaultDraft &&
        defaultAfterRefresh.checked === defaultBaseline.checked &&
        defaultAfterRefresh.docCount === defaultBaseline.docCount &&
        !defaultAfterRefresh.docTitles.includes(sameDocName) &&
        defaultAfterRefresh.excerptRows === defaultBaseline.excerptRows &&
        defaultAfterRefresh.selection.includes(selectedSeedText),
      `R1-1：刷新后默认本状态或隔离异常（${JSON.stringify(defaultAfterRefresh)}）`,
    );
    await openNotebookMenu();
    const menuAfterRefresh = await readMenu();
    assert(
      menuAfterRefresh.rows.some((row) => row.name === defaultName && row.protectedText === '不可删除') &&
        menuAfterRefresh.rows.some((row) => row.name === renameA) &&
        menuAfterRefresh.rows.some((row) => row.name === nameB) &&
        !menuAfterRefresh.rows.some((row) => row.name === nameC),
      `R1-1：刷新后学习本列表不正确（${JSON.stringify(menuAfterRefresh.rows)}）`,
    );
    await closeNotebookMenu();

    // —— R1-2：工作台、五标签共存、分隔条与抽屉 ——
    const setViewport = async (width, height = 1000) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await sleep(240);
    };
    const readTabLabels = async () =>
      await evaluate(`Array.from(document.querySelectorAll('.tabbar .tab')).map((el) => ({
        label: (el.querySelector('.tab-main')?.textContent ?? '').trim(),
        active: el.classList.contains('is-active'),
        pinned: Boolean(el.querySelector('.tab-pin')),
      }))`);
    const clickTab = async (label) => {
      const ok = await evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('.tabbar .tab')).find(
          (el) => (el.querySelector('.tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)},
        );
        if (!tab) {
          const select = document.querySelector('[data-all-tabs]');
          const option = select && Array.from(select.options).find(o=>o.textContent === ${JSON.stringify(label)});
          if (!option) return false;
          select.value = option.value;
          select.dispatchEvent(new Event('change',{bubbles:true}));
          return true;
        }
        const btn = tab.querySelector('.tab-main');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(ok, `R1-2：未找到标签「${label}」`);
      await waitFor(
        `切换到标签「${label}」`,
        async () =>
          await evaluate(
            `(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)}`,
          ),
      );
    };
    const realClickTab = async (label) => {
      const pos = await evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('.tabbar .tab')).find(
          (el) => (el.querySelector('.tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)},
        );
        const r = tab?.querySelector('.tab-main')?.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      assert(pos, `R1-2：无法定位标签「${label}」的可点击区域`);
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pos.x,
        y: pos.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pos.x,
        y: pos.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await waitFor(
        `真实点击切换到标签「${label}」`,
        async () =>
          await evaluate(
            `(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)}`,
          ),
      );
    };
    const openTabMenu = async (label) => {
      const already = await evaluate(`Boolean(document.querySelector('.tab-menu'))`);
      if (already) {
        await evaluate(
          `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
        );
        await waitFor('关闭旧标签菜单', async () =>
          await evaluate(`!document.querySelector('.tab-menu')`),
        );
      }
      const ok = await evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('.tabbar .tab')).find(
          (el) => (el.querySelector('.tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)},
        );
        if (!tab) return false;
        tab.querySelector('.tab-main')?.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
        return true;
      })()`);
      assert(ok, `R1-2：未找到标签「${label}」的操作按钮`);
      await waitFor(`标签「${label}」菜单打开`, async () =>
        await evaluate(`Boolean(document.querySelector('.tab-menu'))`),
      );
    };
    const readTabMenu = async () =>
      await evaluate(`Array.from(document.querySelectorAll('.tab-menu .menu-item')).map((el) => ({
        text: (el.textContent ?? '').trim(),
        disabled: Boolean(el.disabled),
        title: el.getAttribute('title') ?? '',
      }))`);
    const closeTabMenu = async () => {
      await evaluate(
        `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
      );
      await waitFor('标签菜单关闭', async () =>
        await evaluate(`!document.querySelector('.tab-menu')`),
      );
    };
    const clickTabMenuItem = async (label, itemText) => {
      const ok = await evaluate(`(() => {
        const item = Array.from(document.querySelectorAll('.tab-menu .menu-item')).find(
          (el) => (el.textContent ?? '').trim() === ${JSON.stringify(itemText)},
        );
        if (!item || item.disabled) return false;
        item.click();
        return true;
      })()`);
      assert(ok, `R1-2：标签「${label}」菜单项「${itemText}」不存在或不可用`);
      await waitFor('标签菜单关闭', async () =>
        await evaluate(`!document.querySelector('.tab-menu')`),
      );
      await sleep(120);
    };

    await setViewport(1440, 1000);
    const initialTabs = await readTabLabels();
    assert(
      initialTabs.map((t) => t.label).join('|') === '问答|笔记',
      `R1-2：旧标签顺序未保留（${JSON.stringify(initialTabs)}）`,
    );
    const openTool = async (label) => {
      if (label === '对照表') {
        await evaluate(`(() => {
          const details = document.querySelector('[data-experiments]');
          if (!details.open) details.querySelector('summary').click();
          details.querySelector('[data-experiment="compare"]').click();
        })()`);
        return;
      }
      const ok = await evaluate(`(() => {
        const cell = Array.from(document.querySelectorAll('.six-cell')).find(
          (el) => (el.querySelector('.six-label')?.textContent ?? '').trim() === ${JSON.stringify(label)},
        );
        if (!cell) return false;
        cell.click();
        return true;
      })()`);
      assert(ok, `R1-2：未找到四格研习室的「${label}」`);
    };
    await openTool('知识图谱');
    await waitFor('首次打开图谱', async () => (await readTabLabels()).some(t=>t.label==='图谱'));
    await openTool('复习提纲');
    await waitFor('复习提纲标签出现', async () =>
      (await readTabLabels()).some((t) => t.label === '复习提纲'),
    );
    await openTool('对照表');
    await waitFor('对照表标签出现', async () =>
      (await readTabLabels()).some((t) => t.label === '对照表'),
    );
    const fiveLabels = ['问答', '笔记', '图谱', '复习提纲', '对照表'];
    const fiveTabs = await readTabLabels();
    assert(
      fiveTabs.map((t) => t.label).join('|') === fiveLabels.join('|') &&
        fiveTabs.length === 5 &&
        (await evaluate(`document.querySelectorAll('.six-cell').length`)) === 4,
      `R1-2：五标签共存或四格状态异常（${JSON.stringify(fiveTabs)}）`,
    );

    // 1) 五个标签逐个固定、解固定、固定禁关
    for (const label of fiveLabels) {
      await openTabMenu(label);
      let items = await readTabMenu();
      const pos=(await readTabLabels()).findIndex(t=>t.label===label);
      assert(
        items.some((i) => i.text === '固定标签' && !i.disabled) &&
          items.some((i) => i.text === '左移') === (pos>0) &&
          items.some((i) => i.text === '右移') === (pos<fiveLabels.length-1),
        `R1-2：标签「${label}」菜单缺少固定或左右移项（${JSON.stringify(items)}）`,
      );
      await clickTabMenuItem(label, '固定标签');
      await waitFor(`标签「${label}」固定生效`, async () => {
        const tabs = await readTabLabels();
        const target = tabs.find((t) => t.label === label);
        if (!target || !target.pinned) return false;
        const idx = tabs.findIndex((t) => t.label === label);
        const firstUnpinned = tabs.findIndex((t) => !t.pinned);
        return firstUnpinned === -1 || idx < firstUnpinned;
      });

      await openTabMenu(label);
      items = await readTabMenu();
      const pinnedClose = items.find((i) => i.text.startsWith('关闭'));
      assert(!pinnedClose && items.some(i=>i.text==='取消固定'), '固定时不可关闭且须能取消固定');
      await sleep(100);
      const stillThere = await readTabLabels();
      assert(
        stillThere.some((t) => t.label === label && t.pinned) && stillThere.length === 5,
        `R1-2：固定标签「${label}」被关闭`,
      );
      await clickTabMenuItem(label, '取消固定');
      await waitFor(`标签「${label}」解固定生效`, async () => {
        const target = (await readTabLabels()).find((t) => t.label === label);
        return Boolean(target && !target.pinned);
      });
      await openTabMenu(label);
      items = await readTabMenu();
      assert(
        items.some((i) => i.text === '关闭' && !i.disabled),
        `R1-2：标签「${label}」解固定后关闭仍不可用（${JSON.stringify(items)}）`,
      );
      await closeTabMenu();
    }

    // 2) 五个标签逐个关闭并恢复
    for (const label of fiveLabels) {
      await openTabMenu(label);
      await clickTabMenuItem(label, '关闭');
      await waitFor(`标签「${label}」关闭`, async () => {
        const tabs = await readTabLabels();
        return tabs.length === 4 && !tabs.some((t) => t.label === label);
      });
      await evaluate("document.querySelector('[data-top-more]').click()");
      await waitFor('恢复按钮出现', async () =>
        await evaluate(`Boolean(document.querySelector('.restore-btn'))`),
      );
      const restoredClick = await evaluate(`(() => {
        const btn = document.querySelector('.restore-btn');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(restoredClick, `R1-2：恢复标签「${label}」时未找到恢复按钮`);
      await waitFor(`标签「${label}」恢复`, async () => {
        const tabs = await readTabLabels();
        const target = tabs.find((t) => t.label === label);
        return tabs.length === 5 && Boolean(target && target.active && !target.pinned);
      });
      await sleep(100);
    }
    await evaluate("document.querySelector('[data-top-more]').click()");
    await waitFor('检查恢复菜单',async()=>await evaluate("!!document.querySelector('.top-menu')"));
    assert(
      !(await evaluate(`Boolean(document.querySelector('.restore-btn'))`)),
      'R1-2：全部标签恢复后仍显示恢复按钮',
    );

    await evaluate("document.querySelector('[data-top-more]').click()");
    // 3) 左右移：首尾禁用，逐个标签交换位置并复原
    let currentOrder = (await readTabLabels()).map((t) => t.label);
    await openTabMenu(currentOrder[0]);
    let edgeItems = await readTabMenu();
    assert(
      !edgeItems.some((i) => i.text === '左移'),
      `R1-2：最左标签左移未禁用（${JSON.stringify(edgeItems)}）`,
    );
    await closeTabMenu();
    await openTabMenu(currentOrder[currentOrder.length - 1]);
    edgeItems = await readTabMenu();
    assert(
      !edgeItems.some((i) => i.text === '右移'),
      `R1-2：最右标签右移未禁用（${JSON.stringify(edgeItems)}）`,
    );
    await closeTabMenu();
    for (const label of fiveLabels) {
      const beforeMove = (await readTabLabels()).map((t) => t.label);
      const idx = beforeMove.indexOf(label);
      const dir = idx < beforeMove.length - 1 ? '右移' : '左移';
      const opposite = dir === '右移' ? '左移' : '右移';
      const targetIdx = dir === '右移' ? idx + 1 : idx - 1;
      const expected = beforeMove.slice();
      expected[idx] = beforeMove[targetIdx];
      expected[targetIdx] = label;
      await openTabMenu(label);
      const items = await readTabMenu();
      assert(
        items.find((i) => i.text === dir && !i.disabled),
        `R1-2：标签「${label}」${dir}不可用（${JSON.stringify(items)}）`,
      );
      await clickTabMenuItem(label, dir);
      await waitFor(`标签「${label}」${dir}生效`, async () =>
        (await readTabLabels()).map((t) => t.label).join('|') === expected.join('|'),
      );
      await openTabMenu(label);
      await clickTabMenuItem(label, opposite);
      await waitFor(`标签「${label}」${opposite}复原`, async () =>
        (await readTabLabels()).map((t) => t.label).join('|') === beforeMove.join('|'),
      );
    }

    // 4) 切回问答：面光标、草稿、范围选区与滚动锚点都不丢
    await setViewport(1440, 620);
    await clickTab('问答');
    await waitFor('问答输入框就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );
    const r12Draft = `R1-2草稿-${nonce}`;
    const r12DraftFilled = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(r12Draft)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    assert(r12DraftFilled, 'R1-2：问答草稿未能输入');
    await waitFor('问答草稿进入输入框', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(r12Draft)}`),
    );
    const caretPos = 5;
    const caretReady = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      if (!el) return false;
      el.focus();
      el.setSelectionRange(${caretPos}, ${caretPos});
      return document.activeElement === el && el.selectionStart === ${caretPos};
    })()`);
    assert(caretReady, 'R1-2：无法在问答输入框建立光标');
    await sleep(260);
    await realClickTab('笔记');
    await waitFor('离开问答标签', async () =>
      await evaluate(`!document.querySelector('.qa-textarea')`),
    );
    await realClickTab('问答');
    await waitFor('切回问答输入框', async () =>
      await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );
    await sleep(260);
    const qaBack1 = await evaluate(`(() => {
      const el = document.querySelector('.qa-textarea');
      return {
        value: el?.value ?? '',
        start: el?.selectionStart ?? -1,
        end: el?.selectionEnd ?? -1,
        focused: document.activeElement === el,
      };
    })()`);
    assert(
      qaBack1.value === r12Draft && qaBack1.start === caretPos && qaBack1.end === caretPos,
      `R1-2：切回问答后草稿或光标位置丢失（${JSON.stringify(qaBack1)}）`,
    );
    assert(qaBack1.focused, 'R1-2：切回问答后输入框焦点丢失');

    const qaSelInfo = await evaluate(`(() => {
      const ta = document.querySelector('.qa-textarea');
      if (ta) ta.blur();
      const scroller = document.querySelector('.center-panel .qa-scroll');
      if (!scroller) return { error: '缺少问答滚动容器' };
      const max = scroller.scrollHeight - scroller.clientHeight;
      const target = max >= 80 ? Math.min(140, max) : Math.max(0, max);
      scroller.scrollTop = target;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      const el = document.querySelector('.qa-turn .qa-local-text') || document.querySelector('.qa-turn .qa-q-text');
      if (!el) return { error: '缺少问答正文' };
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      if (!node || !node.textContent) return { error: '正文缺少文本节点' };
      const raw = node.textContent;
      let start = 0;
      while (start < raw.length && /\\s/.test(raw[start])) start++;
      let end = start;
      while (end < raw.length && end - start < 16 && !/\\s/.test(raw[end])) end++;
      const text = raw.slice(start, end).trim();
      if (text.length < 4) return { error: '选区文本过短' };
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const sel = window.getSelection();
      if (!sel) return { error: '无法建立选区' };
      sel.removeAllRanges();
      sel.addRange(range);
      scroller.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return { text, scrollTop: scroller.scrollTop, max };
    })()`);
    assert(!qaSelInfo.error, `R1-2：无法建立问答选区（${qaSelInfo.error}）`);
    assert(
      qaSelInfo.scrollTop >= 80 && qaSelInfo.max >= 80,
      `R1-2：问答长内容滚动锚点不足（${JSON.stringify(qaSelInfo)}）`,
    );
    await sleep(260);
    await realClickTab('笔记');
    await waitFor('离开问答选区', async () =>
      await evaluate(`!document.querySelector('.qa-textarea')`),
    );
    await realClickTab('问答');
    await waitFor('切回问答选区恢复', async () =>
      await evaluate(
        `(window.getSelection()?.toString() ?? '').includes(${JSON.stringify(qaSelInfo.text)})`,
      ),
      5000,
    );
    const qaBack2 = await evaluate(`(() => ({
      selection: window.getSelection()?.toString() ?? '',
      scrollTop: document.querySelector('.center-panel .qa-scroll')?.scrollTop ?? -1,
      draft: document.querySelector('.qa-textarea')?.value ?? '',
    }))()`);
    assert(
      qaBack2.selection.includes(qaSelInfo.text) &&
        Math.abs(qaBack2.scrollTop - qaSelInfo.scrollTop) <= 2 &&
        qaBack2.draft === r12Draft,
      `R1-2：切回问答后范围选区、滚动或草稿丢失（${JSON.stringify({ qaBack2, qaSelInfo })}）`,
    );

    // 5) 长文问答：提问区保持可用，左右两侧静止
    const longBefore = await evaluate(`(() => {
      const input = document.querySelector('.qa-inputbar');
      const scroller = document.querySelector('.center-panel .qa-scroll');
      const left = document.querySelector('.left-panel');
      const right = document.querySelector('.right-panel');
      if (!input || !scroller || !left || !right) return null;
      const ir = input.getBoundingClientRect();
      const lr = left.getBoundingClientRect();
      const rr = right.getBoundingClientRect();
      return {
        input: { top: Math.round(ir.top), bottom: Math.round(ir.bottom), height: Math.round(ir.height) },
        left: { left: Math.round(lr.left), top: Math.round(lr.top), width: Math.round(lr.width) },
        right: { left: Math.round(rr.left), top: Math.round(rr.top), width: Math.round(rr.width) },
        leftScroll: document.querySelector('.left-panel .doc-list')?.scrollTop ?? 0,
        rightScroll: document.querySelector('.right-panel .right-scroll')?.scrollTop ?? 0,
        max: scroller.scrollHeight - scroller.clientHeight,
      };
    })()`);
    assert(longBefore, 'R1-2：长文场景缺失问答输入区或两侧面板');
    const longAfter = await evaluate(`(() => {
      const input = document.querySelector('.qa-inputbar');
      const scroller = document.querySelector('.center-panel .qa-scroll');
      const left = document.querySelector('.left-panel');
      const right = document.querySelector('.right-panel');
      if (!input || !scroller || !left || !right) return null;
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      const ir = input.getBoundingClientRect();
      const lr = left.getBoundingClientRect();
      const rr = right.getBoundingClientRect();
      return {
        input: { top: Math.round(ir.top), bottom: Math.round(ir.bottom), height: Math.round(ir.height) },
        left: { left: Math.round(lr.left), top: Math.round(lr.top), width: Math.round(lr.width) },
        right: { left: Math.round(rr.left), top: Math.round(rr.top), width: Math.round(rr.width) },
        leftScroll: document.querySelector('.left-panel .doc-list')?.scrollTop ?? 0,
        rightScroll: document.querySelector('.right-panel .right-scroll')?.scrollTop ?? 0,
        scrollTop: scroller.scrollTop,
        inputInViewport: ir.top >= 0 && ir.bottom <= window.innerHeight + 1,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        overflowY: document.documentElement.scrollHeight - window.innerHeight,
      };
    })()`);
    assert(longAfter, 'R1-2：长文滚动后无法读取布局');
    assert(
      longAfter.scrollTop > 0 &&
        longAfter.inputInViewport &&
        longAfter.input.top === longBefore.input.top &&
        longAfter.input.bottom === longBefore.input.bottom,
      `R1-2：长文滚动后提问区不可用或发生移位（${JSON.stringify({ longBefore, longAfter })}）`,
    );
    assert(
      JSON.stringify(longAfter.left) === JSON.stringify(longBefore.left) &&
        JSON.stringify(longAfter.right) === JSON.stringify(longBefore.right) &&
        longAfter.leftScroll === longBefore.leftScroll &&
        longAfter.rightScroll === longBefore.rightScroll,
      `R1-2：长文滚动时左右两侧未保持静止（${JSON.stringify({ longBefore, longAfter })}）`,
    );
    assert(
      longAfter.overflowX <= 0 && longAfter.overflowY <= 0,
      `R1-2：长文场景整页出现滚动条（${JSON.stringify(longAfter)}）`,
    );
    const longDraft = `${r12Draft}-长文可用`;
    const inputUsable = await evaluate(`(() => {
      const ta = document.querySelector('.qa-textarea');
      if (!ta) return false;
      ta.focus({ preventScroll: true });
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(longDraft)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return document.activeElement === ta;
    })()`);
    assert(inputUsable, 'R1-2：长文滚动后提问输入框无法聚焦输入');
    await waitFor(
      '长文提问区可写入草稿',
      async () =>
        await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(longDraft)}`),
    );
    const sendUsable = await evaluate(
      `Boolean(document.querySelector('.qa-send') && !document.querySelector('.qa-send').disabled)`,
    );
    assert(sendUsable, 'R1-2：长文滚动后提问按钮不可用');

    // 6) 左右分隔条：方向键 12px、拖拽、双击恢复、桌面中栏 ≥ 480px
    const readResizers = async () =>
      await evaluate(`(() => {
        const left = Array.from(document.querySelectorAll('.resizer')).find(
          (x) => x.getAttribute('aria-label') === '调整左栏宽度',
        );
        const right = Array.from(document.querySelectorAll('.resizer')).find(
          (x) => x.getAttribute('aria-label') === '调整右栏宽度',
        );
        return {
          left: left ? Number(left.getAttribute('aria-valuenow')) : null,
          right: right ? Number(right.getAttribute('aria-valuenow')) : null,
          center: Math.round(document.querySelector('.center-panel')?.getBoundingClientRect().width ?? 0),
        };
      })()`);
    const dblClickResizer = async (label) => {
      const ok = await evaluate(`(() => {
        const el = Array.from(document.querySelectorAll('.resizer')).find(
          (x) => x.getAttribute('aria-label') === ${JSON.stringify(label)},
        );
        if (!el) return false;
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        return true;
      })()`);
      assert(ok, `R1-2：未找到分隔条「${label}」`);
    };
    const pressResizerKey = async (label, key) => {
      const ok = await evaluate(`(() => {
        const el = Array.from(document.querySelectorAll('.resizer')).find(
          (x) => x.getAttribute('aria-label') === ${JSON.stringify(label)},
        );
        if (!el) return false;
        el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }));
        return true;
      })()`);
      assert(ok, `R1-2：未找到分隔条「${label}」`);
      await sleep(120);
    };
    const dragResizer = async (label, deltaX) => {
      const ok = await evaluate(`(() => {
        const el = Array.from(document.querySelectorAll('.resizer')).find(
          (x) => x.getAttribute('aria-label') === ${JSON.stringify(label)},
        );
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, clientX: x, clientY: y, button: 0 }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, clientX: x + ${deltaX}, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: x + ${deltaX}, clientY: y }));
        return true;
      })()`);
      assert(ok, `R1-2：未找到分隔条「${label}」`);
      await sleep(160);
    };

    await setViewport(1440, 1000);
    await dblClickResizer('调整左栏宽度');
    await dblClickResizer('调整右栏宽度');
    await waitFor('1440 宽度双击恢复默认', async () => {
      const r = await readResizers();
      return r.left === 264 && r.right === 320;
    });
    await pressResizerKey('调整左栏宽度', 'ArrowRight');
    await waitFor('左栏方向键 +12', async () => (await readResizers()).left === 276);
    await pressResizerKey('调整左栏宽度', 'ArrowRight');
    await waitFor('左栏方向键再次 +12', async () => (await readResizers()).left === 288);
    await pressResizerKey('调整左栏宽度', 'ArrowLeft');
    await waitFor('左栏方向键 -12', async () => (await readResizers()).left === 276);
    await pressResizerKey('调整左栏宽度', 'ArrowLeft');
    await waitFor('左栏方向键回到默认', async () => (await readResizers()).left === 264);
    await pressResizerKey('调整右栏宽度', 'ArrowLeft');
    await waitFor('右栏方向键 +12', async () => (await readResizers()).right === 332);
    await pressResizerKey('调整右栏宽度', 'ArrowLeft');
    await waitFor('右栏方向键再次 +12', async () => (await readResizers()).right === 344);
    await pressResizerKey('调整右栏宽度', 'ArrowRight');
    await waitFor('右栏方向键 -12', async () => (await readResizers()).right === 332);
    await pressResizerKey('调整右栏宽度', 'ArrowRight');
    await waitFor('右栏方向键回到默认', async () => (await readResizers()).right === 320);

    await dragResizer('调整左栏宽度', 40);
    await waitFor('拖拽左栏 +40px', async () => (await readResizers()).left === 304);
    await dragResizer('调整右栏宽度', -50);
    await waitFor('拖拽右栏 +50px', async () => (await readResizers()).right === 370);
    await dblClickResizer('调整左栏宽度');
    await dblClickResizer('调整右栏宽度');
    await waitFor('拖拽后双击恢复默认', async () => {
      const r = await readResizers();
      return r.left === 264 && r.right === 320;
    });

    await setViewport(1150, 900);
    await waitFor('1150 三栏就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.workspace-three .right-panel'))`),
    );
    const r1150Default = await readResizers();
    assert(
      r1150Default.left === 264 && r1150Default.right === 320 && r1150Default.center >= 480,
      `R1-2：1150 宽度默认三栏布局不正确（${JSON.stringify(r1150Default)}）`,
    );
    await dragResizer('调整左栏宽度', 500);
    await dragResizer('调整右栏宽度', -500);
    const r1150Extreme = await readResizers();
    assert(
      r1150Extreme.center >= 480 &&
        (await evaluate(`document.documentElement.scrollWidth - window.innerWidth <= 0`)),
      `R1-2：1150 宽度拖拽到极限后中栏小于 480px 或出现横向滚动（${JSON.stringify(r1150Extreme)}）`,
    );
    await pressResizerKey('调整左栏宽度', 'ArrowRight');
    await pressResizerKey('调整右栏宽度', 'ArrowLeft');
    const r1150AfterKeys = await readResizers();
    assert(
      r1150AfterKeys.center >= 480,
      `R1-2：1150 宽度方向键调整突破中栏下限（${JSON.stringify(r1150AfterKeys)}）`,
    );
    await dblClickResizer('调整左栏宽度');
    await dblClickResizer('调整右栏宽度');
    await waitFor('1150 宽度双击恢复默认', async () => {
      const r = await readResizers();
      return r.left === 264 && r.right === 320 && r.center >= 480;
    });

    // 7) 断点两侧：1150/1149 右抽屉；870/869 互斥双抽屉
    const readWorkbenchDom = async () =>
      await evaluate(`(() => {
        const ws = document.querySelector('.workspace');
        const panelButtons = Array.from(document.querySelectorAll('[data-panel]')).map(
          (el) => el.getAttribute('aria-label') || (el.textContent ?? '').trim(),
        );
        const drawer = document.querySelector('.drawer');
        return {
          cls: ws?.className ?? '',
          staticLeft: document.querySelectorAll('.workspace > .left-panel').length,
          staticRight: document.querySelectorAll('.workspace > .right-panel').length,
          staticResizers: document.querySelectorAll('.workspace > .resizer').length,
          panelButtons,
          drawer: drawer ? drawer.className : null,
          drawerRole: drawer?.getAttribute('role') ?? null,
          drawerModal: drawer?.getAttribute('aria-modal') ?? null,
          drawerLeftPanel: Boolean(document.querySelector('.drawer-left .left-panel')),
          drawerRightPanel: Boolean(document.querySelector('.drawer-right .right-panel')),
          drawerSixCells: document.querySelectorAll('.drawer .six-cell').length,
          sixCells: document.querySelectorAll('.six-cell').length,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);
    const clickPanelButton = async (ariaLabel) => {
      const ok = await evaluate(`(() => {
        const btn = document.querySelector('button[data-panel][aria-label=${JSON.stringify(ariaLabel)}]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(ok, `R1-2：未找到面板入口「${ariaLabel}」`);
      await sleep(200);
    };
    const closeDrawerByScrim = async () => {
      const ok = await evaluate(`(() => {
        const scrim = document.querySelector('.drawer-scrim');
        if (!scrim) return false;
        scrim.click();
        return true;
      })()`);
      assert(ok, 'R1-2：未找到抽屉遮罩');
      await waitFor('抽屉遮罩关闭', async () =>
        await evaluate(`!document.querySelector('.drawer-layer')`),
      );
    };

    const at1150 = await readWorkbenchDom();
    assert(
      at1150.cls.includes('workspace-three') &&
        at1150.staticLeft === 1 &&
        at1150.staticRight === 1 &&
        at1150.staticResizers === 2 &&
        at1150.sixCells === 4 &&
        !at1150.panelButtons.some((t) => t.includes('打开复习面板') || t.includes('打开资料面板')) &&
        at1150.overflowX <= 0,
      `R1-2：1150 断点三栏状态异常（${JSON.stringify(at1150)}）`,
    );

    await setViewport(1149, 900);
    await waitFor('1149 两栏就绪', async () =>
      (await readWorkbenchDom()).cls.includes('workspace-two'),
    );
    const at1149 = await readWorkbenchDom();
    assert(
      at1149.staticLeft === 1 &&
        at1149.staticRight === 0 &&
        at1149.staticResizers === 1 &&
        at1149.panelButtons.some((t) => t.includes('打开复习面板')) &&
        !at1149.panelButtons.some((t) => t.includes('打开资料面板')) &&
        at1149.sixCells === 0 &&
        at1149.overflowX <= 0,
      `R1-2：1149 断点右栏未收为抽屉（${JSON.stringify(at1149)}）`,
    );
    await clickPanelButton('打开复习面板');
    await waitFor('1149 右抽屉打开', async () => {
      const d = await readWorkbenchDom();
      return Boolean(d.drawerRightPanel && !d.drawerLeftPanel);
    });
    const drawer1149 = await readWorkbenchDom();
    assert(
      drawer1149.drawer?.includes('drawer-right') &&
        drawer1149.drawerRole === 'dialog' &&
        drawer1149.drawerModal === 'true' &&
        drawer1149.drawerSixCells === 4 &&
        drawer1149.staticLeft === 1 &&
        drawer1149.staticRight === 0 &&
        drawer1149.overflowX <= 0,
      `R1-2：1149 右抽屉内容或几何异常（${JSON.stringify(drawer1149)}）`,
    );
    await evaluate(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    await waitFor('1149 右抽屉 Esc 关闭', async () =>
      await evaluate(`!document.querySelector('.drawer-layer')`),
    );
    await clickPanelButton('打开复习面板');
    await waitFor('1149 右抽屉再次打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-right .right-panel'))`),
    );
    await setViewport(1150, 900);
    await waitFor('跨回 1150 时右抽屉收起并恢复三栏', async () => {
      const d = await readWorkbenchDom();
      return d.cls.includes('workspace-three') && d.drawer === null && d.staticRight === 1;
    });

    await setViewport(870, 900);
    await waitFor('870 两栏就绪', async () =>
      (await readWorkbenchDom()).cls.includes('workspace-two'),
    );
    const at870 = await readWorkbenchDom();
    assert(
      at870.staticLeft === 1 &&
        at870.staticRight === 0 &&
        at870.staticResizers === 1 &&
        at870.panelButtons.some((t) => t.includes('打开复习面板')) &&
        !at870.panelButtons.some((t) => t.includes('打开资料面板')) &&
        at870.overflowX <= 0,
      `R1-2：870 断点布局异常（${JSON.stringify(at870)}）`,
    );
    await clickPanelButton('打开复习面板');
    await waitFor('870 右抽屉打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-right .right-panel'))`),
    );
    const drawer870 = await readWorkbenchDom();
    assert(
      drawer870.drawerSixCells === 4 &&
        drawer870.staticLeft === 1 &&
        !drawer870.drawerLeftPanel &&
        drawer870.overflowX <= 0,
      `R1-2：870 右抽屉内容异常（${JSON.stringify(drawer870)}）`,
    );
    await closeDrawerByScrim();

    await setViewport(869, 900);
    await waitFor('869 单栏就绪', async () =>
      (await readWorkbenchDom()).cls.includes('workspace-one'),
    );
    const at869 = await readWorkbenchDom();
    assert(
      at869.staticLeft === 0 &&
        at869.staticRight === 0 &&
        at869.staticResizers === 0 &&
        at869.panelButtons.some((t) => t.includes('打开资料面板')) &&
        at869.panelButtons.some((t) => t.includes('打开复习面板')) &&
        at869.overflowX <= 0,
      `R1-2：869 断点单栏双抽屉入口异常（${JSON.stringify(at869)}）`,
    );
    await clickPanelButton('打开资料面板');
    await waitFor('869 左抽屉打开', async () => {
      const d = await readWorkbenchDom();
      return d.drawerLeftPanel && !d.drawerRightPanel;
    });
    const leftDrawer869 = await readWorkbenchDom();
    assert(
      leftDrawer869.drawer?.includes('drawer-left') &&
        leftDrawer869.staticLeft === 0 &&
        !leftDrawer869.drawerRightPanel,
      `R1-2：869 左抽屉状态异常（${JSON.stringify(leftDrawer869)}）`,
    );
    // 互斥：再触发右侧入口时左侧抽屉必须让位，仅保留一个抽屉
    const directSwitch = await evaluate(`(() => {
      const btn = document.querySelector('button[data-panel][aria-label="打开复习面板"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(directSwitch, 'R1-2：869 缺少打开研习室按钮');
    await waitFor('869 左右抽屉互斥切换', async () => {
      const d = await readWorkbenchDom();
      return d.drawerRightPanel && !d.drawerLeftPanel;
    });
    const rightDrawer869 = await readWorkbenchDom();
    assert(
      rightDrawer869.drawer?.includes('drawer-right') &&
        rightDrawer869.drawerSixCells === 4 &&
        !rightDrawer869.drawerLeftPanel &&
        rightDrawer869.overflowX <= 0,
      `R1-2：869 右抽屉未与左抽屉互斥（${JSON.stringify(rightDrawer869)}）`,
    );
    await closeDrawerByScrim();
    // 跨回 870：左抽屉收起并恢复静态左栏
    await clickPanelButton('打开资料面板');
    await waitFor('869 左抽屉再次打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-left .left-panel'))`),
    );
    await setViewport(870, 900);
    await waitFor('跨回 870 时左抽屉收起并恢复左栏', async () => {
      const d = await readWorkbenchDom();
      return d.cls.includes('workspace-two') && d.drawer === null && d.staticLeft === 1;
    });

    // 8) 窄屏长标签：从全部页签切换，活动项可见且标签带不横滚
    await setViewport(1440, 1000);
    await clickTab('对照表');
    const wideOrder = (await readTabLabels()).map(t => t.label);
    await setViewport(390, 760);
    const readTabBarLayout = async () =>
      await evaluate(`(() => {
        const bar = document.querySelector('.tabbar');
        const active = document.querySelector('.tab.is-active');
        if (!bar || !active) return null;
        const br = bar.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        return {
          scrollLeft: bar.scrollLeft,
          scrollWidth: bar.scrollWidth,
          clientWidth: bar.clientWidth,
          activeText: (active.querySelector('.tab-main')?.textContent ?? '').trim(),
          visible: ar.left >= br.left - 0.5 && ar.right <= br.right + 0.5,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);
    await waitFor('窄屏当前标签滚入可视区', async () => {
      const info = await readTabBarLayout();
      return Boolean(info && info.visible && info.activeText === '对照表');
    });
    const narrowActive = await readTabBarLayout();
    assert(
      narrowActive.scrollWidth <= narrowActive.clientWidth + 1 &&
        narrowActive.visible && narrowActive.scrollLeft === 0 && narrowActive.overflowX <= 0,
      'R1-2：窄屏长标签不能横滚或超出可用区域',
    );
    const pickerLabels = () => evaluate(`Array.from(document.querySelectorAll('[data-all-tabs] option:not(:disabled)'),o=>o.textContent)`);
    const narrowOrder = await pickerLabels();
    assert(wideOrder.length >= 5 && narrowOrder.join('|') === wideOrder.join('|'), '页签选择器必须完整保留桌面顺序');
    const switchViaPicker = async label => {
      const ok = await evaluate(`(() => {
        const select = document.querySelector('[data-all-tabs]');
        const option = Array.from(select.options).find(o => o.textContent === ${JSON.stringify(label)});
        if (!option || select.offsetWidth < 44 || select.offsetHeight < 44) return false;
        select.focus();
        select.value = option.value;
        select.dispatchEvent(new Event('change', {bubbles:true}));
        return true;
      })()`);
      assert(ok, '无法选择打开的页签 ' + label);
      await waitFor('切换后活动项完整可见', async () => {
        const info = await readTabBarLayout();
        return Boolean(info && info.visible && info.activeText === label && info.scrollLeft === 0 &&
          info.scrollWidth <= info.clientWidth + 1 && info.overflowX <= 0);
      });
    };
    await switchViaPicker('问答');
    await switchViaPicker('对照表');
    const narrowIdx = narrowOrder.indexOf('对照表');
    const narrowDir = narrowIdx > 0 ? '左移' : '右移';
    const narrowOpp = narrowDir === '左移' ? '右移' : '左移';
    await openTabMenu('对照表');
    await clickTabMenuItem('对照表', narrowDir);
    assert((await pickerLabels()).indexOf('对照表') !== narrowIdx, '手机移位应更新全部页签顺序');
    await waitFor('窄屏移动当前标签后仍保持可见', async () => {
      const info = await readTabBarLayout();
      return Boolean(info && info.visible && info.activeText === '对照表');
    });
    await openTabMenu('对照表');
    await clickTabMenuItem('对照表', narrowOpp);
    assert((await pickerLabels()).join('|') === wideOrder.join('|'), '手机移位可逆');
    await waitFor('窄屏移动复原后仍保持可见', async () => {
      const info = await readTabBarLayout();
      return Boolean(info && info.visible && info.activeText === '对照表');
    });
    await setViewport(1440, 1000);
    await waitFor('回到桌面宽度当前标签可见', async () => {
      const info = await readTabBarLayout();
      return Boolean(info && info.visible && info.activeText === '对照表');
    });

    // —— R1-3：只用键盘也能操作 ——
    const r13CodeMap = {
      k: 'KeyK', j: 'KeyJ', q: 'KeyQ', m: 'KeyM', e: 'KeyE', n: 'KeyN', t: 'KeyT',
      '1': 'Digit1', '2': 'Digit2', '3': 'Digit3', '/': 'Slash',
      Escape: 'Escape', Enter: 'Enter', Tab: 'Tab', ArrowDown: 'ArrowDown', ArrowUp: 'ArrowUp',
    };
    const r13VkMap = {
      k: 75, j: 74, q: 81, m: 77, e: 69, n: 78, t: 84,
      '1': 49, '2': 50, '3': 51, '/': 191,
      Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38,
    };
    const r13Press = async (key, opts = {}) => {
      const modifiers =
        opts.modifiers ??
        ((opts.alt ? 1 : 0) |
          (opts.ctrl ? 2 : 0) |
          (opts.meta ? 4 : 0) |
          (opts.shift ? 8 : 0));
      const lk = key.length === 1 ? key.toLowerCase() : key;
      const code = opts.code ?? r13CodeMap[lk] ?? r13CodeMap[key] ?? key;
      const vk =
        opts.vk ??
        r13VkMap[lk] ??
        r13VkMap[key] ??
        (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
      const base = {
        key,
        code,
        modifiers,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      };
      if (opts.text) {
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          ...base,
          text: opts.text,
          unmodifiedText: opts.text,
        });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      } else {
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      }
      await sleep(opts.wait ?? 100);
    };
    const r13SetValue = async (selector, value) => {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(ok, `R1-3：未找到输入元素 ${selector}`);
    };
    const r13ActiveTab = async () =>
      await evaluate(`(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim()`);
    const r13PaletteRows = async () =>
      await evaluate(`Array.from(document.querySelectorAll('.palette-row')).map((el) => ({
        group: (el.querySelector('.palette-group')?.textContent ?? '').trim(),
        title: (el.querySelector('.palette-title')?.textContent ?? '').trim(),
      }))`);
    const r13PaletteHas = async (group, fragment) =>
      (await r13PaletteRows()).some(
        (r) => r.group === group && (!fragment || r.title.includes(fragment)),
      );
    const r13OpenPalette = async () => {
      await r13Press('k', { ctrl: true });
      await waitFor('R1-3 命令面板打开', async () =>
        await evaluate(`Boolean(document.querySelector('.palette-overlay .palette-input'))`),
      );
      await sleep(80);
    };
    const r13ClosePalette = async () => {
      await r13Press('Escape');
      await waitFor('R1-3 命令面板关闭', async () =>
        await evaluate(`!document.querySelector('.palette-overlay')`),
      );
    };

    // 1) Ctrl+K 搜索资料/笔记/命令/最近项 + IME Enter 保护 + Esc 归焦
    await r13Press('q', { alt: true });
    await waitFor('R1-3 Alt+Q 切到问答', async () => (await r13ActiveTab()) === '问答');
    const r13DocTitle = (await evaluate(
      `(document.querySelector('.left-panel .doc-title')?.textContent ?? '').trim()`,
    )).trim();
    assert(r13DocTitle.length > 0, 'R1-3：左侧缺少可搜索资料');
    const r13FocusReady = await evaluate(`(() => {
      const ta = document.querySelector('.qa-textarea');
      if (!ta) return false;
      ta.focus();
      return document.activeElement === ta;
    })()`);
    assert(r13FocusReady, 'R1-3：无法聚焦问答输入框');
    await r13OpenPalette();
    assert(
      await evaluate(`document.activeElement?.classList.contains('palette-input')`),
      'R1-3：命令面板打开后未聚焦搜索输入框',
    );
    await r13SetValue('.palette-input', r13DocTitle.slice(0, 8));
    await waitFor('面板搜到本内资料', async () => await r13PaletteHas('资料', r13DocTitle.slice(0, 2)));
    await r13SetValue('.palette-input', '双主题只变颜色');
    await waitFor('面板搜到换主题命令', async () => await r13PaletteHas('外观', '主题'));
    await r13ClosePalette();
    await waitFor('Esc 关闭面板后归焦到原输入框', async () =>
      await evaluate(`document.activeElement?.classList.contains('qa-textarea')`),
    );

    // 在笔记里新建一条可搜索笔记，并验证编辑中 / 不抢单键
    await r13Press('e', { alt: true });
    await waitFor('R1-3 Alt+E 切到笔记', async () => (await r13ActiveTab()) === '笔记');
    const r13NoteTitle = `R1-3可搜笔记-${nonce}`;
    const r13NoteBody = `中文组词保护正文-${nonce}`;
    const r13HasNote = await evaluate(`Boolean(document.querySelector('.note-title'))`);
    if (!r13HasNote) {
      const created = await evaluate(`(() => {
        const btn = document.querySelector('.notes-page .note-list .btn');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(created, 'R1-3：笔记空态缺少新建按钮');
      await waitFor('R1-3 新建笔记出现', async () =>
        await evaluate(`Boolean(document.querySelector('.note-title'))`),
      );
    }
    await r13SetValue('.note-title', r13NoteTitle);
    await waitFor('R1-3 笔记标题写入', async () =>
      await evaluate(`document.querySelector('.note-title')?.value === ${JSON.stringify(r13NoteTitle)}`),
    );
    if (await evaluate("!!document.querySelector('.read-note')")) {
      await evaluate("document.querySelector('.read-note').click()");
      await waitFor('进入笔记编辑态',async()=>evaluate("!!document.querySelector('.note-body:not([hidden])')"));
    }
    await r13SetValue('.note-body', r13NoteBody);
    await waitFor('R1-3 笔记正文写入', async () =>
      await evaluate(`document.querySelector('.note-body')?.value === ${JSON.stringify(r13NoteBody)}`),
    );
    // 编辑中按 /：只应输入斜杠，不得切走标签
    const editFocus = await evaluate(`(() => {
      const el = document.querySelector('.note-body');
      if (!el) return false;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      return document.activeElement === el;
    })()`);
    assert(editFocus, 'R1-3：无法聚焦笔记正文');
    await r13Press('/', { text: '/', wait: 150 });
    const afterEditSlash = await evaluate(`(() => ({
      tab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      value: document.querySelector('.note-body')?.value ?? '',
    }))()`);
    assert(
      afterEditSlash.tab === '笔记' && afterEditSlash.value === `${r13NoteBody}/`,
      `R1-3：编辑中按 / 被单键快捷键抢走（${JSON.stringify(afterEditSlash)}）`,
    );
    if (await evaluate("!!document.querySelector('.read-note')")) {
      await evaluate("document.querySelector('.read-note').click()");
      await waitFor('进入笔记编辑态',async()=>evaluate("!!document.querySelector('.note-body:not([hidden])')"));
    }
    await r13SetValue('.note-body', r13NoteBody);
    await waitFor('R1-3 笔记正文复位', async () =>
      await evaluate(`document.querySelector('.note-body')?.value === ${JSON.stringify(r13NoteBody)}`),
    );
    await evaluate(`document.activeElement?.blur()`);
    await r13OpenPalette();
    await r13SetValue('.palette-input', r13NoteTitle);
    await waitFor('面板搜到本内笔记', async () => await r13PaletteHas('笔记', r13NoteTitle));
    await r13SetValue('.palette-input', '中文组词保护正文');
    await waitFor('面板按笔记正文也能搜到', async () => await r13PaletteHas('笔记', r13NoteTitle));
    const r13ArtifactTitle = (await evaluate(
      `(document.querySelector('.right-panel .artifact-title')?.textContent ?? '').trim()`,
    )).trim();
    assert(r13ArtifactTitle.length > 0, 'R1-3：右栏最近产物为空，无法验证最近项搜索');
    await r13SetValue('.palette-input', r13ArtifactTitle.slice(0, 6));
    await waitFor('面板搜到最近项', async () => await r13PaletteHas('最近项', r13ArtifactTitle.slice(0, 2)));
    const r13PaletteThemeBeforeIme = await evaluate(
      `document.documentElement.getAttribute('data-theme')`,
    );
    await r13SetValue('.palette-input', '双主题只变颜色');
    await waitFor('面板筛选换主题命令', async () => await r13PaletteHas('外观', '主题'));
    await evaluate(`(() => {
      const input = document.querySelector('.palette-input');
      if (!input) return false;
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(180);
    assert(
      await evaluate(`Boolean(document.querySelector('.palette-overlay'))`),
      'R1-3：命令面板中文组词中的 Enter 误执行了命令',
    );
    assert(
      (await evaluate(`document.documentElement.getAttribute('data-theme')`)) ===
        r13PaletteThemeBeforeIme,
      'R1-3：命令面板中文组词中的 Enter 误切换了主题',
    );
    await evaluate(`document.querySelector('.palette-input')?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))`);
    await r13Press('Enter', { wait: 200 });
    await waitFor('面板组合结束后 Enter 执行命令', async () =>
      await evaluate(`!document.querySelector('.palette-overlay')`),
    );
    await waitFor('换主题命令生效', async () =>
      (await evaluate(`document.documentElement.getAttribute('data-theme')`)) !==
      r13PaletteThemeBeforeIme,
    );
    // 面板上下选择与 Esc 关闭
    await r13OpenPalette();
    await r13SetValue('.palette-input', '打开');
    await waitFor('面板筛选多条结果', async () => (await r13PaletteRows()).length >= 2);
    const r13FirstSelected = await evaluate(
      `document.querySelector('.palette-row.is-selected .palette-title')?.textContent ?? ''`,
    );
    await r13Press('ArrowDown');
    const r13SecondSelected = await evaluate(
      `document.querySelector('.palette-row.is-selected .palette-title')?.textContent ?? ''`,
    );
    assert(
      r13SecondSelected && r13SecondSelected !== r13FirstSelected,
      'R1-3：命令面板方向键未切换当前选中项',
    );
    await r13Press('ArrowUp');
    await r13ClosePalette();

    // 2) Alt+1/2/3 切左右栏与中间专注
    await evaluate(`document.activeElement?.blur()`);
    const r13ReadPanels = async () =>
      await evaluate(`(() => ({
        left: document.querySelectorAll('.workspace > .left-panel').length,
        right: document.querySelectorAll('.workspace > .right-panel').length,
        resizers: document.querySelectorAll('.workspace > .resizer').length,
        center: Math.round(document.querySelector('.center-panel')?.getBoundingClientRect().width ?? 0),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      }))()`);
    const r13PanelBase = await r13ReadPanels();
    assert(
      r13PanelBase.left === 1 && r13PanelBase.right === 1 && r13PanelBase.resizers === 2,
      `R1-3：面板快捷键测试前不是默认三栏（${JSON.stringify(r13PanelBase)}）`,
    );
    await r13Press('1', { alt: true });
    await waitFor('Alt+1 收起左栏', async () => (await r13ReadPanels()).left === 0);
    const r13LeftHidden = await r13ReadPanels();
    assert(
      r13LeftHidden.right === 1 && r13LeftHidden.center > r13PanelBase.center,
      `R1-3：Alt+1 收起左栏后几何异常（${JSON.stringify(r13LeftHidden)}）`,
    );
    await r13Press('1', { alt: true });
    await waitFor('Alt+1 恢复左栏', async () => (await r13ReadPanels()).left === 1);
    await r13Press('3', { alt: true });
    await waitFor('Alt+3 收起右栏', async () => (await r13ReadPanels()).right === 0);
    const r13RightHidden = await r13ReadPanels();
    assert(
      r13RightHidden.left === 1 && r13RightHidden.center > r13PanelBase.center,
      `R1-3：Alt+3 收起右栏后几何异常（${JSON.stringify(r13RightHidden)}）`,
    );
    await r13Press('3', { alt: true });
    await waitFor('Alt+3 恢复右栏', async () => (await r13ReadPanels()).right === 1);
    await r13Press('2', { alt: true });
    await waitFor('Alt+2 中间专注', async () => {
      const p = await r13ReadPanels();
      return p.left === 0 && p.right === 0 && p.resizers === 0;
    });
    const r13FocusMode = await r13ReadPanels();
    assert(
      r13FocusMode.center > r13PanelBase.center,
      `R1-3：Alt+2 中间专注后中栏未扩展（${JSON.stringify(r13FocusMode)}）`,
    );
    await r13Press('2', { alt: true });
    await waitFor('Alt+2 退出专注恢复三栏', async () => {
      const p = await r13ReadPanels();
      return p.left === 1 && p.right === 1 && p.resizers === 2;
    });

    // 3) Alt+Q/M/E 切标签、Alt+N 新问题、/ 聚焦、Enter 发送 / Shift+Enter 换行 / 提问 IME
    await r13Press('m', { alt: true });
    await waitFor('Alt+M 切图谱', async () => (await r13ActiveTab()) === '图谱');
    await r13Press('e', { alt: true });
    await waitFor('Alt+E 切笔记', async () => (await r13ActiveTab()) === '笔记');
    await r13Press('q', { alt: true });
    await waitFor('Alt+Q 切问答', async () => (await r13ActiveTab()) === '问答');
    const r13QuickDraft = `R1-3保留草稿-${nonce}`;
    await r13SetValue('.qa-textarea', r13QuickDraft);
    await waitFor('R1-3 预置问答草稿', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(r13QuickDraft)}`),
    );
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('n', { alt: true, wait: 160 });
    await waitFor('Alt+N 新问题清空草稿并聚焦', async () =>
      await evaluate(
        `document.querySelector('.qa-textarea')?.value === '' && document.activeElement?.classList.contains('qa-textarea')`,
      ),
    );
    // / 聚焦：从其他标签按 / 回到问答并保留草稿
    await r13SetValue('.qa-textarea', r13QuickDraft);
    await waitFor('R1-3 草稿再次写入', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(r13QuickDraft)}`),
    );
    await r13Press('e', { alt: true });
    await waitFor('切到笔记后准备 / 聚焦', async () => (await r13ActiveTab()) === '笔记');
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('/', { text: '/', wait: 180 });
    await waitFor('/ 聚焦回问答输入框', async () =>
      await evaluate(
        `(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim() === '问答' && document.activeElement?.classList.contains('qa-textarea')`,
      ),
    );
    assert(
      (await evaluate(`document.querySelector('.qa-textarea')?.value`)) === r13QuickDraft,
      'R1-3：/ 聚焦时改动了问答草稿或插入了斜杠',
    );

    // Shift+Enter 换行不发送
    const r13TurnsBeforeShift = await evaluate(`document.querySelectorAll('.qa-turn').length`);
    await r13SetValue('.qa-textarea', '第一行');
    await waitFor('R1-3 输入第一行', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === '第一行'`),
    );
    await evaluate(`document.querySelector('.qa-textarea')?.focus()`);
    await r13Press('Enter', { shift: true, text: '\r', wait: 160 });
    const r13ShiftResult = await evaluate(`(() => ({
      value: document.querySelector('.qa-textarea')?.value ?? '',
      turns: document.querySelectorAll('.qa-turn').length,
    }))()`);
    assert(
      r13ShiftResult.value.includes('\n') &&
        r13ShiftResult.turns === r13TurnsBeforeShift,
      `R1-3：Shift+Enter 未换行或误发送（${JSON.stringify(r13ShiftResult)}）`,
    );

    // 提问中文组词 Enter 不发送，组合结束后 Enter 发送
    const r13ImeQuestion = `中文组词提问${nonce.slice(-4)}`;
    await r13SetValue('.qa-textarea', r13ImeQuestion);
    await waitFor('R1-3 输入组词问题', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(r13ImeQuestion)}`),
    );
    await evaluate(`document.querySelector('.qa-textarea')?.focus()`);
    const r13TurnsBeforeIme = await evaluate(`document.querySelectorAll('.qa-turn').length`);
    await evaluate(`(() => {
      const ta = document.querySelector('.qa-textarea');
      if (!ta) return false;
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(200);
    assert(
      (await evaluate(`document.querySelectorAll('.qa-turn').length`)) === r13TurnsBeforeIme &&
        (await evaluate(`document.querySelector('.qa-textarea')?.value`)) === r13ImeQuestion,
      'R1-3：提问中文组词中的 Enter 误发送了问题',
    );
    await evaluate(`document.querySelector('.qa-textarea')?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))`);
    await r13Press('Enter', { wait: 120 });
    await waitFor('组合结束后 Enter 发送提问', async () =>
      (await evaluate(`document.querySelectorAll('.qa-turn').length`)) > r13TurnsBeforeIme,
      15000,
    );
    await waitFor('发送后草稿清空', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ''`),
    );

    // 4) Esc 逐层退回并归焦：标签菜单、原文阅读器、右抽屉+阅读器叠层
    const r13TabMoreFocus = await evaluate(`(() => {
      const more = document.querySelector('.tabbar .tab.is-active .tab-main');
      if (!more) return false;
      more.focus();
      more.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
      return document.activeElement === more;
    })()`);
    assert(r13TabMoreFocus, 'R1-3：无法打开活动标签菜单');
    await waitFor('R1-3 标签菜单打开', async () =>
      await evaluate(`Boolean(document.querySelector('.tab-menu'))`),
    );
    await r13Press('Escape', { wait: 120 });
    await waitFor('Esc 关闭标签菜单并归焦到更多按钮', async () =>
      await evaluate(
        `!document.querySelector('.tab-menu') && document.activeElement?.classList.contains('tab-main')`,
      ),
    );

    const r13DocId = await evaluate(`(() => {
      const btn = document.querySelector('.left-panel .doc-title');
      if (!btn) return '';
      btn.focus();
      const id = btn.dataset.docId ?? '';
      btn.click();
      return id;
    })()`);
    assert(r13DocId, 'R1-3：无法打开原文阅读器');
    await waitFor('R1-3 原文阅读器打开', async () =>
      await evaluate(`Boolean(document.querySelector('.left-panel .reader-scroll'))`),
    );
    await r13Press('Escape', { wait: 160 });
    await waitFor('Esc 退出阅读器回到列表并归焦文档', async () =>
      await evaluate(`(() => {
        const list = document.querySelector('.left-panel .doc-list');
        const active = document.activeElement;
        return Boolean(
          list &&
            active?.classList.contains('doc-title') &&
            active.dataset.docId === ${JSON.stringify(r13DocId)}
        );
      })()`),
    );

    await setViewport(1000, 900);
    await waitFor('R1-3 两栏就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.workspace-two .left-panel'))`),
    );
    const r13DocId2 = await evaluate(`(() => {
      const btn = document.querySelector('.left-panel .doc-title');
      if (!btn) return '';
      btn.focus();
      const id = btn.dataset.docId ?? '';
      btn.click();
      return id;
    })()`);
    assert(r13DocId2, 'R1-3：两栏下无法打开阅读器');
    await waitFor('两栏阅读器打开', async () =>
      await evaluate(`Boolean(document.querySelector('.left-panel .reader-scroll'))`),
    );
    await r13Press('3', { alt: true });
    await waitFor('两栏 Alt+3 打开右抽屉', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-right .right-panel'))`),
    );
    await r13Press('Escape', { wait: 160 });
    await waitFor('Esc 只关闭右抽屉并归焦顶栏按钮', async () =>
      await evaluate(`(() => {
        const drawer = document.querySelector('.drawer-layer');
        const active = document.activeElement;
        return Boolean(
          !drawer &&
            document.querySelector('.left-panel .reader-scroll') &&
            active?.getAttribute('aria-label') === '打开复习面板'
        );
      })()`),
    );
    await r13Press('Escape', { wait: 160 });
    await waitFor('再按 Esc 才退出阅读器并归焦文档', async () =>
      await evaluate(`(() => {
        const list = document.querySelector('.left-panel .doc-list');
        const active = document.activeElement;
        return Boolean(
          list &&
            active?.classList.contains('doc-title') &&
            active.dataset.docId === ${JSON.stringify(r13DocId2)}
        );
      })()`),
    );
    await setViewport(1440, 1000);
    await waitFor('R1-3 回到三栏', async () =>
      await evaluate(`Boolean(document.querySelector('.workspace-three .right-panel'))`),
    );

    // 5) Alt+T 闭卷：禁止绕过隔离快捷键，Esc 只退闭卷并归焦
    await r13Press('q', { alt: true });
    await waitFor('闭卷前切回问答', async () => (await r13ActiveTab()) === '问答');
    const r13QuizDraft = `闭卷前草稿-${nonce}`;
    await r13SetValue('.qa-textarea', r13QuizDraft);
    await waitFor('闭卷前写入草稿', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ${JSON.stringify(r13QuizDraft)}`),
    );
    await evaluate(`document.querySelector('.qa-textarea')?.focus()`);
    await r13Press('t', { alt: true, wait: 220 });
    await waitFor('Alt+T 打开闭卷自测', async () =>
      await evaluate(`Boolean(document.querySelector('.quiz-curtain'))`),
    );
    const r13QuizBefore = await evaluate(`(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      tab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      left: document.querySelectorAll('.workspace > .left-panel').length,
      right: document.querySelectorAll('.workspace > .right-panel').length,
      inQuiz: Boolean(document.activeElement?.closest('.quiz-curtain')),
    }))()`);
    assert(r13QuizBefore.inQuiz, 'R1-3：闭卷打开后焦点未进入隔离幕布');
    await r13Press('k', { ctrl: true, wait: 120 });
    await r13Press('j', { alt: true, wait: 120 });
    await r13Press('m', { alt: true, wait: 120 });
    await r13Press('e', { alt: true, wait: 120 });
    await r13Press('n', { alt: true, wait: 120 });
    await r13Press('1', { alt: true, wait: 120 });
    await r13Press('2', { alt: true, wait: 120 });
    await r13Press('3', { alt: true, wait: 120 });
    await r13Press('/', { text: '/', wait: 120 });
    const r13QuizAfter = await evaluate(`(() => ({
      quizOpen: Boolean(document.querySelector('.quiz-curtain')),
      paletteOpen: Boolean(document.querySelector('.palette-overlay')),
      theme: document.documentElement.getAttribute('data-theme'),
      tab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      left: document.querySelectorAll('.workspace > .left-panel').length,
      right: document.querySelectorAll('.workspace > .right-panel').length,
      drawer: Boolean(document.querySelector('.drawer-layer')),
      inQuiz: Boolean(document.activeElement?.closest('.quiz-curtain')),
    }))()`);
    assert(
      r13QuizAfter.quizOpen &&
        !r13QuizAfter.paletteOpen &&
        !r13QuizAfter.drawer &&
        r13QuizAfter.theme === r13QuizBefore.theme &&
        r13QuizAfter.tab === r13QuizBefore.tab &&
        r13QuizAfter.draft === r13QuizBefore.draft &&
        r13QuizAfter.left === r13QuizBefore.left &&
        r13QuizAfter.right === r13QuizBefore.right &&
        r13QuizAfter.inQuiz,
      `R1-3：闭卷内快捷键绕过了隔离（${JSON.stringify({ before: r13QuizBefore, after: r13QuizAfter })}）`,
    );
    // Tab 焦点锁在幕布内：首项 Shift+Tab 回到末项，再 Tab 回到首项
    await evaluate(`(() => {
      const first = document.querySelector('.quiz-curtain .quiz-top button');
      first?.focus();
    })()`);
    const r13QuizFirstBeforeTrap = await evaluate(
      `document.activeElement === document.querySelector('.quiz-curtain .quiz-top button')`,
    );
    assert(r13QuizFirstBeforeTrap, 'R1-3：无法把焦点放到闭卷首项');
    await r13Press('Tab', { shift: true, wait: 120 });
    const r13TrapBack = await evaluate(`(() => {
      const first = document.querySelector('.quiz-curtain .quiz-top button');
      const active = document.activeElement;
      return { inQuiz: Boolean(active?.closest('.quiz-curtain')), isFirst: active === first };
    })()`);
    assert(
      r13TrapBack.inQuiz && !r13TrapBack.isFirst,
      `R1-3：闭卷 Shift+Tab 焦点逃出幕布（${JSON.stringify(r13TrapBack)}）`,
    );
    await r13Press('Tab', { wait: 120 });
    const r13TrapForward = await evaluate(`(() => {
      const first = document.querySelector('.quiz-curtain .quiz-top button');
      return { inQuiz: Boolean(document.activeElement?.closest('.quiz-curtain')), isFirst: document.activeElement === first };
    })()`);
    assert(
      r13TrapForward.inQuiz && r13TrapForward.isFirst,
      `R1-3：闭卷 Tab 焦点未循环回幕布首项（${JSON.stringify(r13TrapForward)}）`,
    );
    await r13Press('Escape', { wait: 200 });
    await waitFor('Esc 退出闭卷并归焦原输入框', async () =>
      await evaluate(
        `!document.querySelector('.quiz-curtain') && document.activeElement?.classList.contains('qa-textarea')`,
      ),
    );
    assert(
      (await evaluate(`document.querySelector('.qa-textarea')?.value`)) === r13QuizDraft,
      'R1-3：退出闭卷后原草稿丢失',
    );

    // 6) 10 次连切主题与标签，刷新后记住主题/标签/面板状态
    await evaluate(`document.activeElement?.blur()`);
    const r13ThemeBase = await evaluate(`document.documentElement.getAttribute('data-theme')`);
    let r13ThemeNow = r13ThemeBase;
    for (let i = 0; i < 10; i++) {
      const expected = r13ThemeNow === 'dark' ? 'light' : 'dark';
      await r13Press('j', { alt: true, wait: 50 });
      await waitFor(`第 ${i + 1} 次 Alt+J 切主题`, async () =>
        (await evaluate(`document.documentElement.getAttribute('data-theme')`)) === expected,
      );
      r13ThemeNow = expected;
    }
    assert(r13ThemeNow === r13ThemeBase, 'R1-3：10 次 Alt+J 后主题未回到原状态');
    await r13Press('j', { alt: true, wait: 80 });
    const r13ThemeFinal = r13ThemeBase === 'dark' ? 'light' : 'dark';
    await waitFor('额外一次 Alt+J 留下待刷新主题', async () =>
      (await evaluate(`document.documentElement.getAttribute('data-theme')`)) === r13ThemeFinal,
    );
    for (let i = 0; i < 10; i++) {
      const key = i % 2 === 0 ? 'm' : 'e';
      const expectedTab = key === 'm' ? '图谱' : '笔记';
      await r13Press(key, { alt: true, wait: 50 });
      await waitFor(`第 ${i + 1} 次连切标签`, async () => (await r13ActiveTab()) === expectedTab);
    }
    await r13Press('1', { alt: true, wait: 120 });
    await waitFor('刷新前隐藏左栏以验证记忆', async () =>
      await evaluate(`document.querySelectorAll('.workspace > .left-panel').length === 0`),
    );
    await sleep(550);
    await send('Page.reload');
    await waitFor(
      'R1-3 刷新后应用就绪',
      async () =>
        await evaluate(`Boolean(document.querySelector('.app') && document.querySelector('.tabbar'))`),
      20000,
    );
    await sleep(650);
    const r13AfterReload = await evaluate(`(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      tab: (document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim(),
      left: document.querySelectorAll('.workspace > .left-panel').length,
      right: document.querySelectorAll('.workspace > .right-panel').length,
    }))()`);
    assert(
      r13AfterReload.theme === r13ThemeFinal &&
        r13AfterReload.tab === '笔记' &&
        r13AfterReload.left === 0 &&
        r13AfterReload.right === 1,
      `R1-3：刷新后主题/标签/面板记忆丢失（${JSON.stringify({ expectedTheme: r13ThemeFinal, after: r13AfterReload })}）`,
    );
    await r13Press('1', { alt: true, wait: 140 });
    await waitFor('刷新后 Alt+1 恢复左栏', async () =>
      await evaluate(`Boolean(document.querySelector('.workspace > .left-panel .doc-row'))`),
    );

    // —— R1-4：窄屏、字色与视觉回归 ——
    const r14SetViewport = async (width, height, opts = {}) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: opts.mobile ? 2 : 1,
        mobile: !!opts.mobile,
      });
      await send('Emulation.setTouchEmulationEnabled', {
        enabled: !!opts.touch,
        maxTouchPoints: opts.touch ? 5 : 1,
      });
      await sleep(260);
    };
    const r14SetTheme = async (theme) => {
      await evaluate(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
      await sleep(260);
    };
    console.log('界面检查 · 外观与触控');
    const r14ContrastExpr = `(() => {
      const cv = document.createElement('canvas'); cv.width = 1; cv.height = 1; const ctx = cv.getContext('2d', { willReadFrequently: true });
      const rgba = (str) => {
        if (!str || str === 'transparent') return [0, 0, 0, 0];
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = str; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255];
      };
      const blend = (top, bottom) => { const a = top[3] + bottom[3] * (1 - top[3]); if (a === 0) return [0, 0, 0, 0]; return [ (top[0]*top[3] + bottom[0]*bottom[3]*(1-top[3]))/a, (top[1]*top[3] + bottom[1]*bottom[3]*(1-top[3]))/a, (top[2]*top[3] + bottom[2]*bottom[3]*(1-top[3]))/a, a ]; };
      const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126*f(c[0]) + 0.7152*f(c[1]) + 0.0722*f(c[2]); };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05); };
      const bgOf = (el) => {
        const chain = [];
        let p = el;
        while (p && p.nodeType === 1) { chain.unshift(p); p = p.parentElement; }
        let acc = [0, 0, 0, 0];
        for (const node of chain) { const cs = getComputedStyle(node); const c = rgba(cs.backgroundColor); if (c[3] > 0) acc = blend(c, acc); }
        if (acc[3] < 1) acc = blend(acc, [255, 255, 255, 1]);
        return acc;
      };
      const visible = (el) => { const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false; if (b.width <= 0 || b.height <= 0) return false; return true; };
      const issues = [];
      const seen = new Set();
      for (const el of document.querySelectorAll('body *')) {
        if (!visible(el)) continue;
        const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
        const placeholder = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? (el.getAttribute('placeholder') || '') : '';
        if (!hasText && !placeholder) continue;
        if (el.closest('[aria-hidden="true"]')) continue;
        if (el.matches('.sr-only') || el.closest('.sr-only')) continue;
        const cs = getComputedStyle(el);
        let fgStr = cs.color;
        let text = hasText ? Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').slice(0, 30) : 'placeholder:' + placeholder.slice(0, 30);
        if (!hasText && placeholder) { fgStr = getComputedStyle(el, '::placeholder').color; }
        if (!fgStr) continue;
        const bg = bgOf(el);
        let fg = rgba(fgStr);
        if (fg[3] < 1) fg = blend(fg, bg);
        const disabled = el.matches(':disabled') || !!el.closest(':disabled');
        const cr = ratio(fg, bg);
        if (cr < 4.5) {
          const key = el.className + '|' + fgStr + '|' + bg.join(',') + '|' + disabled;
          if (seen.has(key)) continue; seen.add(key);
          issues.push({ cls: String(el.className).slice(0, 50), tag: el.tagName, text, fg: fgStr, bg: 'rgb(' + bg.slice(0,3).map((x)=>Math.round(x)).join(',') + ')', ratio: +cr.toFixed(2), disabled, fs: cs.fontSize });
        }
      }
      return { theme: document.documentElement.getAttribute('data-theme'), issues, count: issues.length };
    })()`;
    const r14AssertContrast = async (label) => {
      const report = await evaluate(r14ContrastExpr);
      assert(
        report.count === 0,
        `R1-4：${label} 文字对比度不足（${JSON.stringify(report.issues.slice(0, 4))}）`,
      );
    };
    const r14CountSolidPrimary = async (rootSelector) =>
      await evaluate(`((rootSel) => {
        const cv = document.createElement('canvas'); cv.width = 1; cv.height = 1; const ctx = cv.getContext('2d', { willReadFrequently: true });
        const rgba = (str) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = str; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3]]; };
        const hex = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        const target = rgba(hex);
        const root = rootSel === 'body' ? document.body : document.querySelector(rootSel);
        if (!root) return -1;
        return Array.from(root.querySelectorAll('.btn-primary')).filter((el) => {
          const cs = getComputedStyle(el); const b = el.getBoundingClientRect();
          if (cs.display === 'none' || cs.visibility === 'hidden' || b.width <= 0 || b.height <= 0) return false;
          const c = rgba(cs.backgroundColor);
          return c[0] === target[0] && c[1] === target[1] && c[2] === target[2] && c[3] === 255;
        }).length;
      })(${JSON.stringify(rootSelector)})`);
    const r14SmallIn = async (rootSelector) =>
      await evaluate(`((rootSel) => {
        const root = document.querySelector(rootSel);
        if (!root) return null;
        const vis = (el) => { const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0 && b.width > 0 && b.height > 0; };
        const effectiveHit = (el, b) => {
          if (el.matches('.cite')) { const after = getComputedStyle(el, '::after'); if (parseFloat(after.width) >= 44 && parseFloat(after.height) >= 44) return true; }
          return b.width >= 44 && b.height >= 44;
        };
        return Array.from(root.querySelectorAll('button, a, input, textarea, select, [role="tab"], [role="checkbox"]')).filter(vis).map((el) => {
          const b = el.getBoundingClientRect();
          return { cls: String(el.className).slice(0, 32), label: (el.getAttribute('aria-label') || el.textContent.trim().slice(0, 14)), w: +b.width.toFixed(1), h: +b.height.toFixed(1), ok: effectiveHit(el, b) };
        }).filter((x) => !x.ok);
      })(${JSON.stringify(rootSelector)})`);
    const r14LayoutExpr = `(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1) }; };
      const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0 && b.width > 0 && b.height > 0; };
      const overlap = (a, b) => a && b && a.x < b.right - 0.5 && a.right > b.x + 0.5 && a.y < b.bottom - 0.5 && a.bottom > b.y + 0.5;
      const topbar = document.querySelector('.topbar');
      const brand = document.querySelector('.brand');
      const brandName = document.querySelector('.brand-mark');
      const nb = document.querySelector('.topbar .nb-trigger');
      const actionEls = Array.from(document.querySelectorAll('.top-actions button')).filter(vis);
      const actions = actionEls.map((el) => ({ label: el.getAttribute('aria-label') || '', cls: String(el.className), rect: r(el) }));
      const actionBox = actions.reduce((acc, a) => {
        if (!acc) return { x: a.rect.x, y: a.rect.y, right: a.rect.right, bottom: a.rect.bottom };
        return { x: Math.min(acc.x, a.rect.x), y: Math.min(acc.y, a.rect.y), right: Math.max(acc.right, a.rect.right), bottom: Math.max(acc.bottom, a.rect.bottom) };
      }, null);
      const brandR = r(brand), brandNameR = r(brandName), nbR = r(nb);
      const overlaps = [];
      if (overlap(brandR, nbR)) overlaps.push('brand/nb');
      if (overlap(brandR, actionBox)) overlaps.push('brand/actions');
      if (overlap(nbR, actionBox)) overlaps.push('nb/actions');
      for (let i = 0; i < actions.length; i++) for (let j = i + 1; j < actions.length; j++) if (overlap(actions[i].rect, actions[j].rect)) overlaps.push('action/' + i + '-' + j);
      const effectiveHit = (el, b) => {
        if (el.matches('.cite')) { const after = getComputedStyle(el, '::after'); if (parseFloat(after.width) >= 44 && parseFloat(after.height) >= 44) return true; }
        return b.width >= 44 && b.height >= 44;
      };
      const smallTargets = Array.from(document.querySelectorAll('button, a, input, textarea, select, [role="tab"], [role="checkbox"]')).filter(vis).map((el) => {
        const b = el.getBoundingClientRect();
        return { cls: String(el.className).slice(0, 32), label: (el.getAttribute('aria-label') || el.textContent.trim().slice(0, 10)), w: +b.width.toFixed(1), h: +b.height.toFixed(1), ok: effectiveHit(el, b) };
      }).filter((x) => !x.ok);
      const active = document.querySelector('.tab.is-active');
      const activeBar = active ? active.querySelector('.tab-main') : null;
      const activeRect = r(activeBar);
      const activeInView = !!activeRect && activeRect.x >= -0.5 && activeRect.right <= innerWidth + 0.5 && activeRect.y >= -0.5 && activeRect.bottom <= innerHeight + 0.5;
      const ta = document.querySelector('.qa-textarea');
      const sendBtn = document.querySelector('.qa-send');
      const scroll = document.querySelector('.qa-scroll');
      const inputbar = document.querySelector('.qa-inputbar');
      const taRect = r(ta), sendRect = r(sendBtn), tbRect = r(topbar);
      return {
        vw: innerWidth, vh: innerHeight, pointerCoarse: matchMedia('(pointer: coarse)').matches,
        overflowX: document.documentElement.scrollWidth - innerWidth,
        bodyOverflowX: document.body.scrollWidth - innerWidth,
        topbar: { rect: tbRect, brand: brandR, brandName: brandNameR, brandNameVisible: vis(brandName) && !document.querySelector('.topbar .brand-name'), brandNameInsideBrand: !!(brandR && brandNameR && brandNameR.x >= brandR.x - 0.5 && brandNameR.right <= brandR.right + 0.5), nb: nbR, nbVisible: vis(nb), actions, actionBox, overlaps },
        requiredLabels: {
          more: actions.some((a) => a.label === '更多选项'),
          command: actions.some((a) => a.label === '打开搜索'),
          simple: actions.length === 3 && actions.map(a=>a.label).join('/') === '打开搜索/设置/更多选项' &&
             !document.querySelector('.status-btn,.top-kbd,.brand-sub'),
          left: vis(document.querySelector('[data-panel="left"][aria-label="打开资料面板"]')),
          right: vis(document.querySelector('[data-panel="right"][aria-label="打开复习面板"]')),
        },
        actionsInView: actions.every((a) => a.rect.x >= -0.5 && a.rect.right <= innerWidth + 0.5 && a.rect.y >= -0.5 && a.rect.bottom <= tbRect.bottom + 0.5),
        minActionHeight: actions.length ? Math.min(...actions.map((a) => a.rect.h)) : 0,
        activeTabInView: activeInView,
        textarea: taRect, send: sendRect,
        qaVisible: vis(ta) && vis(sendBtn) && taRect.x >= -0.5 && taRect.right <= innerWidth + 0.5 && sendRect.right <= innerWidth + 0.5 && sendRect.bottom <= innerHeight + 0.5,
        scrollH: scroll ? scroll.clientHeight : 0, inputbar: r(inputbar), smallTargets,
      };
    })()`;

    await r14SetViewport(1440, 900);
    await send('Page.reload');
    await waitFor(
      'R1-4 刷新后应用就绪',
      async () => await evaluate(`Boolean(document.querySelector('.app') && document.querySelector('.tabbar'))`),
      20000,
    );
    await sleep(650);
    const r14ThemeWas = await evaluate(`document.documentElement.getAttribute('data-theme')`);

    // 字体与本地资源
    const r14Fonts = await evaluate(`(async () => {
      await document.fonts.ready;
      const loaded = [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, '')))];
      const resources = performance.getEntriesByType('resource').map((r) => r.name);
      const external = resources.filter((u) => { try { const p = new URL(u); return !(p.origin === location.origin || p.protocol === 'data:' || p.protocol === 'blob:'); } catch { return true; } });
      return {
        check: document.fonts.check('16px "Noto Sans SC"'),
        retired: resources.filter((url) => /noto-serif-sc|jetbrains-mono/i.test(url)),
        loaded,
        fontFiles: resources.filter((u) => /\\.(woff2?|ttf)(\\?|$)/.test(u)).length,
        external,
        body: getComputedStyle(document.body).fontFamily,
        title: getComputedStyle(document.querySelector('.topbar .nb-current-name')).fontFamily,
        digits: getComputedStyle(document.querySelector('.mono') ?? document.body).fontVariantNumeric,
      };
    })()`);
    assert(
      r14Fonts.check && r14Fonts.loaded.includes('Noto Sans SC') &&
        r14Fonts.retired.length === 0 && !r14Fonts.loaded.some((font) => /Noto Serif|JetBrains Mono/.test(font)) &&
        r14Fonts.fontFiles > 0 && r14Fonts.external.length === 0,
      `R1-4：本地黑体未正确加载或出现外部资源（${JSON.stringify(r14Fonts)}）`,
    );
    assert(
      r14Fonts.body.includes('Noto Sans SC') && r14Fonts.title === r14Fonts.body && r14Fonts.digits.includes('tabular-nums'),
      `R1-4：字体栈实际应用异常（${JSON.stringify({ body: r14Fonts.body, title: r14Fonts.title, digits: r14Fonts.digits })}）`,
    );

    // 2px 焦点环（键盘 Tab 首项 + 文本输入）
    await r14SetTheme('light');
    await r13Press('Tab', { wait: 120 });
    const r14Focus = await evaluate(`(() => {
      const el = document.activeElement;
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { tag: el.tagName, cls: String(el.className || ''), width: cs.outlineWidth, style: cs.outlineStyle, color: cs.outlineColor, offset: cs.outlineOffset };
    })()`);
    assert(
      r14Focus && r14Focus.tag === 'BUTTON' && r14Focus.width === '2px' && r14Focus.style === 'solid' &&
        r14Focus.color === 'rgb(43, 98, 208)' && (r14Focus.offset === '-2px' || r14Focus.offset === '2px'),
      `R1-4：键盘焦点未使用 2px 强调色焦点环（${JSON.stringify(r14Focus)}）`,
    );
    await clickTab('问答');
    const r14InputFocus = await evaluate(`(() => {
      const ta = document.querySelector('.qa-textarea');
      if (!ta) return null;
      ta.focus();
      const cs = getComputedStyle(ta);
      return { visible: ta.matches(':focus-visible'), width: cs.outlineWidth, style: cs.outlineStyle, color: cs.outlineColor, offset: cs.outlineOffset };
    })()`);
    assert(
      r14InputFocus && r14InputFocus.width === '2px' && r14InputFocus.style === 'solid' &&
        r14InputFocus.color === 'rgb(43, 98, 208)' && r14InputFocus.offset === '-2px',
      `R1-4：输入框焦点环异常（${JSON.stringify(r14InputFocus)}）`,
    );

    // 清空草稿：占位、禁用提问与正文实际对比度
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('n', { alt: true, wait: 160 });
    await waitFor('R1-4 问答空草稿就绪', async () =>
      await evaluate(`document.querySelector('.qa-textarea')?.value === ''`),
    );
    await r14SetTheme('light');
    await r14AssertContrast('1440 问答空草稿暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('1440 问答空草稿深墨');
    const r14DisabledSolid = await r14CountSolidPrimary('.center-panel');
    assert(r14DisabledSolid === 0, `R1-4：禁用状态主按钮仍使用实底强调色（${r14DisabledSolid}）`);
    await r14SetTheme('light');
    await r13SetValue('.qa-textarea', '测试实底主按钮数量');
    await sleep(220);
    const r14EnabledSolid = await r14CountSolidPrimary('.center-panel');
    assert(r14EnabledSolid === 1, `R1-4：问答层应有且仅有 1 个实底主按钮（${r14EnabledSolid}）`);
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('n', { alt: true, wait: 150 });

    // 命令面板：浮层对比度与单层主按钮
    await evaluate(`document.querySelector('.qa-textarea')?.focus()`);
    await r13OpenPalette();
    const r14PaletteSolid = await r14CountSolidPrimary('.palette');
    assert(r14PaletteSolid === 0, `R1-4：命令面板层不应出现实底主按钮（${r14PaletteSolid}）`);
    await r14SetTheme('light');
    await r14AssertContrast('1440 命令面板暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('1440 命令面板深墨');
    await r14SetTheme('light');
    await r13ClosePalette();

    // 笔记与闭卷浮层
    await clickTab('笔记');
    await sleep(180);
    await r14SetTheme('light');
    await r14AssertContrast('1440 笔记暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('1440 笔记深墨');
    await r14SetTheme('light');
    await clickTab('问答');
    await sleep(140);
    const r14QuizOpened = await evaluate(`(() => {
      const cells = document.querySelectorAll('.right-panel .six-cell');
      if (cells.length !== 4 || cells[0].querySelector('.six-label')?.textContent !== '闭卷自测') return false;
      cells[0].click();
      return true;
    })()`);
    assert(r14QuizOpened, 'R1-4：1440 三栏下未找到闭卷入口');
    await waitFor('R1-4 闭卷打开', async () => await evaluate(`Boolean(document.querySelector('.quiz-curtain'))`));
    await sleep(180);
    const r14QuizSolid = await r14CountSolidPrimary('.quiz-curtain');
    assert(r14QuizSolid >= 0 && r14QuizSolid <= 1, `R1-4：闭卷层实底主按钮超过 1 个（${r14QuizSolid}）`);
    await r14SetTheme('light');
    await r14AssertContrast('1440 闭卷暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('1440 闭卷深墨');
    await r14SetTheme('light');
    await r13Press('Escape', { wait: 180 });
    await waitFor('R1-4 闭卷关闭', async () => await evaluate(`!document.querySelector('.quiz-curtain')`));

    // 指定视口：无横向滚动、顶栏无重叠、核心操作不出界
    const r14Viewports = [
      [1920, 1080], [1440, 900], [1366, 768], [1280, 720], [1150, 740], [1149, 768],
      [1024, 768], [870, 700], [869, 700], [390, 844], [320, 640],
    ];
    for (const [w, h] of r14Viewports) {
      const touch = w <= 480;
      await r14SetViewport(w, h, { mobile: touch, touch });
      const info = await evaluate(r14LayoutExpr);
      assert(
        info.overflowX <= 0 && info.bodyOverflowX <= 0,
        `R1-4：${w}×${h} 出现整页横向溢出（${JSON.stringify({ overflowX: info.overflowX, bodyOverflowX: info.bodyOverflowX })}）`,
      );
      assert(
        info.topbar.overlaps.length === 0,
        `R1-4：${w}×${h} 顶栏元素重叠（${JSON.stringify({ overlaps: info.topbar.overlaps, brand: info.topbar.brand, nb: info.topbar.nb, actions: info.topbar.actionBox })}）`,
      );
      assert(
        info.topbar.brandNameVisible && info.topbar.brandNameInsideBrand,
        `R1-4：${w}×${h} 品牌图标消失或溢出（${JSON.stringify({ brand: info.topbar.brand, name: info.topbar.brandName })}）`,
      );
      assert(info.actionsInView, `R1-4：${w}×${h} 顶栏按钮超出可视区域（${JSON.stringify(info.topbar)}）`);
      assert(
        info.requiredLabels.more && info.requiredLabels.command && info.requiredLabels.simple,
        `R1-4：${w}×${h} 顶栏缺少核心按钮（${JSON.stringify(info.requiredLabels)}）`,
      );
      assert(
        info.requiredLabels.left === (w < 870) && info.requiredLabels.right === (w < 1150),
        `R1-4：${w}×${h} 抽屉入口断点不符（${JSON.stringify(info.requiredLabels)}）`,
      );
      assert(
        info.topbar.nbVisible === (w > 600),
        `R1-4：${w}×${h} 学习本切换在顶栏/左抽屉的归属不符（${info.topbar.nbVisible}）`,
      );
      await evaluate("document.querySelector('[data-top-more]').click()");
      await waitFor('外观、隐私、服务和备份按需展开', async () => evaluate(`(() => {
        const menu = document.querySelector('.top-menu');
        if (!menu) return false;
        const items = Array.from(menu.querySelectorAll('[data-service] summary,[data-privacy] summary,[data-open-backup]'));
        return items.length === 3 && items.every(item => item.getClientRects().length > 0) &&
          menu.getBoundingClientRect().right <= innerWidth && menu.getBoundingClientRect().left >= 0;
      })()`));
      await evaluate("document.querySelector('[data-top-more]').click()");
      await waitFor('收起更多选项', async () => evaluate("!document.querySelector('.top-menu')"));
      await evaluate("document.querySelector('[data-settings]').click()");
      await waitFor('外观分组', async () => evaluate(`!!document.querySelector('[data-setting="2"]')`));
      await evaluate(`document.querySelector('[data-setting="2"]').click()`);
      await waitFor('外观三键可见且单选', async () => evaluate(`(() => {
        const menu = document.querySelector('.settings[open]');
        const items = Array.from(menu.querySelectorAll('[data-appearance]'));
        return items.length === 3 && items.every(e=>e.getClientRects().length > 0) &&
          menu.querySelectorAll('[data-appearance][aria-pressed="true"]').length === 1 &&
          menu.getBoundingClientRect().right <= innerWidth && menu.getBoundingClientRect().left >= 0;
      })()`));
      await evaluate("document.querySelector('[data-settings-close]').click()");
      await waitFor('收起设置', async () => evaluate("!document.querySelector('.settings[open]')"));
      if (w <= 600) {
        const nav = await evaluate(`Array.from(document.querySelectorAll('.mobile-tabs button')).map(el => ({
          label: el.innerText, rect: [el.offsetWidth,el.offsetHeight], bottom: el.getBoundingClientRect().bottom,
        }))`);
        assert(nav.map(item=>item.label).join('/') === '资料/问答/复习' &&
          nav.every(item => Math.min(...item.rect) >= 44 && item.bottom <= h), '手机导航须有三个可触达入口');
      } else {
        assert(await evaluate("!document.querySelector('.mobile-tabs')"), '大于 600px 不应出现手机导航');
      }
      assert(info.activeTabInView, `R1-4：${w}×${h} 当前活动标签不在可视区`);
      assert(info.qaVisible, `R1-4：${w}×${h} 问答输入或发送按钮被裁切（${JSON.stringify({ textarea: info.textarea, send: info.send })}）`);
      if (touch) {
        assert(info.minActionHeight >= 44, `R1-4：${w}×${h} 顶栏触控目标高度不足 44px（${info.minActionHeight}）`);
        assert(
          info.smallTargets.length === 0,
          `R1-4：${w}×${h} 仍有小于 44×44 的触控目标（${JSON.stringify(info.smallTargets.slice(0, 6))}）`,
        );
      } else {
        assert(info.minActionHeight >= 32, `R1-4：${w}×${h} 顶栏按钮高度不足 32px（${info.minActionHeight}）`);
      }
    }

    // 844×390 横屏与 200% 缩放等效视口
    await r14SetViewport(844, 390, { mobile: true, touch: true });
    await clickTab('问答');
    await sleep(120);
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('n', { alt: true, wait: 160 });
    await waitFor('R1-4 横屏清空草稿', async () => await evaluate(`document.querySelector('.qa-textarea')?.value === ''`));
    const r14Land = await evaluate(r14LayoutExpr);
    assert(
      r14Land.overflowX <= 0 && r14Land.topbar.overlaps.length === 0 && r14Land.actionsInView &&
        r14Land.qaVisible && r14Land.inputbar.h <= 86 && r14Land.scrollH >= 190,
      `R1-4：844×390 横屏输入区挤占正文或操作出界（${JSON.stringify({ inputbar: r14Land.inputbar, scrollH: r14Land.scrollH, overflowX: r14Land.overflowX, overlaps: r14Land.topbar.overlaps })}）`,
    );
    const r14LongDraft = '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？\n'.repeat(8);
    await r13SetValue('.qa-textarea', r14LongDraft);
    await sleep(260);
    const r14LandLong = await evaluate(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1) }; };
      const sc = document.querySelector('.qa-scroll');
      const send = document.querySelector('.qa-send');
      return { scrollH: sc ? sc.clientHeight : 0, inputbar: r(document.querySelector('.qa-inputbar')), textarea: r(document.querySelector('.qa-textarea')), send: r(send), overflowX: document.documentElement.scrollWidth - innerWidth };
    })()`);
    assert(
      r14LandLong.overflowX <= 0 && r14LandLong.inputbar.h <= 104 && r14LandLong.scrollH >= 175 &&
        r14LandLong.textarea.h <= 64.5 && r14LandLong.send.bottom <= 390.5,
      `R1-4：844×390 横屏长草稿挤占正文（${JSON.stringify(r14LandLong)}）`,
    );
    await evaluate(`document.activeElement?.blur()`);
    await r13Press('n', { alt: true, wait: 150 });

    for (const [w, h] of [[960, 540], [720, 450], [640, 360]]) {
      await r14SetViewport(w, h);
      await clickTab('问答');
      await evaluate(`document.activeElement?.blur()`);
      await r13Press('n', { alt: true, wait: 150 });
      const zoomInfo = await evaluate(r14LayoutExpr);
      assert(
        zoomInfo.overflowX <= 0 && zoomInfo.bodyOverflowX <= 0 && zoomInfo.topbar.overlaps.length === 0 &&
          zoomInfo.actionsInView && zoomInfo.activeTabInView && zoomInfo.qaVisible &&
          zoomInfo.topbar.brandNameVisible && zoomInfo.minActionHeight >= 32,
        `R1-4：200% 缩放等效 ${w}×${h} 核心操作被裁切（${JSON.stringify({ overflowX: zoomInfo.overflowX, overlaps: zoomInfo.topbar.overlaps, qaVisible: zoomInfo.qaVisible, actions: zoomInfo.actionsInView, tab: zoomInfo.activeTabInView })}）`,
      );
      assert(
        zoomInfo.inputbar.h <= 100 && zoomInfo.scrollH >= 145,
        `R1-4：200% 缩放等效 ${w}×${h} 输入区过高（${JSON.stringify({ inputbar: zoomInfo.inputbar, scrollH: zoomInfo.scrollH })}）`,
      );
    }

    // 390 宽：左抽屉学习本、弹层、关闭按钮与触控热区
    await r14SetViewport(390, 844, { mobile: true, touch: true });
    await clickTab('问答');
    await clickPanelButton('打开资料面板');
    await waitFor('R1-4 390 左抽屉打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-left .left-panel'))`),
    );
    await r14SetTheme('light');
    const r14Left390 = await evaluate(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1) }; };
      const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
      const bar = document.querySelector('.left-nb-bar');
      const trigger = document.querySelector('.left-nb-bar .nb-trigger');
      const close = document.querySelector('.mobile-tabs [data-panel="qa"]');
      const page = document.querySelector('.drawer-left');
      const full = page?.offsetWidth === innerWidth && !document.querySelector('.drawer-scrim') &&
        getComputedStyle(document.querySelector('.workspace')).visibility === 'hidden';
      return { full, barVisible: vis(bar), nbName: (document.querySelector('.left-nb-bar .nb-current-name')?.textContent ?? '').trim(), nbTrigger: r(trigger), close: r(close), overflowX: document.documentElement.scrollWidth - innerWidth };
    })()`);
    assert(
      r14Left390.full && r14Left390.barVisible && r14Left390.nbName.length > 0 && r14Left390.nbTrigger.h >= 44 &&
        r14Left390.close && r14Left390.close.w >= 44 && r14Left390.close.h >= 44 && r14Left390.overflowX <= 0,
      `R1-4：390 左抽屉学习本切换或关闭入口异常（${JSON.stringify(r14Left390)}）`,
    );
    assert((await r14SmallIn('.drawer')).length === 0, 'R1-4：390 左抽屉存在小于 44×44 的触控目标');
    await r14AssertContrast('390 左抽屉暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('390 左抽屉深墨');
    await r14SetTheme('light');
    await evaluate(`document.querySelector('.left-nb-bar .nb-trigger')?.click()`);
    await waitFor('R1-4 390 学习本弹层打开', async () => await evaluate(`Boolean(document.querySelector('.nb-pop'))`));
    await sleep(220);
    const r14NbPop = await evaluate(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1) }; };
      const pop = document.querySelector('.nb-pop');
      const name = document.querySelector('.nb-pop .nb-row-name');
      const pr = r(pop);
      return { rect: pr, inView: !!pr && pr.x >= 0 && pr.right <= innerWidth && pr.y >= 0 && pr.bottom <= innerHeight, nameFits: name ? name.scrollWidth <= name.clientWidth + 1 : true, overflowX: document.documentElement.scrollWidth - innerWidth };
    })()`);
    assert(
      r14NbPop.inView && r14NbPop.nameFits && r14NbPop.overflowX <= 0,
      `R1-4：390 学习本弹层越界或名称被截断（${JSON.stringify(r14NbPop)}）`,
    );
    assert((await r14SmallIn('.nb-pop')).length === 0, 'R1-4：390 学习本弹层存在小于 44×44 的触控目标');
    await evaluate(`document.querySelector('.left-nb-bar .nb-trigger')?.click()`);
    await waitFor('R1-4 390 学习本弹层关闭', async () => await evaluate(`!document.querySelector('.nb-pop')`));
    await sleep(140);
    await evaluate(`document.querySelector('.mobile-tabs [data-panel="qa"]')?.click()`);
    await waitFor('R1-4 390 关闭左抽屉', async () => await evaluate(`!document.querySelector('.drawer-layer')`));

    await clickPanelButton('打开复习面板');
    await waitFor('R1-4 390 右抽屉打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-right .right-panel'))`),
    );
    const r14Right390 = await evaluate(`(() => {
      const b = document.querySelector('.mobile-tabs [data-panel="qa"]');
      const rect = b ? b.getBoundingClientRect() : null;
      return { has: !!b && document.querySelector('.drawer-right')?.offsetWidth === innerWidth &&
        !document.querySelector('.drawer-scrim'), w: rect?.width ?? 0, h: rect?.height ?? 0, cells: document.querySelectorAll('.drawer .six-cell').length, overflowX: document.documentElement.scrollWidth - innerWidth };
    })()`);
    assert(
      r14Right390.has && r14Right390.w >= 44 && r14Right390.h >= 44 && r14Right390.cells === 4 && r14Right390.overflowX <= 0,
      `R1-4：390 右抽屉关闭入口或四格异常（${JSON.stringify(r14Right390)}）`,
    );
    await r14SetTheme('dark');
    await r14AssertContrast('390 右抽屉深墨');
    await r14SetTheme('light');
    await evaluate(`document.querySelector('.mobile-tabs [data-panel="qa"]')?.click()`);
    await waitFor('R1-4 390 关闭右抽屉', async () => await evaluate(`!document.querySelector('.drawer-layer')`));

    // 320 宽：顶栏产品名不挨挤，左抽屉仍可切换学习本并关闭
    await r14SetViewport(320, 640, { mobile: true, touch: true });
    await clickTab('问答');
    await clickPanelButton('打开资料面板');
    await waitFor('R1-4 320 左抽屉打开', async () =>
      await evaluate(`Boolean(document.querySelector('.drawer-left .left-panel'))`),
    );
    const r14Left320 = await evaluate(`(() => {
      const b = document.querySelector('.mobile-tabs [data-panel="qa"]');
      const rect = b ? b.getBoundingClientRect() : null;
      const trigger = document.querySelector('.left-nb-bar .nb-trigger');
      const dr = document.querySelector('.drawer')?.getBoundingClientRect();
      return { barVisible: Boolean(document.querySelector('.left-nb-bar')), triggerH: trigger?.getBoundingClientRect().height ?? 0, closeW: rect?.width ?? 0, closeH: rect?.height ?? 0, drawerRight: dr?.right ?? 0, overflowX: document.documentElement.scrollWidth - innerWidth };
    })()`);
    assert(
      r14Left320.barVisible && r14Left320.triggerH >= 44 && r14Left320.closeW >= 44 && r14Left320.closeH >= 44 &&
        Math.abs(r14Left320.drawerRight - 320) <= 0.5 && r14Left320.overflowX <= 0,
      `R1-4：320 左抽屉不可用或越界（${JSON.stringify(r14Left320)}）`,
    );
    assert((await r14SmallIn('.drawer')).length === 0, 'R1-4：320 左抽屉存在小于 44×44 的触控目标');
    await r14AssertContrast('320 左抽屉暖白');
    await evaluate(`document.querySelector('.mobile-tabs [data-panel="qa"]')?.click()`);
    await waitFor('R1-4 320 关闭左抽屉', async () => await evaluate(`!document.querySelector('.drawer-layer')`));

    // 减弱动态：所有过渡与动画瞬时完成
    await r14SetViewport(1440, 900);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(140);
    const r14Reduced = await evaluate(`(() => {
      const pick = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); return { sel, t: cs.transitionDuration, a: cs.animationDuration }; };
      return ['.brand', '.top-btn', '.tab-main', '.qa-send'].map(pick).filter(Boolean);
    })()`);
    const r14DurOk = (value) => String(value).split(',').every((part) => parseFloat(part) <= 0.001);
    assert(
      r14Reduced.length >= 4 && r14Reduced.every((item) => r14DurOk(item.t) && r14DurOk(item.a)),
      `R1-4：减弱动态下仍有过渡或动画（${JSON.stringify(r14Reduced)}）`,
    );
    await send('Emulation.setEmulatedMedia', { features: [] });
    await r14SetTheme(r14ThemeWas);

    // —— R2-5：原句定位与返回 ——
    await r14SetViewport(1440, 900);
    await r14SetTheme('light');
    await send('Emulation.setEmulatedMedia', { features: [] });
    if (!(await evaluate(`Boolean(document.querySelector('.workspace > .left-panel'))`))) {
      await r13Press('1', { alt: true, wait: 160 });
      await waitFor('R2-5 恢复左栏', async () => await evaluate(`Boolean(document.querySelector('.workspace > .left-panel'))`));
    }
    if (!(await evaluate(`Boolean(document.querySelector('.workspace > .right-panel'))`))) {
      await r13Press('3', { alt: true, wait: 160 });
      await waitFor('R2-5 显示右栏研习室', async () => await evaluate(`Boolean(document.querySelector('.workspace > .right-panel'))`));
    }
    const r25CloseReaderIfOpen = async () => {
      if (await evaluate(`Boolean(document.querySelector('.reader-title'))`)) {
        await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
        await waitFor('R2-5 返回资料列表', async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`));
        await sleep(120);
      }
    };
    const r25OpenDocByTitle = async (title) => {
      const clicked = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.doc-title')).find(
          (el) => el.textContent.trim() === ${JSON.stringify(title)},
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `R2-5：未找到资料《${title}》`);
      await waitFor(
        `R2-5 阅读器打开《${title}》`,
        async () =>
          await evaluate(`document.querySelector('.reader-title')?.textContent.trim() === ${JSON.stringify(title)}`),
      );
      await sleep(140);
    };
    const r25SelectText = async (targetText, expectedText) => {
      const info = await evaluate(`(() => {
        const target = ${JSON.stringify(targetText)};
        const host = Array.from(document.querySelectorAll('.reader-p, .reader-cell')).find(
          (el) => (el.textContent ?? '').includes(target),
        );
        if (!host) return { error: '未找到包含目标文本的段落或单元格' };
        const full = host.textContent || '';
        const start = full.indexOf(target);
        const end = start + target.length;
        if (start < 0) return { error: '目标文本不在节点中' };
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        let n;
        while ((n = walker.nextNode())) if (n.nodeValue && n.nodeValue.length) textNodes.push(n);
        const range = document.createRange();
        let pos = 0;
        let started = false;
        let ended = false;
        for (const tn of textNodes) {
          const len = tn.nodeValue.length;
          if (!started && start >= pos && start < pos + len) {
            range.setStart(tn, start - pos);
            started = true;
          }
          if (started && !ended && end <= pos + len) {
            range.setEnd(tn, Math.max(0, end - pos));
            ended = true;
            break;
          }
          pos += len;
        }
        if (!started || !ended || range.collapsed) return { error: '选区建立失败' };
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        const rect = range.getBoundingClientRect();
        host.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2 }));
        return { text: sel.toString().replace(/\\s+/g, ' ').trim() };
      })()`);
      assert(!info.error, `R2-5：选区建立失败（${info.error}）`);
      assert(info.text === expectedText, `R2-5：选区文本不一致（${info.text}）`);
      await saveAndRestoreLegacy(expectedText);
      await waitFor('R2-5 摘录写入右栏', async () =>
        await evaluate(`Array.from(document.querySelectorAll('.excerpt-text')).some(
          (el) => (el.textContent ?? '').trim() === ${JSON.stringify(expectedText)},
        )`),
      );
      await sleep(120);
    };
    const r25ClickExcerptRead = async (excerptText) =>
      await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.excerpt-row')).find(
          (el) => (el.querySelector('.excerpt-text')?.textContent ?? '').trim() === ${JSON.stringify(excerptText)},
        );
        const btn = row && Array.from(row.querySelectorAll('button')).find((b) => b.textContent.trim() === '看原文');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
    const r25TokenColorFn = `const tokenColor = (name) => {
      const el = document.createElement('span');
      el.style.color = 'var(' + name + ')';
      document.body.appendChild(el);
      const c = getComputedStyle(el).color;
      el.remove();
      return c;
    };`;

    await r25CloseReaderIfOpen();

    // 1) 同段两句含相似数字：摘录第二句后从右栏“看原文”走统一 openSourceAnchor
    const r25SampleTitle = `同段定位样本-${nonce}`;
    const r25FirstSentence = '第一批抽检 128 条，命中 41 条。';
    const r25SecondSentence = '第二批抽检 129 条，命中 41 条。';
    const r25TargetPara = `${r25FirstSentence}${r25SecondSentence}`;
    const r25Before = Array.from(
      { length: 7 },
      (_, i) => `前置段落 ${i + 1}：核对抽样口径与记录步骤，保留原始字段与复核结论，便于逐段对照检查。`,
    ).join('\n\n');
    const r25After = Array.from(
      { length: 7 },
      (_, i) => `后置段落 ${i + 1}：复核记录与口径说明，便于检查定位之后的内容仍可继续阅读。`,
    ).join('\n\n');
    console.log('界面检查 · 原文定位');
    const r25SamplePath = path.join(profileDir, `${r25SampleTitle}.md`);
    await fsp.writeFile(
      r25SamplePath,
      `# ${r25SampleTitle}\n\n${r25Before}\n\n${r25TargetPara}\n\n${r25After}\n`,
      'utf8',
    );
    await importViaUi(r25SamplePath, r25SampleTitle);
    await dblClickResizer('调整左栏宽度');
    await waitFor('恢复列表默认宽度', async () => (await readResizers()).left === 264);
    const listWidth = (await readResizers()).left;
    await r25OpenDocByTitle(r25SampleTitle);
    await settledColumns();
    assert((await readResizers()).left === 461 && await evaluate("document.querySelector('.left-panel').offsetWidth === 461"),
      '原文应自动加宽至 461px');
    await pressResizerKey('调整左栏宽度', 'ArrowLeft');
    await waitFor('手调从实际阅读宽度起算', async () => (await readResizers()).left === 449);
    await dblClickResizer('调整左栏宽度');
    await waitFor('双击复原阅读宽度', async () => (await readResizers()).left === 461);

    const r25Meta = await evaluate(`(() => {
      const reader = document.querySelector('article.reader');
      const cs = reader ? getComputedStyle(reader) : null;
      return {
        file: (document.querySelector('.reader-file')?.textContent ?? '').trim(),
        version: (document.querySelector('.reader-version')?.textContent ?? '').trim(),
        locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
        fontSize: cs?.fontSize ?? '',
        fontFamily: cs?.fontFamily ?? '',
        lineHeight: cs?.lineHeight ?? '',
        nb: reader?.dataset.notebookId ?? '',
        source: reader?.dataset.sourceId ?? '',
        rev: reader?.dataset.revisionId ?? '',
        revNo: reader?.dataset.revisionNo ?? '',
        hasSearch: Boolean(document.querySelector('.reader-search-input')),
        compact: !document.querySelector('.reader-pin-btn') && document.querySelector('.reader-search-toggle')?.getAttribute('aria-expanded') === 'false' &&
          !document.querySelector('.reader-search-input').getClientRects().length,
        overflowX: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert(
      r25Meta.file.includes(r25SampleTitle) &&
        r25Meta.file.includes('.md') &&
        /v\d+/.test(r25Meta.version) &&
        r25Meta.locator.includes('第 ') &&
        r25Meta.locator.includes(' 段') &&
        r25Meta.fontSize === '17px' &&
        r25Meta.fontFamily === r14Fonts.body &&
        Math.abs(parseFloat(r25Meta.lineHeight) / 17 - 1.85) < 0.02 &&
        r25Meta.nb.length > 0 &&
        r25Meta.source.length > 0 &&
        r25Meta.rev.length > 0 &&
        r25Meta.revNo === '1' &&
        r25Meta.hasSearch &&
        r25Meta.compact &&
        r25Meta.overflowX <= 0,
      `R2-5：阅读器文件/版本/页段号、17px 无衬线 1.85 行高或控件不完整（${JSON.stringify(r25Meta)}）`,
    );

    await r25SelectText(r25SecondSentence, r25SecondSentence);
    assert(await r25ClickExcerptRead(r25SecondSentence), 'R2-5：右栏摘录缺少“看原文”');
    const r25Probe = await evaluate(`new Promise((resolve) => {
      ${r25TokenColorFn}
      const t0 = performance.now();
      const probe = () => {
        const cont = document.querySelector('.reader-scroll');
        const hit = document.querySelector('.reader .reader-hit');
        const para = document.querySelector('.reader .reader-p.is-hit');
        if (cont && hit && para) {
          const cs = getComputedStyle(hit);
          const pcs = getComputedStyle(para);
          resolve({
            hitText: (hit.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            paraText: (para.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            hitBg: cs.backgroundColor,
            hitColor: cs.color,
            hitFlash: hit.classList.contains('reader-hit--flash'),
            animDuration: cs.animationDuration,
            borderWidth: pcs.borderLeftWidth,
            inkColor: tokenColor('--ink'),
            markColor: tokenColor('--mark'),
            locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
            version: (document.querySelector('.reader-version')?.textContent ?? '').trim(),
            elapsed: Math.round(performance.now() - t0),
          });
          return;
        }
        if (performance.now() - t0 > 5000) { resolve({ error: '等待高亮超时' }); return; }
        requestAnimationFrame(probe);
      };
      requestAnimationFrame(probe);
    })`);
    assert(!r25Probe.error, `R2-5：锚点打开后未出现目标高亮（${r25Probe.error}）`);
    assert(
      r25Probe.hitText === r25SecondSentence,
      `R2-5：同段相似数字锚点高亮偏移（实际：${r25Probe.hitText}）`,
    );
    assert(
      !r25Probe.hitText.includes('128') &&
        r25Probe.hitText.includes('129') &&
        r25Probe.hitText.includes('41 条'),
      'R2-5：高亮落到了第一句或错误位置',
    );
    assert(r25Probe.paraText === r25TargetPara, `R2-5：目标段落命中范围异常（${r25Probe.paraText}）`);
    assert(r25Probe.hitColor === r25Probe.inkColor, `R2-5：高亮文字未使用墨字（${r25Probe.hitColor}）`);
    assert(
      r25Probe.borderWidth === '0px',
      `R2-5：命中句不应再配左侧竖线（${r25Probe.borderWidth}）`,
    );
    assert(r25Probe.locator === '第 8 段', `R2-5：页段号未定位到目标段落（${r25Probe.locator}）`);
    assert(r25Probe.version.includes('v1'), `R2-5：阅读器版本显示异常（${r25Probe.version}）`);
    assert(
      r25Probe.hitFlash === true && r25Probe.animDuration.includes('0.9s'),
      `R2-5：目标高亮未以 900ms 强高亮开始（${JSON.stringify(r25Probe)}）`,
    );

    await sleep(1250);
    const r25Fallback = await evaluate(`(() => {
      ${r25TokenColorFn}
      const hit = document.querySelector('.reader .reader-hit');
      const cont = document.querySelector('.reader-scroll');
      const hr = hit.getBoundingClientRect();
      const cr = cont.getBoundingClientRect();
      return {
        hitBg: getComputedStyle(hit).backgroundColor,
        markColor: tokenColor('--mark'),
        flash: hit.classList.contains('reader-hit--flash'),
        centerDelta: +Math.abs((hr.top + hr.height / 2) - (cr.top + cr.height / 2)).toFixed(1),
        hitInView: hr.top >= cr.top - 1 && hr.bottom <= cr.bottom + 1,
        overflowX: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert(
      !r25Fallback.flash && r25Fallback.hitBg === r25Fallback.markColor,
      `R2-5：900ms 后强高亮未回落常驻高亮（${JSON.stringify(r25Fallback)}）`,
    );
    assert(
      r25Fallback.centerDelta <= 12 && r25Fallback.hitInView,
      `R2-5：目标未在阅读区垂直居中（${JSON.stringify(r25Fallback)}）`,
    );
    assert(r25Fallback.overflowX <= 0, 'R2-5：阅读器出现整页横向溢出');

    await r14AssertContrast('R2-5 阅读器暖白');
    await r14SetTheme('dark');
    await r14AssertContrast('R2-5 阅读器深墨');
    await r14SetTheme('light');

    // 原文搜索默认收起，展开后键盘焦点直达搜索框。
    const openReaderSearch = async () => {
      await evaluate("document.querySelector('.reader-search-toggle[aria-expanded=false]')?.click()");
      await waitFor('搜索展开并聚焦', async () => evaluate("document.activeElement.matches('.reader-search-input')"));
    };
    await openReaderSearch();
    await r13SetValue('.reader-search-input', '41 条');
    await waitFor(
      'R2-5 原文内搜索出现两处匹配',
      async () => await evaluate(`document.querySelector('.reader-search-count')?.textContent.trim() === '1/2'`),
    );
    const r25Search = await evaluate(`(() => ({
      hits: document.querySelectorAll('.reader .reader-search-hit').length,
      current: Array.from(document.querySelectorAll('.reader .reader-search-hit.is-current')).map(
        (el) => (el.textContent ?? '').trim(),
      ),
      total: document.querySelector('.reader-search-count')?.textContent.trim() ?? '',
      locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
    }))()`);
    assert(
      r25Search.hits === 2 &&
        r25Search.current.length === 1 &&
        r25Search.current[0] === '41 条' &&
        r25Search.total === '1/2' &&
        r25Search.locator === '第 8 段',
      `R2-5：原文内搜索结果异常（${JSON.stringify(r25Search)}）`,
    );
    await evaluate(`document.querySelector('.reader-search-btn[aria-label="下一处匹配"]')?.click()`);
    await waitFor(
      'R2-5 下一处匹配',
      async () => await evaluate(`document.querySelector('.reader-search-count')?.textContent.trim() === '2/2'`),
    );
    await evaluate(`document.querySelector('.reader-search-input')?.focus()`);
    await r13Press('Enter', { wait: 140 });
    await waitFor(
      'R2-5 Enter 跳到下一处（循环）',
      async () => await evaluate(`document.querySelector('.reader-search-count')?.textContent.trim() === '1/2'`),
    );
    await r13Press('Enter', { shift: true, wait: 140 });
    await waitFor(
      'R2-5 Shift+Enter 反向匹配',
      async () => await evaluate(`document.querySelector('.reader-search-count')?.textContent.trim() === '2/2'`),
    );
    await r13SetValue('.reader-search-input', '');
    await waitFor(
      'R2-5 清空搜索',
      async () => await evaluate(`document.querySelectorAll('.reader .reader-search-hit').length === 0`),
    );

    await evaluate(`document.querySelector('.reader-font-btn[aria-label="放大正文字号"]')?.click()`);
    await waitFor('R2-5 字号放大到 18px', async () =>
      await evaluate(`getComputedStyle(document.querySelector('.reader')).fontSize === '18px'`),
    );
    await evaluate(`document.querySelector('.reader-font-btn[aria-label="缩小正文字号"]')?.click()`);
    await waitFor('R2-5 字号恢复 17px', async () =>
      await evaluate(`getComputedStyle(document.querySelector('.reader')).fontSize === '17px'`),
    );
    await evaluate("document.querySelector('.reader-search-toggle').click()");
    await waitFor('收起原文搜索', async () => evaluate("!document.querySelector('.reader-search-input').getClientRects().length"));

    // 减弱动态：强高亮直接使用常驻底，定位直接到位
    await r25CloseReaderIfOpen();
    assert((await readResizers()).left === listWidth, '返回后应收回至原列表宽度');
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await sleep(160);
    assert(await r25ClickExcerptRead(r25SecondSentence), 'R2-5：减弱动态测试缺少“看原文”');
    const r25Reduced = await evaluate(`new Promise((resolve) => {
      ${r25TokenColorFn}
      const t0 = performance.now();
      const probe = () => {
        const cont = document.querySelector('.reader-scroll');
        const hit = document.querySelector('.reader .reader-hit');
        if (cont && hit) {
          const hr = hit.getBoundingClientRect();
          const cr = cont.getBoundingClientRect();
          const cs = getComputedStyle(hit);
          resolve({
            hitText: (hit.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            flash: hit.classList.contains('reader-hit--flash'),
            animName: cs.animationName,
            hitBg: cs.backgroundColor,
            markColor: tokenColor('--mark'),
            centerDelta: +Math.abs((hr.top + hr.height / 2) - (cr.top + cr.height / 2)).toFixed(1),
            hitInView: hr.top >= cr.top - 1 && hr.bottom <= cr.bottom + 1,
            elapsed: Math.round(performance.now() - t0),
          });
          return;
        }
        if (performance.now() - t0 > 5000) { resolve({ error: '等待减弱动态定位超时' }); return; }
        requestAnimationFrame(probe);
      };
      requestAnimationFrame(probe);
    })`);
    assert(!r25Reduced.error, `R2-5：减弱动态打开定位失败（${r25Reduced.error}）`);
    assert(
      r25Reduced.hitText === r25SecondSentence &&
        !r25Reduced.flash &&
        r25Reduced.animName === 'none' &&
        r25Reduced.hitBg === r25Reduced.markColor &&
        r25Reduced.centerDelta <= 12 &&
        r25Reduced.hitInView,
      `R2-5：减弱动态下未直接到位或仍播放强高亮（${JSON.stringify(r25Reduced)}）`,
    );
    await send('Emulation.setEmulatedMedia', { features: [] });
    await sleep(160);

    // 2) 表格落到行列、固定分栏与表内搜索
    await r25CloseReaderIfOpen();
    const r25CsvTitle = `行列定位样本-${nonce}`;
    const r25CsvPath = path.join(profileDir, `${r25CsvTitle}.csv`);
    await fsp.writeFile(
      r25CsvPath,
      '编号,批次,风险分,备注\nA01,甲组,5,首批核对\nA02,乙组,2,复核备注\nA03,丙组,3,收尾备注\n',
      'utf8',
    );
    await importViaUi(r25CsvPath, r25CsvTitle);
    await pressResizerKey('调整左栏宽度', 'ArrowRight');
    await waitFor('手调列表宽度', async () => (await readResizers()).left === listWidth + 12);
    await r25OpenDocByTitle(r25CsvTitle);
    await settledColumns();
    assert((await readResizers()).left === 461 && await evaluate("document.querySelector('.left-panel').offsetWidth===461"),
      '独立阅读宽度不应跟随列表手调值');
    // 阅读与列表现在独立，主动拖窄阅读卡以继续检查原来的表内横向滚动。
    await dragResizer('调整左栏宽度',288-461);
    await settledColumns();
    assert((await readResizers()).left===288, '必须实际压窄阅读卡');
    const r25TableInit = await evaluate(`(() => {
      const table = document.querySelector('.reader-table');
      const wrap = document.querySelector('.reader-table-wrap');
      const article = document.querySelector('article.reader');
      return {
        exists: Boolean(table),
        headers: Array.from(document.querySelectorAll('.reader-table thead th')).map((el) => (el.textContent ?? '').trim()),
        rows: document.querySelectorAll('.reader-table tbody tr').length,
        locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
        file: (document.querySelector('.reader-file')?.textContent ?? '').trim(),
        fixed: article?.classList.contains('is-fixed-cols') ?? false,
        tableLayout: table ? getComputedStyle(table).tableLayout : '',
        stickyFirst: table ? getComputedStyle(table.querySelector('thead th')).position : '',
        wrapScrollable: wrap ? wrap.scrollWidth > wrap.clientWidth + 1 : false,
        overflowX: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert(
      r25TableInit.exists &&
        r25TableInit.headers.join('|') === '编号|批次|风险分|备注' &&
        r25TableInit.rows === 3 &&
        r25TableInit.locator === '第 1 行 · 第 1 列（表头：编号）' &&
        r25TableInit.file.includes('.csv') &&
        r25TableInit.fixed &&
        r25TableInit.tableLayout === 'fixed' &&
        r25TableInit.stickyFirst === 'sticky' &&
        r25TableInit.wrapScrollable &&
        r25TableInit.overflowX <= 0,
      `R2-5：CSV 表格渲染、固定分栏或页段号异常（${JSON.stringify(r25TableInit)}）`,
    );

    await r25SelectText('乙组', '乙组');
    assert(await r25ClickExcerptRead('乙组'), 'R2-5：表格摘录缺少“看原文”');
    await waitFor(
      'R2-5 表格锚点落到目标单元格',
      async () =>
        await evaluate(`(() => {
          const cell = document.querySelector('.reader-cell.is-hit');
          return cell?.dataset.row === '2' && cell?.dataset.col === '1';
        })()`),
    );
    await waitFor('原文标记回落', async () => evaluate("!document.querySelector('.reader-hit--flash')"));
    const r25TableTarget = await evaluate(`(() => {
      ${r25TokenColorFn}
      const cell = document.querySelector('.reader-cell.is-hit');
      const wrap = document.querySelector('.reader-table-wrap');
      const wr = wrap.getBoundingClientRect();
      const cellRect = cell.getBoundingClientRect();
      return {
        row: cell.dataset.row,
        col: cell.dataset.col,
        text: (cell.textContent ?? '').trim(),
        hitText: (cell.querySelector('.reader-hit')?.textContent ?? '').trim(),
        locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
        highlighted: getComputedStyle(cell.querySelector('.reader-hit')).backgroundColor === tokenColor('--mark'),
        border: getComputedStyle(cell).borderLeftColor !== tokenColor('--amber'),
        cellVisible: cellRect.left >= wr.left - 1 && cellRect.right <= wr.right + 1,
        centerDelta: +Math.abs((cellRect.left + cellRect.width / 2) - (wr.left + wr.width / 2)).toFixed(1),
        wrapScrollLeft: Math.round(wrap.scrollLeft),
        overflowX: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert(
      r25TableTarget.row === '2' &&
        r25TableTarget.col === '1' &&
        r25TableTarget.text === '乙组' &&
        r25TableTarget.hitText === '乙组' &&
        r25TableTarget.locator === '第 3 行 · 第 2 列（批次）' &&
        r25TableTarget.highlighted && r25TableTarget.border &&
        r25TableTarget.cellVisible &&
        r25TableTarget.centerDelta <= 16 &&
        r25TableTarget.overflowX <= 0,
      `R2-5：表格锚点未落到正确行列或未居中/标出（${JSON.stringify(r25TableTarget)}）`,
    );

    await openReaderSearch();
    await r13SetValue('.reader-search-input', '乙组');
    await waitFor(
      'R2-5 表内搜索命中目标单元格',
      async () => await evaluate(`document.querySelector('.reader-search-count')?.textContent.trim() === '1/1'`),
    );
    const r25TableSearch = await evaluate(`(() => ({
      current: (document.querySelector('.reader-search-hit.is-current')?.textContent ?? '').trim(),
      locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
    }))()`);
    assert(
      r25TableSearch.current === '乙组' &&
        r25TableSearch.locator === '第 3 行 · 第 2 列（批次）',
      `R2-5：表内搜索高亮或定位异常（${JSON.stringify(r25TableSearch)}）`,
    );
    await r13SetValue('.reader-search-input', '');
    await waitFor('R2-5 清空表内搜索', async () =>
      await evaluate(`document.querySelectorAll('.reader .reader-search-hit').length === 0`),
    );
    await evaluate("document.querySelector('.reader-search-toggle').click()");
    assert(await evaluate(`(() => {
      const table = document.querySelector('.reader-table');
      return !document.querySelector('.reader-pin-btn') && !document.querySelector('.reader-search-input').getClientRects().length &&
        getComputedStyle(table).tableLayout === 'fixed' &&
        getComputedStyle(table.querySelector('thead th')).position === 'sticky' &&
        getComputedStyle(table.querySelector('tbody td')).position === 'sticky';
    })()`), '收起搜索后表头与首列仍应稳定');
    await r25CloseReaderIfOpen();
    assert((await readResizers()).left === listWidth + 12, '手调宽度在返回后也保留');
    await dblClickResizer('调整左栏宽度');

    // 3) PDF 到页框
    await r25CloseReaderIfOpen();
    await r25OpenDocByTitle(pdfTitle);
    const r25PdfInit = await evaluate(`(() => {
      const pages = Array.from(document.querySelectorAll('.reader-page'));
      const first = pages[0];
      const pText = Array.from(document.querySelectorAll('.reader .reader-p')).map((el) => (el.textContent ?? '').trim()).join(' ');
      return {
        count: pages.length,
        pageNo: first?.dataset.pageNo ?? '',
        box: first?.dataset.pageBox ?? '',
        w: first?.dataset.pageWidth ?? '',
        h: first?.dataset.pageHeight ?? '',
        label: (first?.querySelector('.reader-page-label')?.textContent ?? '').trim(),
        locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
        containsLines: pText.includes(${JSON.stringify(pdfLine1)}) && pText.includes(${JSON.stringify(pdfLine2)}),
        hit: Boolean(document.querySelector('.reader .reader-hit')),
      };
    })()`);
    assert(
      r25PdfInit.count >= 1 &&
        r25PdfInit.pageNo === '1' &&
        r25PdfInit.box.startsWith('0,0,') &&
        r25PdfInit.w === '612' &&
        r25PdfInit.h === '792' &&
        r25PdfInit.label.includes('第 1 页') &&
        r25PdfInit.locator === '第 1 页 · 第 1 段' &&
        r25PdfInit.containsLines,
      `R2-5：PDF 页框或页段号显示异常（${JSON.stringify(r25PdfInit)}）`,
    );
    await r25SelectText(pdfLine2, pdfLine2);
    assert(await r25ClickExcerptRead(pdfLine2), 'R2-5：PDF 摘录缺少“看原文”');
    await waitFor(
      'R2-5 PDF 锚点落到目标页框',
      async () =>
        await evaluate(`(() => {
          const page = document.querySelector('.reader-page.is-target');
          const hit = document.querySelector('.reader .reader-hit');
          return Boolean(page && hit) && page.dataset.pageNo === '1';
        })()`),
    );
    const r25PdfTarget = await evaluate(`(() => {
      const page = document.querySelector('.reader-page.is-target');
      const hit = document.querySelector('.reader .reader-hit');
      return {
        pageNo: page?.dataset.pageNo ?? '',
        box: page?.dataset.pageBox ?? '',
        w: page?.dataset.pageWidth ?? '',
        h: page?.dataset.pageHeight ?? '',
        hitText: (hit?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        locator: (document.querySelector('.reader-locator')?.textContent ?? '').trim(),
        pages: document.querySelectorAll('.reader-page').length,
      };
    })()`);
    assert(
      r25PdfTarget.pageNo === '1' &&
        r25PdfTarget.box.startsWith('0,0,') &&
        r25PdfTarget.w === '612' &&
        r25PdfTarget.h === '792' &&
        r25PdfTarget.hitText === pdfLine2 &&
        r25PdfTarget.locator === '第 1 页 · 第 1 段' &&
        r25PdfTarget.pages >= 1,
      `R2-5：PDF 页框定位或原句高亮异常（${JSON.stringify(r25PdfTarget)}）`,
    );

    // 4) Esc 返回：列表与中栏滚动、勾选、焦点保持
    await r25CloseReaderIfOpen();
    await r14SetViewport(1440, 340);
    await r13Press('q', { alt: true, wait: 160 });
    await waitFor('R2-5 切到问答标签', async () => (await r13ActiveTab()) === '问答');
    if (!(await evaluate(`Array.from(document.querySelectorAll('.hit-item button')).some((b) => b.textContent.trim() === '在原文中查看')`))) {
      await fillQaViaUi('还原现场');
      await evaluate(`document.querySelector('.qa-send')?.click()`);
      await waitFor('R2-5 生成问答命中', async () =>
        await evaluate(`Array.from(document.querySelectorAll('.hit-item button')).some((b) => b.textContent.trim() === '在原文中查看')`),
      15000);
      await sleep(160);
    }
    assert(
      await evaluate(`(() => {
        const cb = document.querySelector('.doc-row .checkbox-hit');
        if (!cb) return false;
        cb.click();
        return true;
      })()`),
      'R2-5：未能切换资料勾选状态',
    );
    await sleep(180);
    const r25Setup = await evaluate(`(() => {
      const details = document.querySelector('[data-qa-hit-evidence]');
      if (details && !details.open) details.querySelector('summary').click();
      const scroller = document.querySelector('.center-panel .tab-scroll');
      const btn = Array.from(document.querySelectorAll('.hit-item button')).find((b) => b.textContent.trim() === '在原文中查看');
      const list = document.querySelector('.doc-list');
      if (!scroller || !btn || !list) return { error: '缺少中栏命中、按钮或资料列表' };
      btn.scrollIntoView({ block: 'center' });
      scroller.scrollTop = Math.max(0, scroller.scrollTop + 12);
      btn.focus({ preventScroll: true });
      list.scrollTop = Math.min(72, Math.max(0, list.scrollHeight - list.clientHeight));
      return { focused: document.activeElement === btn, listMax: list.scrollHeight - list.clientHeight };
    })()`);
    assert(!r25Setup.error && r25Setup.focused && r25Setup.listMax > 0, `R2-5：Esc 返回前置滚动/焦点未就绪（${JSON.stringify(r25Setup)}）`);
    await sleep(180);
    const r25BeforeEsc = await evaluate(`(() => {
      const scroller = document.querySelector('.center-panel .tab-scroll');
      const list = document.querySelector('.doc-list');
      const active = document.activeElement;
      const checked = Array.from(document.querySelectorAll('.doc-row')).map(
        (row) => (row.querySelector('.doc-title')?.dataset.docId ?? '') + ':' + (row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') ?? ''),
      );
      return {
        centerScroll: Math.round(scroller?.scrollTop ?? 0),
        listScroll: Math.round(list?.scrollTop ?? 0),
        checked,
        activeText: active?.textContent?.trim() ?? '',
      };
    })()`);
    assert(r25BeforeEsc.centerScroll > 0 && r25BeforeEsc.listScroll > 0, `R2-5：Esc 返回测试前滚动未就绪（${JSON.stringify(r25BeforeEsc)}）`);
    await evaluate(`document.activeElement?.click()`);
    await waitFor('R2-5 从问答命中打开原文', async () =>
      await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
    );
    await sleep(160);
    await openReaderSearch();
    await r13Press('Escape', { wait: 220 });
    await waitFor('R2-5 Esc 退回资料列表', async () =>
      await evaluate(`Boolean(document.querySelector('.doc-list')) && !document.querySelector('.reader-title')`),
    );
    const r25AfterEsc = await evaluate(`(() => {
      const scroller = document.querySelector('.center-panel .tab-scroll');
      const list = document.querySelector('.doc-list');
      const active = document.activeElement;
      const checked = Array.from(document.querySelectorAll('.doc-row')).map(
        (row) => (row.querySelector('.doc-title')?.dataset.docId ?? '') + ':' + (row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') ?? ''),
      );
      return {
        centerScroll: Math.round(scroller?.scrollTop ?? 0),
        listScroll: Math.round(list?.scrollTop ?? 0),
        checked,
        activeTag: active?.tagName ?? '',
        activeText: active?.textContent?.trim() ?? '',
      };
    })()`);
    assert(
      Math.abs(r25AfterEsc.centerScroll - r25BeforeEsc.centerScroll) <= 1 &&
        Math.abs(r25AfterEsc.listScroll - r25BeforeEsc.listScroll) <= 1 &&
        JSON.stringify(r25AfterEsc.checked) === JSON.stringify(r25BeforeEsc.checked) &&
        r25AfterEsc.activeTag === 'BUTTON' &&
        r25AfterEsc.activeText === '在原文中查看',
      `R2-5：Esc 返回后列表/中栏滚动、勾选或焦点未保持（前 ${JSON.stringify(r25BeforeEsc)} 后 ${JSON.stringify(r25AfterEsc)}）`,
    );

    await r14SetViewport(1440, 900);
    await r14SetTheme(r14ThemeWas);

    // —— R2-1：左栏文件拖入（用 CDP Input.dispatchDragEvent 携带真实文件，不使用文件选择器或直接调用导入函数） ——
    console.log('界面检查 · 文件导入');
    const r21Notebook = `拖放测试本-${nonce}`;
    await createNotebookViaUi(r21Notebook);
    await waitFor(
      'R2-1 新建空本就绪',
      async () =>
        await evaluate(`(() => {
          const top = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const scope = (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim();
          return top === ${JSON.stringify(r21Notebook)} &&
            document.querySelectorAll('.doc-row').length === 0 &&
            scope.includes('已勾选 0 / 0 份') &&
            scope.includes('0 字');
        })()`),
      15000,
    );

    const r21ReadLeft = async () =>
      await evaluate(`(() => {
        const scope = (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim();
        const match = scope.match(/已勾选\\s*(\\d+)\\s*\\/\\s*(\\d+)\\s*份\\s*·\\s*(\\d+)\\s*字/);
        return {
          scope,
          checked: match ? Number(match[1]) : -1,
          total: match ? Number(match[2]) : -1,
          chunks: match ? Number(match[3]) : -1,
          docs: Array.from(document.querySelectorAll('.doc-row')).map((row) => ({
            title: (row.querySelector('.doc-title')?.textContent ?? '').trim(),
            type: (row.querySelector('.tag-type')?.textContent ?? '').trim(),
            meta: (row.querySelector('.doc-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            checked: row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true',
          })),
          empty: Boolean(document.querySelector('.doc-list .emptystate')),
          hasList: Boolean(document.querySelector('.left-panel .doc-list')),
          href: location.href,
        };
      })()`);

    await evaluate(`(() => {
      window.__r21DragLog = [];
      const record = (type) => (e) => {
        const dt = e.dataTransfer;
        const entry = {
          type,
          defaultPrevented: e.defaultPrevented,
          files: dt ? Array.from(dt.files).map((f) => f.name) : [],
          types: dt ? Array.from(dt.types) : [],
        };
        window.__r21DragLog.push(entry);
        // 捕获阶段先记录事件，待冒泡到应用处理器后再回读最终的 preventDefault 结果
        window.setTimeout(() => {
          entry.defaultPrevented = e.defaultPrevented;
        }, 0);
      };
      window.addEventListener('dragover', record('dragover'), true);
      window.addEventListener('drop', record('drop'), true);
      return true;
    })()`);

    const r21DragFiles = async (filePaths, selector = '.left-panel .doc-list') => {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + Math.min(rect.height / 2, 180)),
        };
      })()`);
      assert(point, `R2-1：未找到左栏拖放目标（${selector}）`);
      await evaluate(`(() => {
        window.__r21DragLog = [];
        return true;
      })()`);
      const data = {
        items: [],
        files: filePaths.map((filePath) => path.resolve(filePath)),
        dragOperationsMask: 1,
      };
      await send('Input.dispatchDragEvent', { type: 'dragEnter', x: point.x, y: point.y, data });
      await send('Input.dispatchDragEvent', { type: 'dragOver', x: point.x, y: point.y, data });
      await send('Input.dispatchDragEvent', { type: 'drop', x: point.x, y: point.y, data });
      await sleep(100);
      return await evaluate(`window.__r21DragLog`);
    };

    const r21AssertDragLog = (log, expectedFiles, label) => {
      assert(Array.isArray(log) && log.length >= 1, `R2-1：${label}未收到拖放事件`);
      const dropEvents = log.filter((entry) => entry.type === 'drop');
      assert(
        dropEvents.length === 1,
        `R2-1：${label}一次放下应只触发 1 次 drop，实际 ${dropEvents.length} 次`,
      );
      for (const expected of expectedFiles) {
        assert(
          dropEvents[0].files.includes(expected),
          `R2-1：${label}拖放事件未携带文件 ${expected}（${JSON.stringify(dropEvents[0].files)}）`,
        );
      }
      assert(
        log.every((entry) => entry.defaultPrevented === true),
        `R2-1：${label}未阻止浏览器默认打开文件（${JSON.stringify(log)}）`,
      );
    };

    const r21Ask = async (question) => {
      const activeTab = await evaluate(
        `(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim()`,
      );
      if (!activeTab.includes('问答')) await clickTab('问答');
      await waitFor('R2-1 问答输入框就绪', async () =>
        await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
      );
      const before = await evaluate(
        `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
      );
      await fillQaViaUi(question);
      const sent = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(sent, `R2-1：未能提交检索“${question}”`);
      await waitFor(
        `R2-1 检索完成“${question}”`,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return turns.length > ${before} && !document.querySelector('.qa-turn-pending');
          })()`),
        15000,
      );
      return await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const last = turns[turns.length - 1];
        return {
          question: (last?.querySelector('.qa-q-text')?.textContent ?? '').trim(),
          hits: Array.from(last?.querySelectorAll('.hit-item') ?? []).map((item) => ({
            source: (item.querySelector('.hit-source')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            text: (item.querySelector('.hit-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          })),
          notices: Array.from(last?.querySelectorAll('.notice') ?? []).map((el) =>
            (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          ),
        };
      })()`);
    };

    // 原创临时样本：TXT 含独有短语与带单位数字；MD 含标题与单位；CSV 表头带单位
    const r21TxtTitle = `拖放样本TXT-${nonce}`;
    const r21TxtToken = `droptxt${nonce}`;
    const r21TxtPath = path.join(profileDir, `${r21TxtTitle}.txt`);
    await fsp.writeFile(
      r21TxtPath,
      `拖放专用原创文本，独有短语 ${r21TxtToken}，采样温度 23.5 ℃，压力 101.2 kPa，时长 45 min。\n\n第二段用于确认分段导入与索引重建。\n`,
      'utf8',
    );
    const r21MdTitle = `拖放样本MD-${nonce}`;
    const r21MdToken = `dropmd${nonce}`;
    const r21MdPath = path.join(profileDir, `${r21MdTitle}.md`);
    await fsp.writeFile(
      r21MdPath,
      `# ${r21MdTitle}\n\n本段是原创 Markdown 样张，独有短语 ${r21MdToken}，称量 12.34 g。\n\n## 复核\n\n复核 2 次后保持原记录。\n`,
      'utf8',
    );
    const r21CsvTitle = `拖放样本CSV-${nonce}`;
    const r21CsvToken = `dropcsv${nonce}`;
    const r21CsvPath = path.join(profileDir, `${r21CsvTitle}.csv`);
    await fsp.writeFile(
      r21CsvPath,
      `编号,采样温度(℃),压力(kPa),称量(g),时长(min),复核结论\nR21-1,22.4,100.5,12.34,30,${r21CsvToken}\nR21-2,23.1,99.8,11.90,45,复核完成\n`,
      'utf8',
    );
    const r21BadTitle = `拖放不支持样本-${nonce}`;
    const r21BadPath = path.join(profileDir, `${r21BadTitle}.bin`);
    await fsp.writeFile(r21BadPath, 'unsupported fixture payload\n', 'utf8');
    const r21BtnTitle = `拖放按钮样本-${nonce}`;
    const r21BtnToken = `dropbtn${nonce}`;
    const r21BtnPath = path.join(profileDir, `${r21BtnTitle}.md`);
    await fsp.writeFile(
      r21BtnPath,
      `# ${r21BtnTitle}\n\n导入按钮回归样本，独有短语 ${r21BtnToken}。\n`,
      'utf8',
    );

    // 1) 新空本拖入 TXT：0 份 0 段 → 1 份可检索
    const r21Empty = await r21ReadLeft();
    assert(
      r21Empty.total === 0 &&
        r21Empty.checked === 0 &&
        r21Empty.chunks === 0 &&
        r21Empty.docs.length === 0 &&
        r21Empty.empty,
      `R2-1：新建空本初始不是 0 份 0 段（${JSON.stringify(r21Empty)}）`,
    );
    const r21TxtLog = await r21DragFiles([r21TxtPath]);
    await waitFor(
      'R2-1 空态拖入 TXT 后出现资料',
      async () =>
        await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
          (el) => el.textContent.trim() === ${JSON.stringify(r21TxtTitle)},
        )`),
      20000,
    );
    await waitFor(
      'R2-1 空态拖入 TXT 后索引就绪',
      async () => {
        const state = await r21ReadLeft();
        return state.total === 1 && state.checked === 1 && state.chunks > 0;
      },
      15000,
    );
    r21AssertDragLog(r21TxtLog, [`${r21TxtTitle}.txt`], '空态拖入 TXT');
    const r21AfterTxt = await r21ReadLeft();
    assert(
      r21AfterTxt.total === 1 &&
        r21AfterTxt.checked === 1 &&
        r21AfterTxt.chunks > 0 &&
        r21AfterTxt.docs[0].title === r21TxtTitle &&
        r21AfterTxt.docs[0].type === 'txt' &&
        r21AfterTxt.docs[0].checked &&
        r21AfterTxt.href.startsWith(server.baseUrl),
      `R2-1：空态拖入 TXT 增量、类型或地址异常（${JSON.stringify(r21AfterTxt)}）`,
    );
    const r21TxtToast = await evaluate(
      `(document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
    );
    assert(
      r21TxtToast.includes(`已导入《${r21TxtTitle}》`),
      `R2-1：拖入 TXT 未显示导入成功反馈（${r21TxtToast}）`,
    );
    const r21TxtAsk = await r21Ask(r21TxtToken);
    assert(
      r21TxtAsk.hits.length >= 1 &&
        r21TxtAsk.hits[0].source.includes(`《${r21TxtTitle}》`) &&
        r21TxtAsk.hits[0].text.includes(r21TxtToken) &&
        r21TxtAsk.hits[0].text.includes('101.2 kPa'),
      `R2-1：拖入 TXT 后本地检索未命中独有短语或带单位数字（${JSON.stringify(r21TxtAsk)}）`,
    );

    // 2) 已有资料的左栏拖入 MD：份数、段数按实际前值 +1
    const r21MdLog = await r21DragFiles([r21MdPath]);
    await waitFor(
      'R2-1 拖入 MD 后出现资料',
      async () =>
        await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
          (el) => el.textContent.trim() === ${JSON.stringify(r21MdTitle)},
        )`),
      20000,
    );
    await waitFor(
      'R2-1 拖入 MD 后索引就绪',
      async () => {
        const state = await r21ReadLeft();
        return state.total === 2 && state.checked === 2 && state.chunks > r21AfterTxt.chunks;
      },
      15000,
    );
    r21AssertDragLog(r21MdLog, [`${r21MdTitle}.md`], '已有资料拖入 MD');
    const r21AfterMd = await r21ReadLeft();
    const r21MdDoc = r21AfterMd.docs.find((doc) => doc.title === r21MdTitle);
    assert(
      r21AfterMd.total === r21AfterTxt.total + 1 &&
        r21AfterMd.checked === r21AfterTxt.checked + 1 &&
        r21AfterMd.chunks > r21AfterTxt.chunks &&
        r21MdDoc &&
        r21MdDoc.type === 'md' &&
        r21MdDoc.checked &&
        r21AfterMd.href.startsWith(server.baseUrl),
      `R2-1：已有资料拖入 MD 增量、类型或地址异常（前 ${JSON.stringify(r21AfterTxt)} 后 ${JSON.stringify(r21AfterMd)}）`,
    );
    const r21MdToast = await evaluate(
      `(document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
    );
    assert(
      r21MdToast.includes(`已导入《${r21MdTitle}》`),
      `R2-1：拖入 MD 未显示导入成功反馈（${r21MdToast}）`,
    );
    const r21MdAsk = await r21Ask(r21MdToken);
    assert(
      r21MdAsk.hits.length >= 1 &&
        r21MdAsk.hits[0].source.includes(`《${r21MdTitle}》`) &&
        r21MdAsk.hits[0].text.includes(r21MdToken),
      `R2-1：拖入 MD 后本地检索未命中（${JSON.stringify(r21MdAsk)}）`,
    );

    // 3) 已有资料的左栏拖入带单位 CSV
    const r21CsvLog = await r21DragFiles([r21CsvPath]);
    await waitFor(
      'R2-1 拖入 CSV 后出现资料',
      async () =>
        await evaluate(`Array.from(document.querySelectorAll('.doc-title')).some(
          (el) => el.textContent.trim() === ${JSON.stringify(r21CsvTitle)},
        )`),
      20000,
    );
    await waitFor(
      'R2-1 拖入 CSV 后索引就绪',
      async () => {
        const state = await r21ReadLeft();
        return state.total === 3 && state.checked === 3 && state.chunks > r21AfterMd.chunks;
      },
      15000,
    );
    r21AssertDragLog(r21CsvLog, [`${r21CsvTitle}.csv`], '已有资料拖入 CSV');
    const r21AfterCsv = await r21ReadLeft();
    const r21CsvDoc = r21AfterCsv.docs.find((doc) => doc.title === r21CsvTitle);
    assert(
      r21AfterCsv.total === r21AfterMd.total + 1 &&
        r21AfterCsv.checked === r21AfterMd.checked + 1 &&
        r21AfterCsv.chunks > r21AfterMd.chunks &&
        r21CsvDoc &&
        r21CsvDoc.type === 'csv' &&
        r21CsvDoc.checked &&
        r21AfterCsv.href.startsWith(server.baseUrl),
      `R2-1：拖入 CSV 增量、类型或地址异常（前 ${JSON.stringify(r21AfterMd)} 后 ${JSON.stringify(r21AfterCsv)}）`,
    );
    const r21CsvToast = await evaluate(
      `(document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
    );
    assert(
      r21CsvToast.includes(`已导入《${r21CsvTitle}》`),
      `R2-1：拖入 CSV 未显示导入成功反馈（${r21CsvToast}）`,
    );
    const r21CsvAsk = await r21Ask(r21CsvToken);
    assert(
      r21CsvAsk.hits.length >= 1 &&
        r21CsvAsk.hits[0].source.includes(`《${r21CsvTitle}》`) &&
        r21CsvAsk.hits[0].text.includes(r21CsvToken),
      `R2-1：拖入 CSV 后本地检索未命中（${JSON.stringify(r21CsvAsk)}）`,
    );
    const r21CsvOpened = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.doc-title')).find(
        (el) => el.textContent.trim() === ${JSON.stringify(r21CsvTitle)},
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r21CsvOpened, 'R2-1：无法打开拖入的 CSV 原文');
    await waitFor(
      'R2-1 CSV 单位表格渲染',
      async () =>
        await evaluate(`document.querySelectorAll('.reader-table thead th').length >= 6`),
      10000,
    );
    const r21CsvTable = await evaluate(`(() => ({
      headers: Array.from(document.querySelectorAll('.reader-table thead th')).map((el) =>
        (el.textContent ?? '').trim(),
      ),
      body: (document.querySelector('.reader-table tbody')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    }))()`);
    assert(
      r21CsvTable.headers.join('|') === '编号|采样温度(℃)|压力(kPa)|称量(g)|时长(min)|复核结论' &&
        r21CsvTable.body.includes('12.34') &&
        r21CsvTable.body.includes(r21CsvToken),
      `R2-1：拖入的带单位 CSV 表头或数据异常（${JSON.stringify(r21CsvTable)}）`,
    );
    await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
    await waitFor(
      'R2-1 从 CSV 阅读器返回列表',
      async () =>
        await evaluate(`Boolean(document.querySelector('.doc-list')) && !document.querySelector('.reader-title')`),
      10000,
    );

    // 4) 不支持的文件：只提示不支持，不增加资料也不报成功
    const r21BadLog = await r21DragFiles([r21BadPath]);
    await waitFor(
      'R2-1 不支持文件提示',
      async () =>
        await evaluate(`(document.querySelector('.toast')?.textContent ?? '').includes('格式不支持')`),
      8000,
    );
    await sleep(160);
    r21AssertDragLog(r21BadLog, [`${r21BadTitle}.bin`], '拖入不支持文件');
    const r21BadToast = await evaluate(
      `(document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
    );
    const r21AfterBad = await r21ReadLeft();
    assert(
      r21BadToast.includes('格式不支持') && !r21BadToast.includes('已导入'),
      `R2-1：不支持文件被误报为成功（${r21BadToast}）`,
    );
    assert(
      r21AfterBad.total === r21AfterCsv.total &&
        r21AfterBad.checked === r21AfterCsv.checked &&
        r21AfterBad.chunks === r21AfterCsv.chunks &&
        !r21AfterBad.docs.some((doc) => doc.title.includes('拖放不支持样本')) &&
        r21AfterBad.href.startsWith(server.baseUrl),
      `R2-1：不支持文件改变了资料或段数（前 ${JSON.stringify(r21AfterCsv)} 后 ${JSON.stringify(r21AfterBad)}）`,
    );

    // 5) 刷新后三份拖入资料、勾选与索引保留，且可再次检索
    await sleep(420);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R2-1 刷新后回到拖放测试本',
      async () =>
        await evaluate(`(() => {
          const app = document.querySelector('.app');
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const titles = Array.from(document.querySelectorAll('.doc-title')).map((el) =>
            el.textContent.trim(),
          );
          return Boolean(app) &&
            name === ${JSON.stringify(r21Notebook)} &&
            titles.includes(${JSON.stringify(r21TxtTitle)}) &&
            titles.includes(${JSON.stringify(r21MdTitle)}) &&
            titles.includes(${JSON.stringify(r21CsvTitle)});
        })()`),
      25000,
    );
    await waitFor(
      'R2-1 刷新后索引与勾选恢复',
      async () => {
        const state = await r21ReadLeft();
        return state.total === 3 && state.checked === 3 && state.chunks === r21AfterCsv.chunks;
      },
      15000,
    );
    const r21AfterReload = await r21ReadLeft();
    assert(
      r21AfterReload.total === 3 &&
        r21AfterReload.checked === 3 &&
        r21AfterReload.docs.every((doc) => doc.checked) &&
        r21AfterReload.chunks === r21AfterCsv.chunks,
      `R2-1：刷新后资料、勾选或段数丢失（刷新前 ${JSON.stringify(r21AfterCsv)} 刷新后 ${JSON.stringify(r21AfterReload)}）`,
    );
    const r21ReloadAsk = await r21Ask(r21MdToken);
    assert(
      r21ReloadAsk.hits.length >= 1 &&
        r21ReloadAsk.hits[0].source.includes(`《${r21MdTitle}》`) &&
        r21ReloadAsk.hits[0].text.includes(r21MdToken),
      `R2-1：刷新后本地检索未命中拖入的 MD（${JSON.stringify(r21ReloadAsk)}）`,
    );

    // 6) 取消勾选后新检索不再命中；原导入按钮仍正常
    const r21Unchecked = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.doc-row')).find(
        (item) => (item.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r21TxtTitle)},
      );
      const cb = row?.querySelector('.checkbox-hit');
      if (!cb) return false;
      cb.click();
      return true;
    })()`);
    assert(r21Unchecked, 'R2-1：未找到 TXT 资料的勾选框');
    await waitFor(
      'R2-1 取消勾选 TXT 生效',
      async () => {
        const state = await r21ReadLeft();
        return state.total === 3 && state.checked === 2 && state.chunks < r21AfterReload.chunks;
      },
      8000,
    );
    const r21AfterUncheck = await r21ReadLeft();
    assert(
      r21AfterUncheck.docs.find((doc) => doc.title === r21TxtTitle)?.checked === false,
      `R2-1：TXT 未取消勾选（${JSON.stringify(r21AfterUncheck)}）`,
    );
    const r21UncheckAsk = await r21Ask(r21TxtToken);
    assert(
      r21UncheckAsk.hits.length === 0 &&
        r21UncheckAsk.notices.some((text) => text.includes('没找到相关原句')),
      `R2-1：取消勾选后新检索仍命中 TXT（${JSON.stringify(r21UncheckAsk)}）`,
    );
    const r21StillMdAsk = await r21Ask(r21MdToken);
    assert(
      r21StillMdAsk.hits.length >= 1 &&
        r21StillMdAsk.hits[0].source.includes(`《${r21MdTitle}》`),
      `R2-1：取消勾选 TXT 后其余已勾选资料检索异常（${JSON.stringify(r21StillMdAsk)}）`,
    );
    await importViaUi(r21BtnPath, r21BtnTitle);
    await waitFor(
      'R2-1 原导入按钮新增资料与索引就绪',
      async () => {
        const state = await r21ReadLeft();
        return (
          state.total === 4 &&
          state.checked === 3 &&
          state.docs.some((doc) => doc.title === r21BtnTitle && doc.checked)
        );
      },
      15000,
    );
    const r21AfterBtn = await r21ReadLeft();
    assert(
      r21AfterBtn.total === r21AfterUncheck.total + 1 &&
        r21AfterBtn.checked === r21AfterUncheck.checked + 1 &&
        r21AfterBtn.chunks > r21AfterUncheck.chunks,
      `R2-1：原导入按钮增量异常（前 ${JSON.stringify(r21AfterUncheck)} 后 ${JSON.stringify(r21AfterBtn)}）`,
    );
    const r21BtnAsk = await r21Ask(r21BtnToken);
    assert(
      r21BtnAsk.hits.length >= 1 &&
        r21BtnAsk.hits[0].source.includes(`《${r21BtnTitle}》`) &&
        r21BtnAsk.hits[0].text.includes(r21BtnToken),
      `R2-1：原导入按钮导入的资料未能检索（${JSON.stringify(r21BtnAsk)}）`,
    );

    // 7) 切到别本后，新检索不再命中拖放测试本内容
    await switchToNotebook(defaultName);
    await waitFor(
      'R2-1 切回默认本',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(defaultName)} &&
            document.querySelectorAll('.doc-row').length > 0;
        })()`),
      15000,
    );
    const r21SwitchAsk = await r21Ask(r21TxtToken);
    assert(
      r21SwitchAsk.hits.length === 0 &&
        r21SwitchAsk.notices.some((text) => text.includes('没找到相关原句')),
      `R2-1：切到别本后新检索仍命中拖放测试本内容（${JSON.stringify(r21SwitchAsk)}）`,
    );

    // R3-1：冻结提问范围、从原文查找、未读提示、发送时改勾选只影响下一问、追问消解与零命中建议
    const r31Notebook = `R3-1范围冻结-${nonce}`;
    await createNotebookViaUi(r31Notebook);
    await waitFor(
      'R3-1 新建空本就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r31Notebook)} && document.querySelectorAll('.doc-row').length === 0;
        })()`),
      15000,
    );
    await importViaUi(r21MdPath, r21MdTitle);
    await importViaUi(r21CsvPath, r21CsvTitle);
    await importViaUi(r21BtnPath, r21BtnTitle);
    await clickTab('问答');
    await waitFor(
      'R3-1 三份未读资料导入就绪',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 3 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true') &&
            document.querySelector('button[data-qa-scope]')?.dataset.qaScope === '3';
        })()`),
      15000,
    );
    await waitFor('R3-1 问答输入框就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );
    console.log('界面检查 · 问答范围');
    const r31ReadQa = async () =>
      await evaluate(`(() => {
        const foot = (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
        const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
        const last = turns[turns.length - 1];
        const meta = last?.querySelector('.qa-turn-meta');
        return {
          foot,
          turnCount: turns.length,
          question: (last?.querySelector('.qa-q-text')?.textContent ?? '').trim(),
          modeLabel: (meta?.querySelector('.tag')?.textContent ?? '').trim(),
          mode: meta?.querySelector('.tag')?.getAttribute('data-retrieval-mode') ?? '',
          scopeText: (last?.querySelector('.qa-scope-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          scopeTexts: Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending) .qa-scope-text')).map(
            (el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          ),
          rewrite: (last?.querySelector('.qa-rewrite')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          warning: (last?.querySelector('.scope-warning')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          notices: Array.from(last?.querySelectorAll('.notice') ?? []).map((el) =>
            (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          ),
          hits: Array.from(last?.querySelectorAll('.hit-item') ?? []).map((item) => ({
            source: (item.querySelector('.hit-source')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            loc: (item.querySelector('.hit-loc')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            text: (item.querySelector('.hit-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          })),
          zeroTips: Array.from(last?.querySelectorAll('.zero-hit-tips li') ?? []).map((el) =>
            (el.textContent ?? '').trim(),
          ),
        };
      })()`);
    const r31WaitTurn = async (before, label) => {
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return turns.length > ${before} && !document.querySelector('.qa-turn-pending');
          })()`),
        15000,
      );
    };

    await evaluate("document.querySelector('[data-top-more]').click()");
    await waitFor('顶栏提问记录入口',async()=>await evaluate("!!document.querySelector('[data-history]')"));
    await evaluate("document.querySelector('[data-history]').click()");
    await waitFor('提问记录展开',async()=>await evaluate("!!document.querySelector('[data-qa-overview-details][open]')"));
    const r31Initial = await r31ReadQa();
    await evaluate("document.querySelector('[data-qa-overview-details] summary').click()");
    assert(
      r31Initial.foot.includes('已勾选 3 份') && r31Initial.foot.includes('尚有 3 份未读完'),
      `R3-1：初始未读范围提示异常（${JSON.stringify(r31Initial.foot)}）`,
    );

    // 发送瞬间冻结范围：点发送后立刻取消勾选 MD，只见于下一问
    await fillQaViaUi(r21MdToken);
    const r31BeforeFirst = r31Initial.turnCount;
    const r31SentToggle = await evaluate(`(() => {
      const btn = document.querySelector('.qa-send');
      const row = Array.from(document.querySelectorAll('.doc-row')).find(
        (item) => (item.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r21MdTitle)},
      );
      const cb = row?.querySelector('.checkbox-hit');
      if (!btn || btn.disabled || !cb) return { ok: false };
      const wasChecked = cb.getAttribute('aria-checked');
      btn.click();
      cb.click();
      return { ok: true, wasChecked };
    })()`);
    assert(
      r31SentToggle.ok && r31SentToggle.wasChecked === 'true',
      `R3-1：发送时取消勾选前置状态异常（${JSON.stringify(r31SentToggle)}）`,
    );
    await r31WaitTurn(r31BeforeFirst, 'R3-1 发送时改勾选后第一问完成');
    const r31First = await r31ReadQa();
    assert(
      r31First.modeLabel === '从原文查找' && r31First.mode === 'lexical',
      `R3-1：未启用向量时未标注从原文查找（${JSON.stringify(r31First.modeLabel)}）`,
    );
    assert(
      r31First.scopeText.includes('已勾选 3 份') &&
        r31First.scopeText.includes('已读 0 份') &&
        r31First.scopeText.includes('v1'),
      `R3-1：第一问未保存发送瞬间的勾选来源与修订（${JSON.stringify(r31First.scopeText)}）`,
    );
    assert(
      r31First.warning.includes('发送时勾选') && r31First.warning.includes('3 份尚未读过'),
      `R3-1：第一问缺少未读范围提示（${JSON.stringify(r31First.warning)}）`,
    );
    assert(
      r31First.hits.length >= 1 &&
        r31First.hits.length <= 5 &&
        r31First.hits[0].source.includes(`《${r21MdTitle}》`) &&
        r31First.hits[0].text.includes(r21MdToken),
      `R3-1：发送时改勾选影响到了已发送的这一问（${JSON.stringify(r31First.hits)}）`,
    );
    assert(
      r31First.hits[0].loc.includes(`文件：${r21MdTitle}.md`) && /第 \d/.test(r31First.hits[0].loc),
      `R3-1：本地原文未显示文件位置（${JSON.stringify(r31First.hits[0].loc)}）`,
    );
    assert(
      r31First.foot.includes('已勾选 2 份') && r31First.foot.includes('尚有 2 份未读完'),
      `R3-1：取消勾选后输入区范围未即时更新（${JSON.stringify(r31First.foot)}）`,
    );

    // 下一问才使用新勾选：MD 已被取消勾选，同一独有词应零命中并给出建议
    await fillQaViaUi(r21MdToken);
    await evaluate(`document.querySelector('.qa-send')?.click()`);
    await r31WaitTurn(r31First.turnCount, 'R3-1 下一问完成');
    const r31Second = await r31ReadQa();
    assert(
      r31Second.scopeText.includes('已勾选 2 份') &&
        r31Second.scopeTexts.some((text) => text.includes('已勾选 3 份')),
      `R3-1：新勾选未在下一问生效或旧问范围漂移（${JSON.stringify(r31Second.scopeTexts)}）`,
    );
    assert(
      r31Second.hits.length === 0 &&
        r31Second.zeroTips.length >= 3 &&
        r31Second.notices.some((text) => text.includes('没找到相关原句')),
      `R3-1：零命中时未保留建议或伪造了回答（${JSON.stringify(r31Second)}）`,
    );
    assert(
      r31Second.modeLabel === '从原文查找' && r31Second.warning.includes('2 份尚未读过'),
      `R3-1：零命中回合缺少词法模式或未读提示（${JSON.stringify(r31Second)}）`,
    );

    // 打开 CSV 阅读器读到表尾并返回：已读范围应计入并反映在下一问
    const r31OpenedCsv = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.doc-title')).find(
        (el) => el.textContent.trim() === ${JSON.stringify(r21CsvTitle)},
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r31OpenedCsv, 'R3-1：未能打开 CSV 原文阅读器');
    await waitFor('R3-1 CSV 原文打开', async () =>
      await evaluate(`Boolean(document.querySelector('.reader'))`),
    );
    await sleep(220);
    await evaluate(`(() => {
      const sc = document.querySelector('.reader-scroll');
      if (!sc) return false;
      sc.scrollTop = sc.scrollHeight;
      sc.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await sleep(320);
    await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.reader-head button')).find(
        (el) => el.textContent.trim() === '返回',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    await waitFor(
      'R3-1 阅读 CSV 后已读范围更新',
      async () => {
        const state = await r31ReadQa();
        const readerClosed = !(await evaluate(`Boolean(document.querySelector('.reader'))`));
        return readerClosed && state.foot.includes('尚有 1 份未读完');
      },
      10000,
    );

    // 中文双字词与追问消解：先问“采样温度和压力”，再问“它的单位是什么”
    await fillQaViaUi('采样温度和压力有什么区别？');
    const r31BeforePair = (await r31ReadQa()).turnCount;
    await evaluate(`document.querySelector('.qa-send')?.click()`);
    await r31WaitTurn(r31BeforePair, 'R3-1 前序提问完成');
    const r31Pair = await r31ReadQa();
    assert(
      r31Pair.hits.length >= 1 && r31Pair.hits[0].source.includes(`《${r21CsvTitle}》`),
      `R3-1：单位资料前序提问未命中 CSV（${JSON.stringify(r31Pair.hits)}）`,
    );
    await fillQaViaUi('它的单位是什么？');
    await evaluate(`document.querySelector('.qa-send')?.click()`);
    await r31WaitTurn(r31Pair.turnCount, 'R3-1 追问完成');
    const r31Follow = await r31ReadQa();
    assert(
      r31Follow.rewrite.includes('结合上文，你问的是压力的单位是什么？'),
      `R3-1：追问未在检索前消解指代（${JSON.stringify(r31Follow.rewrite)}）`,
    );
    assert(
      r31Follow.scopeText.includes('已勾选 2 份') && r31Follow.scopeText.includes('已读 1 份'),
      `R3-1：追问未使用发送瞬间的已读范围（${JSON.stringify(r31Follow.scopeText)}）`,
    );
    assert(
      r31Follow.warning.includes('发送时勾选') && r31Follow.warning.includes('1 份尚未读过'),
      `R3-1：阅读一份资料后未读提示未收缩（${JSON.stringify(r31Follow.warning)}）`,
    );
    assert(
      r31Follow.hits.length >= 1 &&
        r31Follow.hits.length <= 5 &&
        r31Follow.hits[0].source.includes(`《${r21CsvTitle}》`) &&
        r31Follow.hits[0].text.includes('压力'),
      `R3-1：追问消解后未命中对应原文（${JSON.stringify(r31Follow.hits)}）`,
    );

    // 刷新后：发送时冻结的范围、已读范围与追问消解记录均保留
    await sleep(420);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-1 刷新后回到范围冻结测试本',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r31Notebook)} && document.querySelectorAll('.doc-row').length === 3;
        })()`),
      25000,
    );
    await clickTab('问答');
    await waitFor('R3-1 刷新后问答就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );
    await waitFor(
      'R3-1 刷新后工作区与范围快照回读',
      async () => {
        const state = await r31ReadQa();
        return state.foot.includes('已勾选 2 份') && state.turnCount > 0;
      },
      15000,
    );
    const r31AfterReload = await r31ReadQa();
    assert(
      r31AfterReload.scopeText.includes('已勾选 2 份') &&
        r31AfterReload.scopeText.includes('已读 1 份') &&
        r31AfterReload.rewrite.includes('压力的单位是什么？') &&
        r31AfterReload.modeLabel === '从原文查找' &&
        r31AfterReload.foot.includes('尚有 1 份未读完'),
      `R3-1：刷新后范围快照/已读范围/追问记录未保留（${JSON.stringify(r31AfterReload)}）`,
    );

    // R3-2：问答角标接带版本原句接口、80ms 预览、单次跳证据/原路退回、旧答快照与触控/旧版/虚构编号
    const r32Notebook = `R3-2核源测试-${nonce}`;
    const r32MdTitle = `核源甲-${nonce}`;
    const r32TxtTitle = `核源乙-${nonce}`;
    const r32CsvTitle = `核源丙-${nonce}`;
    const r32MdPath = path.join(profileDir, `${r32MdTitle}.md`);
    const r32TxtPath = path.join(profileDir, `${r32TxtTitle}.txt`);
    const r32CsvPath = path.join(profileDir, `${r32CsvTitle}.csv`);
    const r32MdSentence = '复核编号 73：甲文件命中原句甲。';
    const r32TxtSentence = '复核编号 73：乙文本命中原句乙。';
    const r32CsvQuote = '结论 丙表格乙行';
    const r32CsvLocator = '第 3 行 · 第 2 列（结论）';
    const r32ReplacementSentence = '复核编号 73：同名替代的新句子，绝不能被旧引用跳到。';
    await fsp.writeFile(
      r32MdPath,
      `# 核源对照甲\n\n${r32MdSentence}\n\n附注说明：甲文件补充段落。\n`,
      'utf8',
    );
    await fsp.writeFile(
      r32TxtPath,
      `${r32TxtSentence}\n\n附注说明：乙文本补充段落。\n`,
      'utf8',
    );
    await fsp.writeFile(
      r32CsvPath,
      `编号,结论\n73,丙表格甲行\n73,丙表格乙行\n`,
      'utf8',
    );

    console.log('界面检查 · 引用角标');
    const r32ChipFindJs = (question, fileToken) => `(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const turn = turns.find(
        (t) => (t.querySelector('.qa-q-text')?.textContent ?? '').trim() === ${JSON.stringify(question)},
      );
      if (!turn) return null;
      const item = Array.from(turn.querySelectorAll('.hit-item')).find((it) =>
        (it.querySelector('.hit-loc')?.textContent ?? '').includes(${JSON.stringify(fileToken)}),
      );
      return item?.querySelector('.cite') ?? null;
    })()`;
    const r32ReadCenter = async () =>
      await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const last = turns[turns.length - 1];
        const sc = document.querySelector('.qa-scroll');
        const ta = document.querySelector('.qa-textarea');
        return {
          turnCount: turns.length,
          lastQuestion: (last?.querySelector('.qa-q-text')?.textContent ?? '').trim(),
          draft: ta instanceof HTMLTextAreaElement ? ta.value : '',
          scrollTop: Math.round(sc?.scrollTop ?? -1),
          maxScroll: Math.round((sc?.scrollHeight ?? 0) - (sc?.clientHeight ?? 0)),
          previewCount: document.querySelectorAll('.cite-preview').length,
          readerOpen: Boolean(document.querySelector('.reader')),
          hasDocList: Boolean(document.querySelector('.doc-list')),
        };
      })()`);
    const r32MoveMouse = async (x, y) => {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      });
    };
    const r32MouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
    };
    const r32ArmObserver = async () => {
      const ok = await evaluate(`(() => {
        if (window.__r32Observer) {
          try { window.__r32Observer.disconnect(); } catch {}
        }
        window.__r32PreviewAdds = [];
        window.__r32PreviewOpen = Boolean(document.querySelector('.cite-preview'));
        window.__r32Observer = new MutationObserver(() => {
          const open = Boolean(document.querySelector('.cite-preview'));
          if (open && !window.__r32PreviewOpen) window.__r32PreviewAdds.push(performance.now());
          window.__r32PreviewOpen = open;
        });
        window.__r32Observer.observe(document.body, { childList: true, subtree: true });
        return true;
      })()`);
      assert(ok, 'R3-2：无法挂载角标预览时序观察器');
    };
    const r32ReadPreview = async () =>
      await evaluate(`(() => {
        const el = document.querySelector('.cite-preview');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          text: (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          mode: el.getAttribute('data-cite-mode') ?? '',
          canJump: el.getAttribute('data-cite-can-jump') ?? '',
          role: el.getAttribute('role') ?? '',
          hint: (el.querySelector('.cite-preview-hint')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          status: (el.querySelector('.cite-preview-status')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          left: Math.round(r.left),
          top: Math.round(r.top),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      })()`);
    const r32ScrollChip = async (question, fileToken, label) => {
      await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const turn = Array.from(turns).find(t => t.querySelector('.qa-q-text')?.textContent.trim() === ${JSON.stringify(question)});
        if (!turn) return false;
        turn.querySelectorAll('details.hit-more').forEach((details) => {
          if (!details.open) details.querySelector('summary').click();
        });
        return true;
      })()`);
      await sleep(60);
      const ok = await evaluate(`(() => {
        const chip = ${r32ChipFindJs(question, fileToken)};
        if (!chip) return false;
        chip.scrollIntoView({ block: 'center', inline: 'nearest' });
        return true;
      })()`);
      assert(ok, `R3-2：未找到${label}引用角标`);
      await sleep(90);
    };
    const r32HoverChip = async (question, fileToken, label) => {
      await r32MoveMouse(4, 4);
      await r32ScrollChip(question, fileToken, label);
      await waitFor(
        `R3-2 ${label}悬停前无残留预览`,
        async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
        2000,
        30,
      );
      await r32ArmObserver();
      const pt = await evaluate(`(() => {
        const chip = ${r32ChipFindJs(question, fileToken)};
        if (!chip) return null;
        const r = chip.getBoundingClientRect();
        window.__r32HoverStart = performance.now();
        return {
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          index: (chip.textContent ?? '').trim(),
        };
      })()`);
      assert(pt, `R3-2：无法定位${label}引用角标`);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        button: 'none',
        buttons: 0,
      });
      await waitFor(
        `R3-2 ${label}悬停 80ms 后出现预览`,
        async () => await evaluate(`Boolean(document.querySelector('.cite-preview'))`),
        3000,
        30,
      );
      const preview = await r32ReadPreview();
      const delay = await evaluate(
        `(!window.__r32PreviewAdds || window.__r32PreviewAdds.length === 0) ? -1 : Math.round(window.__r32PreviewAdds[0] - window.__r32HoverStart)`,
      );
      assert(
        delay >= 75 && delay <= 165,
        `R3-2：${label}预览未在 75–165ms 内显示（实测 ${delay}ms）`,
      );
      return { ...pt, delay, preview };
    };
    const r32WaitReaderText = async (expected, label) => {
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const reader = document.querySelector('.reader');
            if (!reader) return false;
            const hit = reader.querySelector('.reader-hit');
            return Boolean(hit) && (hit.textContent ?? '').replace(/\\s+/g, ' ').trim() === ${JSON.stringify(expected)};
          })()`),
        8000,
        60,
      );
    };
    const r32Ask = async (question, label) => {
      const before = await evaluate(
        `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
      );
      await fillQaViaUi(question);
      const sent = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(sent, `R3-2：未能提交问题“${question}”`);
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return turns.length > ${before} && !document.querySelector('.qa-turn-pending');
          })()`),
        15000,
        60,
      );
    };

    await createNotebookViaUi(r32Notebook);
    await waitFor(
      'R3-2 新建核源测试空本就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r32Notebook)} && document.querySelectorAll('.doc-row').length === 0;
        })()`),
      15000,
    );
    await importViaUi(r32MdPath, r32MdTitle);
    await importViaUi(r32TxtPath, r32TxtTitle);
    await importViaUi(r32CsvPath, r32CsvTitle);
    await clickTab('问答');
    await waitFor(
      'R3-2 三份不同格式核源资料导入并勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const titles = rows.map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim());
          return rows.length === 3 &&
            titles.includes(${JSON.stringify(r32MdTitle)}) &&
            titles.includes(${JSON.stringify(r32TxtTitle)}) &&
            titles.includes(${JSON.stringify(r32CsvTitle)}) &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true') &&
            document.querySelector('button[data-qa-scope]')?.dataset.qaScope === '3';
        })()`),
      15000,
    );
    await waitFor('R3-2 问答输入框就绪', async () =>
      await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
    );

    // 1) 第一问：同一数字 73 在 MD/TXT 两种格式中各命中本文件原句
    const r32Q1 = '73 命中原句';
    await r32Ask(r32Q1, 'R3-2 第一问同数字跨格式完成');
    const r32Q1Hits = await evaluate(`(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const turn = turns[turns.length - 1];
      return Array.from(turn?.querySelectorAll('.hit-item') ?? []).map((item) => ({
        file: (item.querySelector('.hit-loc')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        source: (item.querySelector('.hit-source')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        cite: (item.querySelector('.cite')?.textContent ?? '').trim(),
      }));
    })()`);
    assert(
      r32Q1Hits.some((hit) => hit.file.includes(`文件：${r32MdTitle}.md`)) &&
        r32Q1Hits.some((hit) => hit.file.includes(`文件：${r32TxtTitle}.txt`)),
      `R3-2：同数字第一问未同时命中 MD 与 TXT（${JSON.stringify(r32Q1Hits)}）`,
    );
    assert(
      r32Q1Hits.every(
        (hit) =>
          hit.file.includes(`文件：${r32MdTitle}.md`) ||
          hit.file.includes(`文件：${r32TxtTitle}.txt`) ||
          hit.file.includes(`文件：${r32CsvTitle}.csv`),
      ),
      `R3-2：第一问命中出现无关文件（${JSON.stringify(r32Q1Hits)}）`,
    );

    await r32MoveMouse(4, 4);
    const r32MdHover = await r32HoverChip(r32Q1, `${r32MdTitle}.md`, 'MD 命中句');
    assert(
      r32MdHover.preview &&
        r32MdHover.preview.mode === 'live' &&
        r32MdHover.preview.canJump === 'true' &&
        r32MdHover.preview.role === 'tooltip',
      `R3-2：MD 悬停预览状态异常（${JSON.stringify(r32MdHover.preview)}）`,
    );
    assert(
      r32MdHover.preview.text.includes(`来源：《${r32MdTitle}》`) &&
        r32MdHover.preview.text.includes('核源对照甲') &&
        r32MdHover.preview.text.includes(`文件：${r32MdTitle}.md`) &&
        /版本：v1 · rev-[0-9a-f]+/.test(r32MdHover.preview.text) &&
        r32MdHover.preview.text.includes('位置：第 1 段') &&
        r32MdHover.preview.text.includes(`引句：${r32MdSentence}`) &&
        r32MdHover.preview.text.includes('点击、回车或轻触跳到原文证据') &&
        !r32MdHover.preview.text.includes('乙文本') &&
        !r32MdHover.preview.text.includes('附注说明'),
      `R3-2：MD 预览未给出准确来源/版本/页段/短引句（${JSON.stringify(r32MdHover.preview)}）`,
    );
    assert(
      r32MdHover.preview.left >= 0 &&
        r32MdHover.preview.top >= 0 &&
        r32MdHover.preview.right <= r32MdHover.preview.vw &&
        r32MdHover.preview.bottom <= r32MdHover.preview.vh,
      `R3-2：MD 预览浮层越出视口（${JSON.stringify(r32MdHover.preview)}）`,
    );

    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 移开鼠标后 MD 预览关闭',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );
    const r32TxtHover = await r32HoverChip(r32Q1, `${r32TxtTitle}.txt`, 'TXT 命中句');
    assert(
      r32TxtHover.preview &&
        r32TxtHover.preview.mode === 'live' &&
        r32TxtHover.preview.canJump === 'true' &&
        r32TxtHover.preview.text.includes(`来源：《${r32TxtTitle}》`) &&
        r32TxtHover.preview.text.includes(`文件：${r32TxtTitle}.txt`) &&
        r32TxtHover.preview.text.includes(`引句：${r32TxtSentence}`) &&
        r32TxtHover.preview.text.includes('位置：第 1 段') &&
        !r32TxtHover.preview.text.includes('甲文件'),
      `R3-2：TXT 预览串到同名数字的其他文件或原句（${JSON.stringify(r32TxtHover.preview)}）`,
    );
    const r32MdRev = /版本：v1 · (rev-[0-9a-f]+)/.exec(r32MdHover.preview.text)?.[1];
    const r32TxtRev = /版本：v1 · (rev-[0-9a-f]+)/.exec(r32TxtHover.preview.text)?.[1];
    assert(
      Boolean(r32MdRev && r32TxtRev && r32MdRev !== r32TxtRev),
      `R3-2：MD 与 TXT 版本修订未区分（${r32MdRev} / ${r32TxtRev}）`,
    );
    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 移开鼠标后 TXT 预览关闭',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );

    // 2) 第二问：CSV 命中单元格，悬停看行列与引句，单击一次跳证据且中栏不变
    const r32Q2 = '丙表格乙行';
    await r32Ask(r32Q2, 'R3-2 第二问 CSV 单元格完成');
    const r32DraftCsv = `R3-2中栏草稿-${nonce}`;
    await fillQaViaUi(r32DraftCsv);
    await r32ScrollChip(r32Q2, `${r32CsvTitle}.csv`, 'CSV 单元格');
    await r32ArmObserver();
    const r32CsvPt = await evaluate(`(() => {
      const chip = ${r32ChipFindJs(r32Q2, `${r32CsvTitle}.csv`)};
      if (!chip) return null;
      const r = chip.getBoundingClientRect();
      window.__r32HoverStart = performance.now();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert(r32CsvPt, 'R3-2：未定位 CSV 引用角标');
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: r32CsvPt.x,
      y: r32CsvPt.y,
      button: 'none',
      buttons: 0,
    });
    await waitFor(
      'R3-2 CSV 悬停 80ms 后出现预览',
      async () => await evaluate(`Boolean(document.querySelector('.cite-preview'))`),
      3000,
      30,
    );
    const r32CsvPreview = await r32ReadPreview();
    const r32CsvDelay = await evaluate(
      `(!window.__r32PreviewAdds || window.__r32PreviewAdds.length === 0) ? -1 : Math.round(window.__r32PreviewAdds[0] - window.__r32HoverStart)`,
    );
    assert(r32CsvDelay >= 75 && r32CsvDelay <= 165, `R3-2：CSV 悬停预览未在 75–165ms 内显示（${r32CsvDelay}ms）`);
    assert(
      r32CsvPreview.mode === 'live' &&
        r32CsvPreview.canJump === 'true' &&
        r32CsvPreview.text.includes(`文件：${r32CsvTitle}.csv`) &&
        r32CsvPreview.text.includes(`位置：${r32CsvLocator}`) &&
        r32CsvPreview.text.includes(`引句：${r32CsvQuote}`) &&
        /版本：v1 · rev-[0-9a-f]+/.test(r32CsvPreview.text),
      `R3-2：CSV 预览未给出真实行列与列名引句（${JSON.stringify(r32CsvPreview)}）`,
    );
    const r32CsvCenterBefore = await r32ReadCenter();
    assert(
      r32CsvCenterBefore.draft === r32DraftCsv &&
        r32CsvCenterBefore.turnCount === 2 &&
        r32CsvCenterBefore.lastQuestion === r32Q2 &&
        r32CsvCenterBefore.previewCount === 1,
      `R3-2：CSV 点击前中栏状态异常（${JSON.stringify(r32CsvCenterBefore)}）`,
    );
    await r32MouseClick(r32CsvPt.x, r32CsvPt.y);
    await r32WaitReaderText('丙表格乙行', 'R3-2 CSV 角标单击打开原文单元格');
    const r32CsvJump = await evaluate(`(() => {
      const locator = (document.querySelector('.reader-locator')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
      const cell = document.querySelector('.reader-table td[data-row="2"][data-col="1"]');
      const hitCells = Array.from(document.querySelectorAll('.reader-table td.is-hit')).map((el) => ({
        row: el.getAttribute('data-row'),
        col: el.getAttribute('data-col'),
        text: (el.textContent ?? '').trim(),
      }));
      return {
        locator,
        cellText: (cell?.textContent ?? '').trim(),
        cellHit: cell?.classList.contains('is-hit') ?? false,
        hitCells,
        version: (document.querySelector('.reader-version')?.textContent ?? '').trim(),
        previewCount: document.querySelectorAll('.cite-preview').length,
      };
    })()`);
    assert(
      r32CsvJump.locator === r32CsvLocator &&
        r32CsvJump.cellHit &&
        r32CsvJump.cellText === '丙表格乙行' &&
        r32CsvJump.hitCells.length === 1 &&
        r32CsvJump.hitCells[0].row === '2' &&
        r32CsvJump.hitCells[0].col === '1' &&
        /v1/.test(r32CsvJump.version) &&
        r32CsvJump.previewCount === 0,
      `R3-2：CSV 单击未定位到第 3 行第 2 列证据（${JSON.stringify(r32CsvJump)}）`,
    );
    const r32CsvCenterAfter = await r32ReadCenter();
    assert(
      r32CsvCenterAfter.readerOpen &&
        r32CsvCenterAfter.draft === r32DraftCsv &&
        r32CsvCenterAfter.turnCount === r32CsvCenterBefore.turnCount &&
        r32CsvCenterAfter.lastQuestion === r32CsvCenterBefore.lastQuestion &&
        Math.abs(r32CsvCenterAfter.scrollTop - r32CsvCenterBefore.scrollTop) <= 2,
      `R3-2：CSV 跳转改变了中栏内容/滚动/草稿（前 ${JSON.stringify(r32CsvCenterBefore)} 后 ${JSON.stringify(r32CsvCenterAfter)}）`,
    );
    await r13Press('Escape', { wait: 140 });
    await waitFor(
      'R3-2 CSV 跳转后 Esc 原路退回列表',
      async () =>
        await evaluate(`!document.querySelector('.reader') && Boolean(document.querySelector('.doc-list'))`),
      5000,
      60,
    );
    const r32CsvBack = await r32ReadCenter();
    assert(
      r32CsvBack.draft === r32DraftCsv &&
        r32CsvBack.turnCount === r32CsvCenterBefore.turnCount &&
        r32CsvBack.lastQuestion === r32CsvCenterBefore.lastQuestion &&
        Math.abs(r32CsvBack.scrollTop - r32CsvCenterBefore.scrollTop) <= 2,
      `R3-2：CSV 跳转后 Esc 退回改变了中栏内容/滚动/草稿（${JSON.stringify(r32CsvBack)}）`,
    );
    await evaluate(`document.activeElement?.blur()`);
    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 CSV 退回后无残留预览',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );

    // 3) 键盘即时预览，回车一次跳 MD 之外的 TXT 精确原句，Esc 退回且中栏滚动/草稿不动
    const r32DraftKb = `R3-2键盘草稿-${nonce}`;
    await fillQaViaUi(r32DraftKb);
    await r32ScrollChip(r32Q1, `${r32TxtTitle}.txt`, 'TXT 键盘');
    await evaluate(`document.activeElement?.blur()`);
    await sleep(60);
    await r13Press('Tab',{wait:100});
    await evaluate('document.activeElement?.blur()');
    await sleep(150);
    await r32ArmObserver();
    const r32FocusRes = await evaluate(`(() => {
      const chip = ${r32ChipFindJs(r32Q1, `${r32TxtTitle}.txt`)};
      if (!chip) return null;
      window.__r32HoverStart = performance.now();
      chip.focus();
      return {
        active: document.activeElement === chip,
        index: (chip.textContent ?? '').trim(),
      };
    })()`);
    assert(
      r32FocusRes && r32FocusRes.active,
      `R3-2：未能用键盘聚焦 TXT 引用角标（${JSON.stringify(r32FocusRes)}）`,
    );
    await waitFor(
      'R3-2 键盘聚焦后立即预览',
      async () => await evaluate(`Boolean(document.querySelector('.cite-preview'))`),
      3000,
      30,
    );
    const r32KbPreview = await r32ReadPreview();
    const r32KbDelay = await evaluate(
      `(!window.__r32PreviewAdds || window.__r32PreviewAdds.length === 0) ? -1 : Math.round(window.__r32PreviewAdds[0] - window.__r32HoverStart)`,
    );
    assert(r32KbDelay >= 0 && r32KbDelay < 75, `R3-2：键盘预览未在 75ms 内显示（${r32KbDelay}ms）`);
    assert(
      r32KbPreview.mode === 'live' &&
        r32KbPreview.text.includes(`文件：${r32TxtTitle}.txt`) &&
        r32KbPreview.text.includes(`引句：${r32TxtSentence}`) &&
        r32KbPreview.text.includes('位置：第 1 段') &&
        r32KbPreview.hint.includes('回车') &&
        !r32KbPreview.text.includes('甲文件'),
      `R3-2：键盘聚焦预览内容异常（${JSON.stringify(r32KbPreview)}）`,
    );
    const r32KbCenterBefore = await r32ReadCenter();
    assert(
      r32KbCenterBefore.draft === r32DraftKb &&
        r32KbCenterBefore.turnCount === 2 &&
        r32KbCenterBefore.scrollTop > 0 &&
        r32KbCenterBefore.previewCount === 1,
      `R3-2：键盘回车前中栏状态或滚动锚点异常（${JSON.stringify(r32KbCenterBefore)}）`,
    );
    await r13Press('Enter', { text: '\r', wait: 140 });
    await r32WaitReaderText(r32TxtSentence, 'R3-2 TXT 角标回车打开精确原句');
    const r32KbJump = await evaluate(`(() => ({
      locator: (document.querySelector('.reader-locator')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      version: (document.querySelector('.reader-version')?.textContent ?? '').trim(),
      previewCount: document.querySelectorAll('.cite-preview').length,
    }))()`);
    assert(
      r32KbJump.locator.includes('第 1 段') &&
        /v1/.test(r32KbJump.version) &&
        r32KbJump.previewCount === 0,
      `R3-2：回车未跳到版本化原句证据（${JSON.stringify(r32KbJump)}）`,
    );
    const r32KbCenterAfter = await r32ReadCenter();
    assert(
      r32KbCenterAfter.readerOpen &&
        r32KbCenterAfter.draft === r32DraftKb &&
        r32KbCenterAfter.turnCount === r32KbCenterBefore.turnCount &&
        r32KbCenterAfter.lastQuestion === r32KbCenterBefore.lastQuestion &&
        Math.abs(r32KbCenterAfter.scrollTop - r32KbCenterBefore.scrollTop) <= 2,
      `R3-2：回车跳转改变了中栏内容/滚动/草稿（前 ${JSON.stringify(r32KbCenterBefore)} 后 ${JSON.stringify(r32KbCenterAfter)}）`,
    );
    await r13Press('Escape', { wait: 140 });
    await waitFor(
      'R3-2 回车跳转后 Esc 原路退回并归焦角标',
      async () =>
        await evaluate(`(() => {
          if (document.querySelector('.reader') || !document.querySelector('.doc-list')) return false;
          const el = document.activeElement;
          if (!el || !el.classList.contains('cite')) return false;
          const loc = el.closest('.hit-item')?.querySelector('.hit-loc')?.textContent ?? '';
          return loc.includes(${JSON.stringify(`${r32TxtTitle}.txt`)});
        })()`),
      5000,
      50,
    );
    const r32KbBack = await r32ReadCenter();
    assert(
      r32KbBack.draft === r32DraftKb &&
        r32KbBack.turnCount === r32KbCenterBefore.turnCount &&
        r32KbBack.lastQuestion === r32KbCenterBefore.lastQuestion &&
        Math.abs(r32KbBack.scrollTop - r32KbCenterBefore.scrollTop) <= 2,
      `R3-2：Esc 退回改变了中栏内容/滚动/草稿（${JSON.stringify(r32KbBack)}）`,
    );
    await evaluate(`document.activeElement?.blur()`);
    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 键盘退回后无残留预览',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );

    // 4) 删除来源并导入同名同格式替代：旧答只留快照，点击不跳转到同名替代
    const r32Removed = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.doc-row')).find(
        (el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r32MdTitle)},
      );
      const btn = row?.querySelector('.doc-remove');
      if (!btn) return false;
      const originalConfirm = window.confirm;
      window.confirm = () => true;
      try {
        btn.click();
      } finally {
        window.confirm = originalConfirm;
      }
      return true;
    })()`);
    assert(r32Removed, 'R3-2：未找到 MD 来源移除按钮');
    await waitFor(
      'R3-2 删除 MD 来源后列表剩两份',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && !rows.some(
            (row) => (row.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r32MdTitle)},
          );
        })()`),
      10000,
    );
    await fsp.writeFile(
      r32MdPath,
      `# 核源对照甲\n\n${r32ReplacementSentence}\n\n附注说明：替代资料补充段落。\n`,
      'utf8',
    );
    await importViaUi(r32MdPath, r32MdTitle);
    await waitFor(
      'R3-2 同名同格式替代资料导入并勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const row = rows.find(
            (el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r32MdTitle)},
          );
          return rows.length === 3 &&
            Boolean(row) &&
            row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true';
        })()`),
      15000,
    );
    await r32MoveMouse(4, 4);
    const r32SnapHover = await r32HoverChip(r32Q1, `${r32MdTitle}.md`, '旧答快照');
    assert(
      r32SnapHover.preview &&
        r32SnapHover.preview.mode === 'snapshot' &&
        r32SnapHover.preview.canJump === 'false' &&
        r32SnapHover.preview.text.includes(`来源：《${r32MdTitle}》`) &&
        r32SnapHover.preview.text.includes(`文件：${r32MdTitle}.md`) &&
        /版本：v1 · rev-[0-9a-f]+/.test(r32SnapHover.preview.text) &&
        r32SnapHover.preview.text.includes('位置：第 1 段') &&
        r32SnapHover.preview.text.includes(`引句：${r32MdSentence}`) &&
        r32SnapHover.preview.text.includes('来源已移除') &&
        r32SnapHover.preview.text.includes('仅显示当时保存的引文') &&
        r32SnapHover.preview.text.includes('同名') &&
        r32SnapHover.preview.hint.includes('不跳转') &&
        !r32SnapHover.preview.text.includes('同名替代的新句子') &&
        !r32SnapHover.preview.text.includes('替代资料'),
      `R3-2：来源删除后旧答未保留快照或混入同名替代（${JSON.stringify(r32SnapHover.preview)}）`,
    );
    const r32SnapCenterBefore = await r32ReadCenter();
    await r32MouseClick(r32SnapHover.x, r32SnapHover.y);
    await waitFor(
      'R3-2 旧答快照点击后给出不跳转提示',
      async () =>
        await evaluate(`(() => {
          const text = (document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
          return text.includes('当时保存的引文') && text.includes('同名');
        })()`),
      4000,
      40,
    );
    await sleep(260);
    const r32SnapAfter = await evaluate(`(() => ({
      readerOpen: Boolean(document.querySelector('.reader')),
      hasDocList: Boolean(document.querySelector('.doc-list')),
      hasReplacement: Array.from(document.querySelectorAll('.doc-title')).some(
        (el) => (el.textContent ?? '').trim() === ${JSON.stringify(r32MdTitle)},
      ),
      toast: (document.querySelector('.toast')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      previewCount: document.querySelectorAll('.cite-preview').length,
    }))()`);
    const r32SnapCenterAfter = await r32ReadCenter();
    assert(
      !r32SnapAfter.readerOpen &&
        r32SnapAfter.hasDocList &&
        r32SnapAfter.hasReplacement &&
        r32SnapAfter.toast.includes('来源已移除') &&
        r32SnapAfter.toast.includes('未跳转到同名资料') &&
        r32SnapAfter.previewCount === 0,
      `R3-2：旧答快照点击误跳到同名替代或提示异常（${JSON.stringify(r32SnapAfter)}）`,
    );
    assert(
      r32SnapCenterAfter.draft === r32SnapCenterBefore.draft &&
        r32SnapCenterAfter.turnCount === r32SnapCenterBefore.turnCount &&
        r32SnapCenterAfter.lastQuestion === r32SnapCenterBefore.lastQuestion &&
        Math.abs(r32SnapCenterAfter.scrollTop - r32SnapCenterBefore.scrollTop) <= 2,
      `R3-2：旧答快照点击改变了中栏状态（前 ${JSON.stringify(r32SnapCenterBefore)} 后 ${JSON.stringify(r32SnapCenterAfter)}）`,
    );
    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 旧答快照点击后预览关闭',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );

    // 5) 手指触控：390 宽轻触角标一次打开左抽屉证据，再轻触关闭按钮收起，中栏草稿/滚动不变
    const r32DraftTouch = `R3-2手指草稿-${nonce}`;
    await fillQaViaUi(r32DraftTouch);
    await r14SetViewport(390, 844, { mobile: true, touch: true });
    await clickTab('问答');
    await waitFor(
      'R3-2 390 宽触控布局与问答就绪',
      async () =>
        await evaluate(`Boolean(document.querySelector('.qa-textarea')) && Boolean(document.querySelector('.qa-scroll'))`),
      5000,
    );
    await r32ScrollChip(r32Q2, `${r32CsvTitle}.csv`, 'CSV 触控');
    await r32ArmObserver();
    const r32TouchPt = await evaluate(`(() => {
      const chip = ${r32ChipFindJs(r32Q2, `${r32CsvTitle}.csv`)};
      if (!chip) return null;
      const r = chip.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        x: Math.round(x),
        y: Math.round(y),
        visible: r.width > 0 && r.height > 0 && x > 0 && y > 0 && x < innerWidth && y < innerHeight,
        hittable: Boolean(hit && (hit === chip || hit.closest('.cite') === chip)),
      };
    })()`);
    assert(
      r32TouchPt && r32TouchPt.visible && r32TouchPt.hittable,
      `R3-2：390 宽触控角标不可见或命中被遮挡（${JSON.stringify(r32TouchPt)}）`,
    );
    const r32TouchCenterBefore = await r32ReadCenter();
    assert(
      r32TouchCenterBefore.draft === r32DraftTouch &&
        r32TouchCenterBefore.turnCount === 2 &&
        r32TouchCenterBefore.lastQuestion === r32Q2 &&
        r32TouchCenterBefore.previewCount === 0,
      `R3-2：触控打开前中栏状态异常（${JSON.stringify(r32TouchCenterBefore)}）`,
    );
    await send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: r32TouchPt.x, y: r32TouchPt.y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
    });
    await sleep(40);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor(
      'R3-2 轻触角标一次打开左抽屉原文证据',
      async () =>
        await evaluate(`(() => {
          const drawer = document.querySelector('.drawer-layer .drawer.drawer-left');
          const reader = drawer?.querySelector('.reader');
          const hit = reader?.querySelector('.reader-table td.is-hit[data-row="2"][data-col="1"]');
          return Boolean(reader) && (hit?.textContent ?? '').trim() === '丙表格乙行';
        })()`),
      6000,
      60,
    );
    const r32TouchOpen = await evaluate(`(() => ({
      locator: (document.querySelector('.drawer-left .reader-locator')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      drawerClose: Boolean(document.querySelector('.mobile-tabs [data-panel="qa"]')),
      previewAdds: Array.isArray(window.__r32PreviewAdds) ? window.__r32PreviewAdds.length : -1,
      previewCount: document.querySelectorAll('.cite-preview').length,
    }))()`);
    assert(
      r32TouchOpen.locator === r32CsvLocator &&
        r32TouchOpen.drawerClose &&
        r32TouchOpen.previewAdds === 0 &&
        r32TouchOpen.previewCount === 0,
      `R3-2：手指轻触未一次直跳或误触发悬停预览（${JSON.stringify(r32TouchOpen)}）`,
    );
    const r32TouchCenterOpen = await r32ReadCenter();
    assert(
      r32TouchCenterOpen.draft === r32DraftTouch &&
        r32TouchCenterOpen.turnCount === r32TouchCenterBefore.turnCount &&
        r32TouchCenterOpen.lastQuestion === r32TouchCenterBefore.lastQuestion &&
        Math.abs(r32TouchCenterOpen.scrollTop - r32TouchCenterBefore.scrollTop) <= 2,
      `R3-2：触控打开抽屉改变了中栏内容/滚动/草稿（前 ${JSON.stringify(r32TouchCenterBefore)} 后 ${JSON.stringify(r32TouchCenterOpen)}）`,
    );
    const r32ClosePt = await evaluate(`(() => {
      const btn = document.querySelector('.mobile-tabs [data-panel="qa"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(r.width),
        h: Math.round(r.height),
        hittable: Boolean(hit && (hit === btn || btn.contains(hit) || hit.closest('[data-panel="qa"]') === btn)),
      };
    })()`);
    assert(
      r32ClosePt && r32ClosePt.hittable && r32ClosePt.w >= 44 && r32ClosePt.h >= 44,
      `R3-2：左抽屉关闭按钮触控热区或命中异常（${JSON.stringify(r32ClosePt)}）`,
    );
    await send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: r32ClosePt.x, y: r32ClosePt.y, radiusX: 2, radiusY: 2, force: 1, id: 2 }],
    });
    await sleep(40);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor(
      'R3-2 手指轻触关闭按钮收起左抽屉',
      async () => await evaluate(`!document.querySelector('.drawer-layer')`),
      5000,
      60,
    );
    const r32TouchCenterClosed = await r32ReadCenter();
    assert(
      r32TouchCenterClosed.draft === r32DraftTouch &&
        r32TouchCenterClosed.turnCount === r32TouchCenterBefore.turnCount &&
        r32TouchCenterClosed.lastQuestion === r32TouchCenterBefore.lastQuestion &&
        Math.abs(r32TouchCenterClosed.scrollTop - r32TouchCenterBefore.scrollTop) <= 2 &&
        !r32TouchCenterClosed.readerOpen,
      `R3-2：手指关闭抽屉后中栏内容/滚动/草稿异常（${JSON.stringify(r32TouchCenterClosed)}）`,
    );
    await r14SetViewport(1440, 900);
    await evaluate(`document.activeElement?.blur()`);
    await r32MoveMouse(4, 4);
    await sleep(600);

    // 6) 旧版引用与虚构编号：注入真实旧版无锚点引用与越界编号 99，刷新后角标只展示快照/拒绝跳转
    const r32Injected = await evaluate(`(async () => {
      const openDb = () => new Promise((resolve, reject) => {
        const req = indexedDB.open('xunye-db');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
      const request = (req) => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const db = await openDb();
      try {
        const notebooks = await request(
          db.transaction('notebooks', 'readonly').objectStore('notebooks').getAll(),
        );
        const nb = notebooks.find((n) => n.name === ${JSON.stringify(r32Notebook)});
        if (!nb) throw new Error('未找到 R3-2 测试学习本');
        const docRecords = await request(
          db.transaction('nb_docs', 'readonly').objectStore('nb_docs').index('notebookId').getAll(nb.id),
        );
        const docs = docRecords.map((d) => ({ id: d.id, title: d.title, type: d.type }));
        const txtDoc = docs.find((d) => d.title === ${JSON.stringify(r32TxtTitle)}) ?? docs[0];
        const csvDoc = docs.find((d) => d.title === ${JSON.stringify(r32CsvTitle)}) ?? docs[0];
        const tx = db.transaction('nb_workspaces', 'readwrite');
        const store = tx.objectStore('nb_workspaces');
        const record = await request(store.get(nb.id));
        if (!record) throw new Error('未找到 R3-2 工作区记录');
        const ws = record.workspace;
        const turns = Array.isArray(ws.qaTurns) ? ws.qaTurns.slice() : [];
        const csvTurn = turns.find((t) => t.question === ${JSON.stringify(r32Q2)});
        let validHit = null;
        for (const hit of csvTurn?.hits ?? []) {
          if (hit && hit.anchor && hit.snapshot) {
            validHit = hit;
            break;
          }
        }
        if (!validHit) {
          for (const t of turns) {
            for (const hit of t.hits ?? []) {
              if (hit && hit.anchor && hit.snapshot) {
                validHit = hit;
                break;
              }
            }
            if (validHit) break;
          }
        }
        if (!validHit) throw new Error('未找到可克隆的有效引用');
        const legacyText = '旧版回答时冻结的整段原文。';
        const legacyHit = {
          index: 1,
          chunkId: 'legacy-chunk-r32',
          docId: txtDoc.id,
          docTitle: txtDoc.title,
          heading: '旧版资料',
          text: legacyText,
          docType: txtDoc.type,
          locator: '第 1 段',
        };
        const fakeHit = { ...validHit, index: 99, docId: csvDoc.id };
        const legacyTurn = {
          id: 'r32-legacy-turn',
          question: '旧版引用测试',
          createdAt: Date.now(),
          mode: 'local_retrieval',
          notice: 'not_connected',
          hits: [legacyHit],
          retrievalMode: 'lexical',
          retrievalModeLabel: '词法检索模式',
        };
        const fakeTurn = {
          id: 'r32-fake-turn',
          question: '虚构编号测试',
          createdAt: Date.now() + 1,
          mode: 'local_retrieval',
          notice: 'not_connected',
          hits: [fakeHit],
          retrievalMode: 'lexical',
          retrievalModeLabel: '词法检索模式',
        };
        store.put({
          ...record,
          workspace: { ...ws, qaTurns: [...turns, legacyTurn, fakeTurn] },
          updatedAt: Date.now(),
        });
        await new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('写入事务中止'));
        });
        return { ok: true, injected: 2, docCount: docs.length };
      } finally {
        db.close();
      }
    })()`);
    assert(
      r32Injected && r32Injected.ok && r32Injected.injected === 2,
      `R3-2：旧版引用/虚构编号样本注入失败（${JSON.stringify(r32Injected)}）`,
    );
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-2 注入后刷新回读旧版与虚构引用',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          return name === ${JSON.stringify(r32Notebook)} &&
            turns.length >= 4 &&
            Boolean(document.querySelector('.doc-list')) &&
            Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    await clickTab('问答');
    await r32MoveMouse(4, 4);
    await waitFor(
      'R3-2 刷新后无残留预览',
      async () => !(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)),
      2000,
      30,
    );

    const r32LegacyHover = await r32HoverChip('旧版引用测试', `${r32TxtTitle}.txt`, '旧版引用');
    assert(
      r32LegacyHover.preview &&
        r32LegacyHover.preview.mode === 'snapshot' &&
        r32LegacyHover.preview.canJump === 'false' &&
        r32LegacyHover.preview.text.includes(`来源：《${r32TxtTitle}》`) &&
        r32LegacyHover.preview.text.includes('版本：旧版引用（无版本）') &&
        r32LegacyHover.preview.text.includes('位置：第 1 段') &&
        r32LegacyHover.preview.text.includes('引句：旧版回答时冻结的整段原文。') &&
        r32LegacyHover.preview.text.includes('旧版引用没有记录原文版本') &&
        r32LegacyHover.preview.hint.includes('不跳转'),
      `R3-2：旧版引用未只读旧答快照或伪造版本（${JSON.stringify(r32LegacyHover.preview)}）`,
    );
    await r32MouseClick(r32LegacyHover.x, r32LegacyHover.y);
    await waitFor(
      'R3-2 旧版引用点击后给出未定位提示',
      async () =>
        await evaluate(`(document.querySelector('.toast')?.textContent ?? '').includes('旧版引用没有记录原文版本')`),
      4000,
      40,
    );
    await sleep(220);
    const r32LegacyClick = await evaluate(`(() => ({
      readerOpen: Boolean(document.querySelector('.reader')),
      hasDocList: Boolean(document.querySelector('.doc-list')),
      draft: document.querySelector('.qa-textarea')?.value ?? '',
      previewCount: document.querySelectorAll('.cite-preview').length,
    }))()`);
    assert(
      !r32LegacyClick.readerOpen &&
        r32LegacyClick.hasDocList &&
        r32LegacyClick.previewCount === 0,
      `R3-2：旧版引用无版本锚点却跳转了原文（${JSON.stringify(r32LegacyClick)}）`,
    );

    const r32FakeChip = await evaluate(`(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const turn = turns.find(
        (t) => (t.querySelector('.qa-q-text')?.textContent ?? '').trim() === '虚构编号测试',
      );
      const chip = turn?.querySelector('.cite');
      if (!chip) return null;
      return {
        text: (chip.textContent ?? '').trim(),
        invalid: chip.classList.contains('cite-invalid'),
        aria: chip.getAttribute('aria-label') ?? '',
        dataInvalid: chip.getAttribute('data-cite-invalid') ?? '',
      };
    })()`);
    assert(
      r32FakeChip &&
        r32FakeChip.text === '99' &&
        r32FakeChip.invalid &&
        r32FakeChip.dataInvalid === 'true' &&
        r32FakeChip.aria.includes('引用编号无效'),
      `R3-2：虚构编号 99 未被标为校验失败（${JSON.stringify(r32FakeChip)}）`,
    );
    await r32MoveMouse(4, 4);
    const r32FakeHover = await r32HoverChip('虚构编号测试', `${r32CsvTitle}.csv`, '虚构编号');
    assert(
      r32FakeHover.preview &&
        r32FakeHover.preview.mode === 'invalid' &&
        r32FakeHover.preview.canJump === 'false' &&
        r32FakeHover.preview.status.includes('没能找到对应的原文') &&
        r32FakeHover.preview.text.includes('引用编号无效，未定位原文') &&
        !r32FakeHover.preview.text.includes('引句'),
      `R3-2：虚构编号预览未校验拒绝（${JSON.stringify(r32FakeHover.preview)}）`,
    );
    await r32MouseClick(r32FakeHover.x, r32FakeHover.y);
    await waitFor(
      'R3-2 虚构编号点击后提示无效且不跳转',
      async () =>
        await evaluate(`(document.querySelector('.toast')?.textContent ?? '').includes('引用编号无效，未定位原文')`),
      4000,
      40,
    );
    await sleep(220);
    const r32FakeClick = await evaluate(`(() => ({
      readerOpen: Boolean(document.querySelector('.reader')),
      hasDocList: Boolean(document.querySelector('.doc-list')),
      previewCount: document.querySelectorAll('.cite-preview').length,
    }))()`);
    assert(
      !r32FakeClick.readerOpen &&
        r32FakeClick.hasDocList &&
        r32FakeClick.previewCount === 0,
      `R3-2：虚构编号点击后跳转了原文（${JSON.stringify(r32FakeClick)}）`,
    );
    const r32DraftAfterReload = await evaluate(`document.querySelector('.qa-textarea')?.value ?? ''`);
    assert(
      r32DraftAfterReload === r32DraftTouch,
      `R3-2：刷新后中栏草稿未保留（${r32DraftAfterReload}）`,
    );

    // R3-3：三种问法、资料概览与三条建议随勾选更新、按本历史与确认清空、外发前确认与取消零请求
    const r33Notebook = `R3-3问法外发-${nonce}`;
    const r33Isolation = `R3-3隔离本-${nonce}`;
    const r33ATitle = `问法甲-${nonce}`;
    const r33BTitle = `问法乙-${nonce}`;
    const r33CTitle = `问法表-${nonce}`;
    const r33APath = path.join(profileDir, `${r33ATitle}.md`);
    const r33BPath = path.join(profileDir, `${r33BTitle}.txt`);
    const r33CPath = path.join(profileDir, `${r33CTitle}.csv`);
    const r33SentenceA = '命中率是指命中数除以全部被提醒的记录数。';
    const r33SentenceB = '反例：把未提醒记录也算进分母会误判，因此复盘时要保留原始分子与分母。';
    await fsp.writeFile(
      r33APath,
      `# 命中率口径\n\n${r33SentenceA}\n\n复核口径：分母为零时显示条件未定义，不写成 0%。\n`,
      'utf8',
    );
    await fsp.writeFile(
      r33BPath,
      `命中率复核要先确认分母口径。\n\n${r33SentenceB}\n`,
      'utf8',
    );
    await fsp.writeFile(r33CPath, `编号,结论\n1,甲行结论\n2,乙行结论\n`, 'utf8');

    const r33ReadPersistedWs = async () =>
      await evaluate(`new Promise((resolve, reject) => {
        const req = indexedDB.open('xunye-db');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction(['kv', 'notebooks', 'nb_workspaces'], 'readonly');
            const activeReq = tx.objectStore('kv').get('xunye.meta.activeNotebook');
            const nbReq = tx.objectStore('notebooks').getAll();
            const wsReq = tx.objectStore('nb_workspaces').getAll();
            tx.oncomplete = () => {
              const activeId = activeReq.result?.value;
              const records = wsReq.result ?? [];
              const notebooks = nbReq.result ?? [];
              const activeNb = notebooks.find((n) => n.id === activeId) ?? notebooks.find((n) => n.isDefault) ?? notebooks[0];
              const nb = activeNb ?? null;
              const rec = records.find((r) => r.notebookId === (nb && nb.id)) ?? records.find((r) => r.notebookId === activeId);
              const ws = rec?.workspace ?? null;
              resolve(ws ? {
                notebookId: rec.notebookId,
                name: nb?.name ?? '',
                checkedDocIds: ws.checkedDocIds ?? [],
                qaMode: ws.qaMode ?? '',
                qaDraft: ws.qaDraft ?? '',
                turns: (ws.qaTurns ?? []).length,
                revealed: (ws.qaTurns ?? []).map((t) => Boolean(t.revealed)),
              } : null);
              db.close();
            };
            tx.onerror = () => reject(tx.error || new Error('读取工作区失败'));
          } catch (err) {
            reject(err);
          }
        };
      })`);
    console.log('界面检查 · 问法与历史');
    const r33ReadOverview = async () =>
      await evaluate(`(() => ({
        count: document.querySelector('[data-qa-history-count]')?.getAttribute('data-qa-history-count') ?? '',
        summary: (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        suggestions: Array.from(document.querySelectorAll('[data-qa-suggestion]')).map((el) => (el.textContent ?? '').trim()),
        activeMode: document.querySelector('.qa-mode-btn.is-active')?.getAttribute('data-qa-mode-option') ?? '',
        checkedFoot: (document.querySelector('[data-qa-scope]')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim(),
      }))()`);
    const r33Ask = async (question, mode, label) => {
      const before = await evaluate(
        `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
      );
      const modeClicked = await evaluate(`(() => {
        document.querySelector('[data-mode-trigger]')?.click();
        const btn = document.querySelector('[data-qa-mode-option="${mode}"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(modeClicked, `R3-3：未找到问法按钮 ${mode}`);
      await waitFor(
        `R3-3 问法切换到 ${mode}`,
        async () =>
          await evaluate(
            `document.querySelector('[data-qa-mode-option="${mode}"]')?.getAttribute('aria-pressed') === 'true'`,
          ),
        3000,
        30,
      );
      await fillQaViaUi(question);
      const sent = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(sent, `R3-3：未能提交问题“${question}”`);
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return turns.length > ${before} && !document.querySelector('.qa-turn-pending');
          })()`),
        15000,
        60,
      );
    };
    const r33ReadLastTurn = async () =>
      await evaluate(`(() => {
        const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
        const turn = turns[turns.length - 1];
        if (!turn) return null;
        const localCard = turn.querySelector('.qa-local-answer');
        return {
          count: turns.length,
          question: (turn.querySelector('.qa-q-text')?.textContent ?? '').trim(),
          modeTag: (turn.querySelector('.qa-mode-tag')?.textContent ?? '').trim(),
          modeAttr: turn.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode') ?? '',
          firstTag: (turn.querySelector('.qa-turn-meta .tag')?.textContent ?? '').trim(),
          localMode: localCard?.getAttribute('data-local-mode') ?? '',
          localRevealed: localCard?.getAttribute('data-think-revealed') ?? '',
          localText: (localCard?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          notice: Array.from(turn.querySelectorAll('.notice, [data-qa-offline]')).map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim()).join(' | '),
          hasAi: Boolean(turn.querySelector('.ai-flag')),
          hasRevealBtn: Boolean(turn.querySelector('.qa-think-reveal')),
          hasRevealedBlock: Boolean(turn.querySelector('.qa-think-revealed')),
          consentOpen: Boolean(document.querySelector('.qa-consent')),
        };
      })()`);
    const r33ToggleDoc = async (title, label) => {
      const prev = await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.doc-row')).find(
          (el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(title)},
        );
        const box = row?.querySelector('.checkbox-hit');
        if (!box) return null;
        const before = box.getAttribute('aria-checked');
        box.click();
        return before;
      })()`);
      assert(prev !== null, `R3-3：未找到资料《${title}》的勾选框`);
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const row = Array.from(document.querySelectorAll('.doc-row')).find(
              (el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(title)},
            );
            return row?.querySelector('.checkbox-hit')?.getAttribute('aria-checked') !== ${JSON.stringify(prev)};
          })()`),
        5000,
        40,
      );
    };

    await createNotebookViaUi(r33Notebook);
    await waitFor(
      'R3-3 新建问法测试学习本就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Notebook)} && document.querySelectorAll('.doc-row').length === 0;
        })()`),
      15000,
    );
    await clickTab('问答');
    await waitFor(
      'R3-3 空本初始概览与模式就绪',
      async () => await evaluate(`Boolean(document.querySelector('[data-qa-overview]')) && Boolean(document.querySelector('.qa-textarea'))`),
      8000,
    );
    const r33EmptyOverview = await r33ReadOverview();
    assert(
      r33EmptyOverview.summary.includes('尚未勾选资料') &&
        r33EmptyOverview.suggestions.length === 0 &&
        r33EmptyOverview.activeMode === 'brief' &&
        r33EmptyOverview.count === '0',
      `R3-3：空本初始概览或默认问法异常（${JSON.stringify(r33EmptyOverview)}）`,
    );

    await importViaUi(r33APath, r33ATitle);
    await importViaUi(r33BPath, r33BTitle);
    await importViaUi(r33CPath, r33CTitle);
    await clickTab('问答');
    await waitFor(
      'R3-3 三份问法资料导入并勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const titles = rows.map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim());
          return rows.length === 3 &&
            titles.includes(${JSON.stringify(r33ATitle)}) &&
            titles.includes(${JSON.stringify(r33BTitle)}) &&
            titles.includes(${JSON.stringify(r33CTitle)}) &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
    );
    const r33Overview3 = await r33ReadOverview();
    assert(
      r33Overview3.summary.includes('已勾选 3 份资料') &&
        r33Overview3.summary.includes('Markdown 1 份') &&
        r33Overview3.summary.includes('表格 1 份') &&
        r33Overview3.checkedFoot.includes('依据 3 份资料') &&
        r33Overview3.suggestions.length === 3 &&
        r33Overview3.suggestions.some((text) => text.includes(r33ATitle)) &&
        r33Overview3.suggestions.some((text) => text.includes(r33BTitle)) &&
        r33Overview3.suggestions.some((text) => text.includes(r33CTitle)),
      `R3-3：三份勾选后的资料概览或三条建议异常（${JSON.stringify(r33Overview3)}）`,
    );

    // 1) 简答 / 从头讲 / 先让我想 三种问法
    const r33Question = '命中率口径';
    await r33Ask(r33Question, 'brief', 'R3-3 简答回合完成');
    const r33Brief = await r33ReadLastTurn();
    assert(
      r33Brief.modeAttr === 'brief' &&
        r33Brief.modeTag === '简答' &&
        r33Brief.firstTag === '从原文查找' &&
        r33Brief.localMode === 'brief' &&
        r33Brief.localText.includes(r33SentenceA) &&
        r33Brief.notice.includes('AI 暂时没连上，先看原文里最相关的几句') &&
        r33Brief.notice.includes('未发送') === false &&
        !r33Brief.hasAi &&
        !r33Brief.consentOpen &&
        r33Brief.localText.includes('资料里最相关的原句'),
      `R3-3：简答模式未给出短答或假称生成（${JSON.stringify(r33Brief)}）`,
    );
    await r33Ask(r33Question, 'explain', 'R3-3 从头讲回合完成');
    const r33Explain = await r33ReadLastTurn();
    assert(
      r33Explain.modeAttr === 'explain' &&
        r33Explain.modeTag === '从头讲' &&
        r33Explain.localMode === 'explain' &&
        r33Explain.localText.includes('不一定直接回答问题') &&
        r33Explain.localText.includes(r33SentenceA) &&
        (r33Explain.localText.includes('命中率复核要先确认分母口径') || r33Explain.localText.includes(r33SentenceB)) &&
        !r33Explain.hasAi,
      `R3-3：从头讲模式未按原文分步梳理（${JSON.stringify(r33Explain)}）`,
    );
    await r33Ask(r33Question, 'think', 'R3-3 先让我想回合完成');
    const r33ThinkBefore = await r33ReadLastTurn();
    assert(
      r33ThinkBefore.modeAttr === 'think' &&
        r33ThinkBefore.modeTag === '先让我想' &&
        r33ThinkBefore.localMode === 'think' &&
        r33ThinkBefore.localRevealed === 'false' &&
        r33ThinkBefore.localText.includes('先看《') &&
        r33ThinkBefore.localText.includes('看原句') && r33ThinkBefore.localText.includes('让 AI 讲') &&
        !r33ThinkBefore.localText.includes(r33SentenceA) &&
        r33ThinkBefore.hasRevealBtn &&
        !r33ThinkBefore.hasRevealedBlock,
      `R3-3：先让我想泄露原句或缺少引导和揭示按钮（${JSON.stringify(r33ThinkBefore)}）`,
    );
    const r33ThinkBtn = await evaluate(`(() => {
      const btn = document.querySelector('.qa-think-reveal');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    assert(
      r33ThinkBtn && r33ThinkBtn.w >= 32 && r33ThinkBtn.h >= 32,
      `R3-3：揭示按钮尺寸不足（${JSON.stringify(r33ThinkBtn)}）`,
    );
    await evaluate(`document.querySelector('.qa-think-reveal')?.click()`);
    await waitFor(
      'R3-3 明确点击后揭示参考要点',
      async () =>
        await evaluate(`(() => {
          const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
          const card = turn?.querySelector('.qa-local-answer[data-local-mode="think"]');
          return card?.getAttribute('data-think-revealed') === 'true' &&
            Boolean(turn?.querySelector('.qa-think-revealed')) &&
            !turn?.querySelector('.qa-think-reveal');
        })()`),
      5000,
      40,
    );
    const r33ThinkAfter = await r33ReadLastTurn();
    assert(
      r33ThinkAfter.hasRevealedBlock &&
        r33ThinkAfter.localRevealed === 'true' &&
        r33ThinkAfter.localText.includes('资料里最相关的原句') &&
        r33ThinkAfter.localText.includes(r33SentenceA),
      `R3-3：揭示后未显示参考要点（${JSON.stringify(r33ThinkAfter)}）`,
    );

    // 2) 资料概览与三条建议随实际勾选更新
    await r33ToggleDoc(r33CTitle, 'R3-3 取消勾选表格资料');
    await waitFor(
      'R3-3 勾选两文字资料后概览更新',
      async () => {
        const o = await r33ReadOverview();
        return o.summary.includes('已勾选 2 份资料') && !o.summary.includes('表格 1 份');
      },
      5000,
      40,
    );
    const r33Overview2 = await r33ReadOverview();
    assert(
      r33Overview2.suggestions.length === 3 &&
        !r33Overview2.suggestions.some((text) => text.includes(r33CTitle)) &&
        r33Overview2.checkedFoot.includes('依据 2 份资料') &&
        JSON.stringify(r33Overview2.suggestions) !== JSON.stringify(r33Overview3.suggestions),
      `R3-3：取消勾选表格后建议未更新（${JSON.stringify(r33Overview2)}）`,
    );
    await r33ToggleDoc(r33BTitle, 'R3-3 取消勾选乙文字资料');
    await waitFor(
      'R3-3 仅勾选一份资料后概览更新',
      async () => (await r33ReadOverview()).summary.includes('已勾选 1 份资料'),
      5000,
      40,
    );
    const r33Overview1 = await r33ReadOverview();
    assert(
      r33Overview1.suggestions.length === 3 &&
        r33Overview1.suggestions.every((text) => !text.includes(r33BTitle) && !text.includes(r33CTitle)) &&
        r33Overview1.suggestions.some((text) => text.includes(r33ATitle)) &&
        r33Overview1.checkedFoot.includes('依据 1 份资料'),
      `R3-3：仅勾选甲资料后三条建议未更新（${JSON.stringify(r33Overview1)}）`,
    );
    await r33ToggleDoc(r33BTitle, 'R3-3 重新勾选乙文字资料');
    await waitFor(
      'R3-3 恢复勾选两份资料',
      async () => (await r33ReadOverview()).summary.includes('已勾选 2 份资料'),
      5000,
      40,
    );
    const r33SuggestionClick = await r33ReadOverview();
    await evaluate("document.querySelector('[data-top-more]').click()");
    await waitFor('提问记录菜单',async()=>await evaluate("!!document.querySelector('[data-history]')"));
    await evaluate("document.querySelector('[data-history]').click()");
    await waitFor('建议可点', async () => evaluate(`document.querySelector('[data-qa-suggestion="1"]')?.getClientRects().length`));
    await evaluate(`document.querySelector('[data-qa-suggestion="1"]').click()`);
    await waitFor('建议只增加一次提问，先想时不发请求、不提前揭示', async () =>
      await evaluate(`(() => {
        const turns = document.querySelectorAll('[data-qa-turn-id]');
        return turns.length === 4 && turns[3].querySelector('.qa-q-text').textContent === ${JSON.stringify(r33SuggestionClick.suggestions[0])} &&
          turns[3].querySelector('[data-local-mode="think"][data-think-revealed="false"]') &&
          document.querySelector('.qa-textarea').value === '' && !document.querySelector('.qa-consent');
      })()`),
    );
    assert(r33Mock.chatRequests.length === 0, '先想不应发起生成请求');
    await waitFor(
      'R3-3 勾选/问法/揭示状态落盘',
      async () => {
        const persisted = await r33ReadPersistedWs();
        return (
          persisted &&
          persisted.name === r33Notebook &&
          persisted.checkedDocIds.length === 2 &&
          persisted.qaMode === 'think' &&
          persisted.turns === 4 &&
          persisted.revealed[2] === true && !persisted.revealed[3]
        );
      },
      8000,
      100,
    );

    // 3) 刷新回读：三种问法历史、揭示状态、问法与勾选均按本保存
    await send('Page.reload', { ignoreCache: true });
    try {
      await waitFor(
        'R3-3 刷新后四回合历史与揭示状态回读',
        async () =>
          await evaluate(`(() => {
            const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
            const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
            const lastCard = turns[2]?.querySelector('.qa-local-answer[data-local-mode="think"]');
            const modes = turns.map((t) => t.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode') ?? '');
            const summary = (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
            return name === ${JSON.stringify(r33Notebook)} &&
              turns.length === 4 &&
              modes.join(',') === 'brief,explain,think,think' &&
              turns[3].querySelector('.qa-q-text').textContent === ${JSON.stringify(r33SuggestionClick.suggestions[0])} &&
              lastCard?.getAttribute('data-think-revealed') === 'true' &&
              summary.includes('已勾选 2 份资料') &&
              document.querySelector('[data-qa-mode-option="think"]')?.getAttribute('aria-pressed') === 'true';
          })()`),
        25000,
        100,
      );
    } catch (err) {
      const r33Debug = await evaluate(`(() => ({
        name: (document.querySelector('.nb-current-name')?.textContent ?? '').trim(),
        turns: Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).map((t) => ({
          mode: t.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode') ?? '',
          revealed: t.querySelector('.qa-local-answer')?.getAttribute('data-think-revealed') ?? '',
        })),
        summary: (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        active: document.querySelector('.qa-mode-btn.is-active')?.getAttribute('data-qa-mode-option') ?? '',
        body: (document.body.innerText ?? '').slice(0, 260),
      }))()`);
      throw new Error(`${err.message} | 诊断=${JSON.stringify(r33Debug)} | 页面异常=${pageErrors.slice(-2).join(' ; ')}`);
    }
    // 4) 按本保存隔离：新建空本历史为 0，切回后原历史仍在
    await createNotebookViaUi(r33Isolation);
    await waitFor(
      'R3-3 隔离本历史与概览独立',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Isolation)} &&
            document.querySelectorAll('.doc-row').length === 0 &&
            document.querySelectorAll('.qa-turn').length === 0 &&
            (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').includes('尚未勾选资料') &&
            document.querySelector('[data-qa-mode-option="brief"]')?.getAttribute('aria-pressed') === 'true';
        })()`),
      15000,
      80,
    );
    await switchToNotebook(r33Notebook);
    await waitFor(
      'R3-3 切回原学习本历史仍为四回合',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          return turns.length === 4 &&
            (document.querySelector('[data-qa-history-count]')?.textContent ?? '').includes('4') &&
            document.querySelectorAll('.doc-row').length === 3 &&
            document.querySelector('[data-qa-mode-option="think"]')?.getAttribute('aria-pressed') === 'true';
        })()`),
      15000,
      80,
    );

    // 5) 联网生成前外发确认（仅用 CDP 本地测试桩模拟已连接；不接触真实上游）
    r33Mock.statusConnected = true;
    r33Mock.chatResponse = {
      text: '本地模拟回答：条件未定义时不能写成 0% [1]。',
      model: 'local-mock-model',
    };
    r33Mock.chatRequests.length = 0;
    const r33StatusBefore = r33Mock.statusFulfilled;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-3 模拟已连接刷新就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Notebook)} &&
            Boolean(document.querySelector('.qa-textarea')) &&
            Boolean(document.querySelector('[data-qa-overview]'));
        })()`),
      25000,
      100,
    );
    await waitFor(
      'R3-3 状态接口命中本地测试桩',
      async () => r33Mock.statusFulfilled > r33StatusBefore,
      5000,
      50,
    );
    await sleep(160);
    const r33ConsentQuestion = '条件未定义';
    const r33TurnsBeforeConsent = await evaluate(
      `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
    );
    await evaluate("document.querySelector('[data-mode-trigger]').click()"); await evaluate(`document.querySelector('[data-qa-mode-option="explain"]')?.click()`);
    await waitFor(
      'R3-3 外发前切换到从头讲',
      async () =>
        await evaluate(
          `document.querySelector('[data-qa-mode-option="explain"]')?.getAttribute('aria-pressed') === 'true'`,
        ),
      3000,
      30,
    );
    await fillQaViaUi(r33ConsentQuestion);
    await evaluate(`document.querySelector('.qa-send')?.click()`);
    await waitFor(
      'R3-3 联网生成前出现外发确认清单',
      async () =>
        await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
      10000,
      60,
    );
    const expandConsent = async () => {
      const initial = await evaluate(`(() => {
        const modal = document.querySelector('.qa-consent');
        const more = modal.querySelector('[data-consent-details]');
        const brief = modal.querySelector('[data-consent-brief]');
        const count = modal.querySelector('[data-consent-count]').textContent.trim();
        return modal.matches(':modal') && !more.open && !modal.querySelector('[data-consent-whole]').checked &&
          modal.querySelector('[data-consent-book]')?.textContent.includes('这本不再问') && !(JSON.parse(localStorage.getItem('xunye:send-grants:v1') || '{}').books || []).length &&
          !modal.querySelector('.qa-consent-list').getClientRects().length &&
          brief.innerText.includes(count + ' 段相关原文，不发整份资料。') && more.querySelector('summary').textContent.includes('看内容') &&
          document.activeElement.matches('.qa-consent-cancel');
      })()`);
      assert(initial, '首次确认必须显示准确份数、默认不发全文，焦点落在取消');
      await evaluate("document.querySelector('[data-consent-details] > summary').click()");
      await waitFor('展开完整发送清单', async () => evaluate("document.querySelector('[data-consent-whole]').getClientRects().length > 0 && document.querySelector('[data-consent-recipient]').getClientRects().length > 0"));
    };
    await expandConsent();
    const r33Consent = await evaluate(`(() => {
      const modal = document.querySelector('.qa-consent');
      const whole = modal?.querySelector('[data-consent-whole]');
      return {
        question: (modal?.querySelector('[data-consent-question]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        count: (modal?.querySelector('[data-consent-count]')?.textContent ?? '').trim(),
        summary: (modal?.querySelector('[data-consent-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        recipient: (modal?.querySelector('[data-consent-recipient]')?.textContent ?? '').trim(),
        purpose: (modal?.querySelector('[data-consent-purpose]')?.textContent ?? '').trim(),
        wholeChecked: whole instanceof HTMLInputElement ? whole.checked : null,
        cancelFocused: document.activeElement?.classList.contains('qa-consent-cancel') ?? false,
        excerpts: Array.from(modal?.querySelectorAll('.qa-consent-excerpt') ?? []).map((el) => ({
          head: (el.querySelector('.qa-consent-excerpt-head')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          text: (el.querySelector('.qa-consent-text')?.textContent ?? '').trim(),
        })),
      };
    })()`);
    assert(
      r33Consent.question.includes(r33ConsentQuestion) &&
        r33Consent.excerpts.length === 1 &&
        r33Consent.count === '1' &&
        r33Consent.summary.includes('1 个具体片段') &&
        r33Consent.summary.includes('合计') &&
        r33Consent.summary.includes('从头讲') &&
        r33Consent.excerpts[0].text.includes('条件未定义') &&
        r33Consent.excerpts[0].head.includes(`${r33ATitle}.md`) &&
        r33Consent.excerpts[0].head.includes('v1'),
      `R3-3：外发确认未展示准确问题与具体片段/数量（${JSON.stringify(r33Consent)}）`,
    );
    assert(
      r33Consent.recipient.includes('循页服务器 →') && !r33Consent.recipient.includes('/api/chat') &&
        r33Consent.recipient.includes('local-mock-model') &&
        r33Consent.purpose.includes('仅用于') &&
        !r33Consent.purpose.includes('不用于训练') && r33Consent.purpose.includes('整理本次回答'),
      `R3-3：外发确认未展示接收方与用途（${JSON.stringify(r33Consent)}）`,
    );
    assert(
      r33Consent.wholeChecked === false && r33Consent.cancelFocused,
      `R3-3：整本外发未默认关闭或焦点未落在取消（${JSON.stringify(r33Consent)}）`,
    );
    // 勾选整本外发后清单如实变为两份资料全文；再取消勾选回到默认关闭
    await evaluate(`document.querySelector('[data-consent-whole]')?.click()`);
    await waitFor(
      'R3-3 开启整本外发后清单更新为两份全文',
      async () =>
        await evaluate(`(() => {
          const texts = Array.from(document.querySelectorAll('.qa-consent-text')).map((el) => el.textContent ?? '');
          return document.querySelector('[data-consent-whole]')?.checked === true &&
            texts.length === 2 &&
            texts.some((t) => t.includes('命中率是指')) &&
            texts.some((t) => t.includes('命中率复核')) &&
            (document.querySelector('.qa-consent')?.textContent ?? '').includes('整本全文');
        })()`),
      5000,
      50,
    );
    await evaluate(`document.querySelector('[data-consent-whole]')?.click()`);
    await waitFor(
      'R3-3 关闭整本外发恢复具体片段',
      async () =>
        await evaluate(`document.querySelector('[data-consent-whole]')?.checked === false &&
          document.querySelectorAll('.qa-consent-excerpt').length === 1 &&
          !(document.querySelector('.qa-consent')?.textContent ?? '').includes('整本全文')`),
      5000,
      50,
    );
    // 取消：直接改用本地检索，不得发出任何 /api/chat/stream 请求
    await evaluate(`document.querySelector('.qa-consent-cancel')?.click()`);
    await waitFor(
      'R3-3 取消外发后本地回合出现且弹层关闭',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          return turns.length === ${r33TurnsBeforeConsent + 1} && !document.querySelector('.qa-consent');
        })()`),
      10000,
      60,
    );
    const r33CancelTurn = await r33ReadLastTurn();
    assert(
      r33Mock.chatRequests.length === 0 &&
        r33CancelTurn.modeAttr === 'explain' &&
        r33CancelTurn.notice.includes('没有发送问题或资料') &&
        r33CancelTurn.notice.includes('以上内容来自本机') &&
        r33CancelTurn.localMode === 'explain' &&
        !r33CancelTurn.hasAi,
      `R3-3：取消外发后仍发起了请求或未走本地检索（请求 ${JSON.stringify(r33Mock.chatRequests)} / 回合 ${JSON.stringify(r33CancelTurn)}）`,
    );
    // 确认：只发送清单列出的 1 个具体片段（非整本），并明确标注 AI 生成
    const r33TurnsBeforeConfirm = await evaluate(
      `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
    );
    await evaluate("document.querySelector('[data-mode-trigger]').click()"); await evaluate(`document.querySelector('[data-qa-mode-option="brief"]')?.click()`);
    await waitFor(
      'R3-3 外发前切换到简答',
      async () =>
        await evaluate(
          `document.querySelector('[data-qa-mode-option="brief"]')?.getAttribute('aria-pressed') === 'true'`,
        ),
      3000,
      30,
    );
    await fillQaViaUi(r33ConsentQuestion);
    await evaluate(`document.querySelector('.qa-send')?.click()`);
    await waitFor(
      'R3-3 再次出现外发确认',
      async () => await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
      10000,
      60,
    );
    const r33ConfirmCount = await evaluate(
      `document.querySelector('[data-consent-count]')?.textContent?.trim() ?? ''`,
    );
    assert(r33ConfirmCount === '1', `R3-3：确认前片段数量异常（${r33ConfirmCount}）`);
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await waitFor(
      'R3-3 确认后发送并显示 AI 标识回答',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          const last = turns[turns.length - 1];
          return turns.length === ${r33TurnsBeforeConfirm + 1} &&
            !document.querySelector('.qa-consent') &&
            Boolean(last?.querySelector('.ai-flag')) &&
            (last?.querySelector('.qa-answer')?.textContent ?? '').includes('本地模拟回答');
        })()`),
      10000,
      60,
    );
    assert(
      r33Mock.chatRequests.length === 1 &&
        r33Mock.chatRequests[0].url.endsWith('/api/chat/stream') &&
        r33Mock.legacyChatRequests.length === 0,
      `R3-3：确认后应恰好发起 1 次 /api/chat/stream 请求（实际 ${JSON.stringify(r33Mock.chatRequests)} / 旧接口 ${r33Mock.legacyChatRequests.length}）`,
    );
    let r33SentBody = null;
    try {
      r33SentBody = JSON.parse(r33Mock.chatRequests[0].postData);
    } catch {
      r33SentBody = null;
    }
    const r33UserPayload = Array.isArray(r33SentBody?.messages)
      ? r33SentBody.messages.find((m) => m.role === 'user')?.content ?? ''
      : '';
    assert(
      r33UserPayload.includes(r33ConsentQuestion) &&
        (r33UserPayload.match(/原文：/g) ?? []).length === 1 &&
        r33UserPayload.includes('条件未定义') &&
        !r33UserPayload.includes('命中率复核要先确认分母口径'),
      `R3-3：确认后实际发送内容与清单不一致或误发整本（${r33UserPayload.slice(0, 260)}）`,
    );
    await waitFor(
      'R3-3 联网生成回合落盘',
      async () => {
        const persisted = await r33ReadPersistedWs();
        return persisted && persisted.name === r33Notebook && persisted.turns === 6;
      },
      8000,
      100,
    );
    // 关闭本地测试桩并刷新回真实未连接状态：仍不假称生成、不发 /api/chat
    r33Mock.statusConnected = false;
    r33Mock.chatResponse = null;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-3 恢复未连接状态并回读历史',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Notebook)} &&
            document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length === 6 &&
            Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    await sleep(160);
    await r33Ask('命中率复核', 'brief', 'R3-3 未连接时本地检索回合完成');
    const r33OfflineTurn = await r33ReadLastTurn();
    assert(
      r33Mock.chatRequests.length === 1 &&
        r33OfflineTurn.notice.includes('AI 暂时没连上，先看原文里最相关的几句') &&
        r33OfflineTurn.localMode === 'brief' &&
        !r33OfflineTurn.hasAi &&
        !r33OfflineTurn.consentOpen,
      `R3-3：未连接时假称生成、弹出外发确认或发起请求（${JSON.stringify(r33OfflineTurn)}）`,
    );

    // 6) 按本历史清空：先取消保留，再确认清空当前学习本并刷新持久化
    const r33TurnsBeforeClear = await evaluate(
      `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`,
    );
    assert(r33TurnsBeforeClear === 7, `R3-3：清空前历史条数异常（${r33TurnsBeforeClear}）`);
    await evaluate(`document.querySelector('[data-qa-clear-history]')?.click()`);
    await waitFor(
      'R3-3 清空历史确认弹层出现',
      async () => await evaluate(`Boolean(document.querySelector('.qa-clear-layer'))`),
      4000,
      40,
    );
    const r33ClearDialog = await evaluate(`(() => ({
      text: (document.querySelector('.qa-clear-layer')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      cancelFocused: document.activeElement?.classList.contains('qa-clear-cancel') ?? false,
    }))()`);
    assert(
      r33ClearDialog.text.includes(r33Notebook) &&
        r33ClearDialog.text.includes('7') &&
        r33ClearDialog.text.includes('其他学习本不受影响') &&
        r33ClearDialog.cancelFocused,
      `R3-3：清空历史确认弹层信息不完整（${JSON.stringify(r33ClearDialog)}）`,
    );
    await evaluate(`document.querySelector('.qa-clear-cancel')?.click()`);
    await waitFor(
      'R3-3 取消清空历史后弹层关闭',
      async () => await evaluate(`!document.querySelector('.qa-clear-layer')`),
      4000,
      40,
    );
    assert(
      (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 7,
      'R3-3：取消清空历史却删除了记录',
    );
    await evaluate(`document.querySelector('[data-qa-clear-history]')?.click()`);
    await waitFor(
      'R3-3 再次打开清空确认',
      async () => await evaluate(`Boolean(document.querySelector('.qa-clear-layer'))`),
      4000,
      40,
    );
    await evaluate(`document.querySelector('.qa-clear-confirm')?.click()`);
    await waitFor(
      'R3-3 确认后仅清空当前学习本历史',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          const count = document.querySelector('[data-qa-history-count]')?.getAttribute('data-qa-history-count');
          const summary = (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
          return turns.length === 0 &&
            count === '0' &&
            Boolean(document.querySelector('.qa-empty')) &&
            summary.includes('已勾选 2 份资料') &&
            (document.querySelector('.toast')?.textContent ?? '').includes('已清空当前学习本');
        })()`),
      5000,
      50,
    );
    await waitFor(
      'R3-3 清空历史结果落盘',
      async () => {
        const persisted = await r33ReadPersistedWs();
        return (
          persisted &&
          persisted.name === r33Notebook &&
          persisted.turns === 0 &&
          persisted.checkedDocIds.length === 2
        );
      },
      8000,
      100,
    );
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-3 刷新后确认清空结果按本持久化',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Notebook)} &&
            document.querySelectorAll('.qa-turn').length === 0 &&
            document.querySelector('[data-qa-history-count]')?.getAttribute('data-qa-history-count') === '0' &&
            (document.querySelector('[data-qa-overview-summary]')?.textContent ?? '').includes('已勾选 2 份资料');
        })()`),
      25000,
      100,
    );
    console.log(
      `R3-3 通过：简答/从头讲/先让我想（先给章节和问题、点击后揭示原句）三模式；概览与三条建议随勾选 3→2→1 更新并回读；按本历史隔离与确认后清空；本地测试桩下外发确认展示问题/片段/数量/接收方/用途、整本外发默认关闭可切换、取消后 /api/chat/stream 请求为 0 并回退本地检索、确认后仅发送 1 个片段且显示 AI 标识；恢复未连接后不假称生成`,
    );

    // R3-4：受限同源文本流主链、中断保留已核部分、单次重试与换问法、配额耗尽回退本地（全部本地 CDP 桩，不接触真实上游）
    const r34ReadLastTurn = async () =>
      await evaluate(`(() => {
        const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
        const turn = turns[turns.length - 1];
        if (!turn) return null;
        return {
          count: turns.length,
          question: (turn.querySelector('.qa-q-text')?.textContent ?? '').trim(),
          answer: (turn.querySelector('.qa-answer')?.textContent ?? '').trim(),
          modeAttr: turn.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode') ?? '',
          notice: Array.from(turn.querySelectorAll('.notice, [data-qa-offline]')).map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim()).join(' | '),
          tail: (turn.querySelector('.qa-aborted-tail-main')?.textContent ?? '').trim(),
          abortReason: turn.querySelector('[data-stream-aborted]')?.getAttribute('data-abort-reason') ?? '',
          hasAi: Boolean(turn.querySelector('.ai-flag')),
          retryBtn: Boolean(turn.querySelector('[data-qa-retry]')),
          retryUsed: Boolean(turn.querySelector('[data-qa-retry-used]')),
          switchModes: Array.from(turn.querySelectorAll('[data-qa-switch-mode]')).map((el) => el.getAttribute('data-qa-switch-mode')),
          quota: Boolean(turn.querySelector('[data-quota-exhausted]')),
          localMode: turn.querySelector('.qa-local-answer')?.getAttribute('data-local-mode') ?? '',
        };
      })()`);
    console.log('界面检查 · 流式问答');
    const r34AskAndConfirm = async (question, label) => {
      await fillQaViaUi(question);
      const sent = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(sent, `R3-4：未能提交问题“${question}”`);
      await waitFor(
        `R3-4 外发确认（${label}）`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
        10000,
        50,
      );
      const stopReady = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        return Boolean(btn) && !btn.disabled && btn.getAttribute('aria-label') === '停止生成' && btn.type === 'button' && !!btn.querySelector('svg');
      })()`);
      assert(stopReady, `R3-4：待确认阶段未提供停止按钮（${label}）`);
      await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    };
    const r34SelectMode = async (mode, label) => {
      const clicked = await evaluate(`(() => {
        document.querySelector('[data-mode-trigger]')?.click();
        const btn = document.querySelector('[data-qa-mode-option="${mode}"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `R3-4：未找到问法按钮 ${mode}`);
      await waitFor(
        `R3-4 切换到 ${label}`,
        async () =>
          await evaluate(
            `document.querySelector('[data-qa-mode-option="${mode}"]')?.getAttribute('aria-pressed') === 'true'`,
          ),
        3000,
        30,
      );
    };

    r33Mock.statusConnected = true;
    r33Mock.chatResponse = {
      events: [
        { type: 'delta', seq: 1, text: '已核开头：' },
        { type: 'delta', seq: 2, text: '中止前已收到的部分。' },
        { type: 'error', seq: 3, code: 'upstream_disconnected' },
      ],
    };
    r33Mock.chatRequests.length = 0;
    r33Mock.legacyChatRequests.length = 0;
    const r34StatusBefore = r33Mock.statusFulfilled;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-4 模拟已连接刷新就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33Notebook)} &&
            Boolean(document.querySelector('.qa-textarea')) &&
            document.querySelectorAll('.qa-mode-row[aria-label="换问法"] [data-qa-mode-option]').length === 3 &&
            document.querySelectorAll('.qa-mode-row [aria-pressed="true"]').length === 1;
        })()`),
      25000,
      100,
    );
    await waitFor(
      'R3-4 状态接口命中本地测试桩',
      async () => r33Mock.statusFulfilled > r34StatusBefore,
      5000,
      50,
    );
    await sleep(160);
    await r34SelectMode('brief', '简答');

    // 1) 中断保留已核部分并标注“回答没写完，内容还没核对完”，同时验证流式主链请求号与无凭据
    await r34AskAndConfirm('条件未定义', '中断保留已核部分');
    await waitFor(
      'R3-4 中断回合保留已核部分并标注未完成核验',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          const last = turns[turns.length - 1];
          return turns.length === 1 &&
            !document.querySelector('.qa-consent') &&
            Boolean(last?.querySelector('[data-stream-aborted="true"]')) &&
            (last?.querySelector('.qa-answer')?.textContent ?? '').includes('已核开头') &&
            (last?.querySelector('.qa-aborted-tail-main')?.textContent ?? '').includes('回答没写完，内容还没核对完');
        })()`),
      10000,
      60,
    );
    const r34Aborted = await r34ReadLastTurn();
    assert(
      r34Aborted.tail === '回答没写完，内容还没核对完' &&
        r34Aborted.answer.includes('已核开头：中止前已收到的部分。') &&
        r34Aborted.hasAi &&
        r34Aborted.abortReason === 'interrupted' &&
        r34Aborted.retryBtn &&
        r34Aborted.switchModes.length === 2 &&
        r34Aborted.switchModes.includes('explain') &&
        r34Aborted.switchModes.includes('think') &&
        !r34Aborted.retryUsed,
      `R3-4：中断回合未保留已核部分或操作入口异常（${JSON.stringify(r34Aborted)}）`,
    );
    assert(
      r33Mock.chatRequests.length === 1 && r33Mock.legacyChatRequests.length === 0,
      `R3-4：流式主链请求数异常或误用旧接口（${JSON.stringify(r33Mock.chatRequests)} / 旧 ${r33Mock.legacyChatRequests.length}）`,
    );
    const r34Req1 = r33Mock.chatRequests[0];
    let r34Body1 = null;
    try {
      r34Body1 = JSON.parse(r34Req1.postData);
    } catch {
      r34Body1 = null;
    }
    const r34Headers1 = Object.entries(r34Req1.headers ?? {}).reduce(
      (acc, [key, value]) => ({ ...acc, [key.toLowerCase()]: String(value) }),
      {},
    );
    assert(
      r34Req1.url.endsWith('/api/chat/stream') &&
        typeof r34Body1?.requestId === 'string' &&
        r34Body1.requestId.length >= 8 &&
        r34Headers1['x-request-id'] === r34Body1.requestId &&
        !('authorization' in r34Headers1) &&
        !('x-xunye-session-key' in r34Headers1),
      `R3-4：流式请求未带请求号或携带了前端凭据（${JSON.stringify({ url: r34Req1.url, body: r34Body1, headers: r34Headers1 })}）`,
    );

    // 2) 单次重试：只读一次外发确认，生成新请求号；原回合标记已重试，重试结果不再开放重试
    r33Mock.chatResponse = {
      text: '重试成功回答：先确认分母口径 [1]。',
      model: 'local-mock-model',
    };
    await evaluate(`document.querySelector('[data-qa-retry]')?.click()`);
    await waitFor(
      'R3-4 重试进入外发确认',
      async () =>
        await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
      10000,
      50,
    );
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await waitFor(
      'R3-4 单次重试完成且原回合标记已重试',
      async () =>
        await evaluate(`(() => {
          const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
          const first = turns[0];
          const last = turns[turns.length - 1];
          return turns.length === 2 &&
            !document.querySelector('.qa-turn-pending') &&
            !document.querySelector('.qa-consent') &&
            Boolean(last?.querySelector('.ai-flag')) &&
            (last?.querySelector('.qa-answer')?.textContent ?? '').includes('重试成功回答') &&
            !last?.querySelector('.qa-aborted-tail') &&
            Boolean(first?.querySelector('[data-qa-retry-used]')) &&
            !first?.querySelector('[data-qa-retry]');
        })()`),
      10000,
      60,
    );
    assert(
      r33Mock.chatRequests.length === 2,
      `R3-4：单次重试后请求数应为 2（实际 ${r33Mock.chatRequests.length}）`,
    );
    const r34Body2 = JSON.parse(r33Mock.chatRequests[1].postData);
    assert(
      typeof r34Body2?.requestId === 'string' && r34Body2.requestId !== r34Body1.requestId,
      'R3-4：重试未使用新的请求号',
    );
    const r34Retried = await r34ReadLastTurn();
    assert(
      !r34Retried.retryBtn && r34Retried.switchModes.length === 0 && !r34Retried.retryUsed,
      `R3-4：重试结果不应再次开放重试或换问法（${JSON.stringify(r34Retried)}）`,
    );

    // 3) 换问法：对超时中断的回合改用“从头讲”重问，生成新请求号并更新当前问法
    r33Mock.chatResponse = {
      events: [
        { type: 'delta', seq: 1, text: '换问法前已核' },
        { type: 'error', seq: 2, code: 'timeout' },
      ],
    };
    await r34SelectMode('brief', '简答');
    await r34AskAndConfirm('命中率口径', '换问法前中断');
    await waitFor(
      'R3-4 超时中断回合出现',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          const last = turns[turns.length - 1];
          return turns.length === 3 &&
            !document.querySelector('.qa-turn-pending') &&
            (last?.querySelector('.qa-aborted-tail-main')?.textContent ?? '').includes('回答没写完，内容还没核对完') &&
            last?.querySelector('[data-stream-aborted]')?.getAttribute('data-abort-reason') === 'timeout';
        })()`),
      10000,
      60,
    );
    const r34TimeoutTurn = await r34ReadLastTurn();
    assert(
      r34TimeoutTurn.answer.includes('换问法前已核') && r34TimeoutTurn.hasAi,
      `R3-4：超时中断未保留已核部分（${JSON.stringify(r34TimeoutTurn)}）`,
    );
    r33Mock.chatResponse = {
      text: '换问法后从头讲回答：先定义命中率，再确认分母。',
      model: 'local-mock-model',
    };
    const r34SwitchClicked = await evaluate(`(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const last = turns[turns.length - 1];
      const btn = last?.querySelector('[data-qa-switch-mode="explain"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r34SwitchClicked, 'R3-4：未找到中断回合的换问法入口');
    await waitFor(
      'R3-4 换问法进入外发确认',
      async () =>
        await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
      10000,
      50,
    );
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await waitFor(
      'R3-4 换问法重问完成',
      async () =>
        await evaluate(`(() => {
          const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
          const last = turns[turns.length - 1];
          return turns.length === 4 &&
            !document.querySelector('.qa-turn-pending') &&
            !document.querySelector('.qa-consent') &&
            last?.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode') === 'explain' &&
            (last?.querySelector('.qa-answer')?.textContent ?? '').includes('换问法后从头讲回答') &&
            !last?.querySelector('.qa-aborted-tail') &&
            document.querySelector('[data-qa-mode-option="explain"]')?.getAttribute('aria-pressed') === 'true';
        })()`),
      10000,
      60,
    );
    assert(
      r33Mock.chatRequests.length === 4,
      `R3-4：换问法重问后请求数应为 4（实际 ${r33Mock.chatRequests.length}）`,
    );
    const r34Body3 = JSON.parse(r33Mock.chatRequests[2].postData);
    const r34Body4 = JSON.parse(r33Mock.chatRequests[3].postData);
    assert(
      r34Body3.requestId !== r34Body4.requestId &&
        r34Body4.messages?.[0]?.content?.includes('从头讲'),
      'R3-4：换问法未生成新请求号或未按新问法组织请求',
    );

    // 4) 配额耗尽：服务端 429 不伪造回答，明确提示并回退本地原文检索
    r33Mock.chatResponse = { httpStatus: 429, errorBody: { error: 'budget_exceeded' } };
    await r34SelectMode('brief', '简答');
    await r34AskAndConfirm('命中率复核', '配额耗尽');
    await waitFor(
      'R3-4 配额耗尽回退本地检索',
      async () =>
        await evaluate(`(() => {
          const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
          const last = turns[turns.length - 1];
          return turns.length === 5 &&
            !document.querySelector('.qa-turn-pending') &&
            !document.querySelector('.qa-consent') &&
            Boolean(last?.querySelector('[data-quota-exhausted="true"]')) &&
            !last?.querySelector('.ai-flag') &&
            last?.querySelector('.qa-local-answer')?.getAttribute('data-local-mode') === 'brief';
        })()`),
      10000,
      60,
    );
    const r34QuotaTurn = await r34ReadLastTurn();
    assert(
      r34QuotaTurn.quota &&
        r34QuotaTurn.notice.includes('额度已用完') &&
        r34QuotaTurn.notice.includes('本机找到的原句') &&
        !r34QuotaTurn.hasAi &&
        r34QuotaTurn.localMode === 'brief' &&
        r33Mock.chatRequests.length === 5 &&
        r33Mock.legacyChatRequests.length === 0,
      `R3-4：配额耗尽未诚实回退本地检索（${JSON.stringify({ turn: r34QuotaTurn, requests: r33Mock.chatRequests.length, legacy: r33Mock.legacyChatRequests.length })}）`,
    );

    console.log(
      `R3-4 通过：主链仅走 /api/chat/stream（带请求号、前端无凭据）；中断保留已核部分并标“回答没写完，内容还没核对完”；单次重试与换问法均重新确认且使用新请求号，重试结果不再重复重试；配额耗尽 429 不伪造回答并回退本地检索（共 ${r33Mock.chatRequests.length} 次本地桩流式请求，旧一次性接口 ${r33Mock.legacyChatRequests.length} 次）`,
    );

    // 联网 P0：逐字引文、带真实原句的转述、无效引用同段展示。
    r33Mock.chatResponse = {
      text: '原文：“分母为零时显示条件未定义，不写成 0%。”[1]。复核口径要求分母为零时写明条件未定义[1|分母为零时显示条件未定义]。系统还支持语音转写[999]。',
      model: 'local-mock-model',
    };
    await r34AskAndConfirm('条件未定义', '逐句核验');
    try {
      await waitFor(
        'R3-5 逐句核验回合完成并渲染分类与撤回项',
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            const last = turns[turns.length - 1];
            if (turns.length !== 6 || !last || document.querySelector('.qa-consent')) return false;
            const verify = last.querySelector('[data-qa-verification="true"]');
            if (!verify) return false;
            return Boolean(last.querySelector('[data-claim-kind="quote"][data-claim-status="verified"]')) &&
              Boolean(last.querySelector('[data-claim-kind="paraphrase"][data-claim-status="cited"] .cite')) &&
              Boolean(last.querySelector('.qa-answer [data-claim-status="withdrawn"]'));
          })()`),
        10000,
        60,
      );
    } catch (err) {
      const diag = await evaluate(`(() => {
        const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
        const last = turns[turns.length - 1];
        return {
          turns: turns.length,
          pending: Boolean(document.querySelector('.qa-turn-pending')),
          consent: Boolean(document.querySelector('.qa-consent')),
          answer: (last?.querySelector('.qa-answer')?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 400),
          items: Array.from(last?.querySelectorAll('[data-claim-kind]') ?? []).map((el) => ({
            kind: el.getAttribute('data-claim-kind'),
            status: el.getAttribute('data-claim-status'),
            text: (el.textContent ?? '').slice(0, 120),
          })),
        };
      })()`);
      throw new Error(`${err.message} | 诊断=${JSON.stringify(diag)}`);
    }
    const r35 = await evaluate(`(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const last = turns[turns.length - 1];
      const verify = last?.querySelector('[data-qa-verification="true"]');
      const withdrawn = last?.querySelector('.qa-answer [data-claim-status="withdrawn"]');
      const first = last?.querySelector('.qa-answer [data-claim-status="verified"]');
      return {
        answer: (last?.querySelector('.qa-answer')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        summary: (last?.querySelector('.grounded-details [data-verification-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        inlineStatuses: Array.from(verify?.querySelectorAll('.qa-answer p [data-claim-status]') ?? []).map(el => el.dataset.claimStatus),
        collapsed: Boolean(last?.querySelector('details[data-qa-hit-evidence]:not([open]) .grounded-details:not([open])')),
        literal: !first?.querySelector('.grounded-label') && last?.querySelector('.grounded-details li')?.textContent.includes('原文一致'),
        quoteLabel: verify?.querySelector('[data-claim-status="cited"] .cite')?.getAttribute('aria-label'),
        withdrawnText: (withdrawn?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        withdrawnKind: withdrawn?.getAttribute('data-claim-kind') ?? '',
        withdrawnStatus: withdrawn?.getAttribute('data-claim-status') ?? '',
        hasRefusal: Boolean(verify?.querySelector('[data-qa-refusal="true"]')),
      };
    })()`);
    assert(
      r35.summary.includes('1 句原文一致') &&
        r35.summary.includes('1 句附原句') &&
        r35.summary.includes('1 句已撤回') &&
        r35.inlineStatuses.join(',') === 'verified,cited,withdrawn' &&
        r35.literal && r35.collapsed && r35.quoteLabel?.includes('分母为零时显示条件未定义') &&
        r35.answer.includes('分母为零时显示条件未定义') &&
        r35.answer.includes('系统还支持语音转写') &&
        !/已核验|置信度|事实分|\[1[|｜]/.test(r35.answer) &&
        r35.withdrawnKind === 'paraphrase' &&
        r35.withdrawnStatus === 'withdrawn' &&
        r35.withdrawnText.includes('出处无效') &&
        !r35.hasRefusal,
      `P0：联网引文、转述、撤回或折叠详情异常（${JSON.stringify(r35)}）`,
    );
    const r35Body = JSON.parse(r33Mock.chatRequests[r33Mock.chatRequests.length - 1].postData);
    assert(
      r33Mock.chatRequests.length === 6 &&
        r33Mock.legacyChatRequests.length === 0 &&
        Array.isArray(r35Body.messages) &&
        r35Body.messages[0].content.includes('[编号|原句片段]') &&
        !r35Body.messages[0].content.includes('逐句核验要求'),
      `R3-5：核验回合请求异常（请求数 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'P0 联网通过：原文一致、转述可对照、越界原位撤回，详情默认折叠，没有事实分或整答拒绝',
    );

    // R3-3 局部修复回归：确认框与实际请求必须共用同一份冻结清单（有邻文 / 无邻文 / 主动整本 / 取消与 Esc / 再次发问与重试）
    const r33FixPrevMark = `R3FIXPREV${nonce}`;
    const r33FixNextMark = `R3FIXNEXT${nonce}`;
    const r33FixUncheckedMark = `R3FIXUNCHECKED${nonce}`;
    const r33FixQuery = `岚桥校准${nonce}`;
    const r33FixSoloQuery = `单节无邻${nonce}`;
    const r33FixThreeTitle = `三节邻文-${nonce}`;
    const r33FixUncheckedTitle = `未勾选资料-${nonce}`;
    const r33FixSoloTitle = `单节无邻-${nonce}`;
    const r33FixNotebookA = `R3-3修复有邻-${nonce}`;
    const r33FixNotebookB = `R3-3修复无邻-${nonce}`;
    const r33FixThreeBody = `中节仅此一句含提问关键词 ${r33FixQuery} 用于定位。`;
    const r33FixPrevSentence = `首节独有标记 ${r33FixPrevMark} 只作上文来源。`;
    const r33FixNextSentence = `尾节独有标记 ${r33FixNextMark} 只作下文来源。`;
    const r33FixThreeMd =
      `# 第一节\n\n${r33FixPrevSentence}\n\n# 第二节\n\n${r33FixThreeBody}\n\n# 第三节\n\n${r33FixNextSentence}\n`;
    const r33FixUncheckedMd = `# 未勾选资料\n\n未勾选独有标记 ${r33FixUncheckedMark} 不应出现在确认框或实际请求中。\n`;
    const r33FixSoloBody = `只有这一句无邻文关键词 ${r33FixSoloQuery} 没有上下文邻句。`;
    const r33FixSoloMd = `# 单节无邻\n\n${r33FixSoloBody}\n`;
    const r33FixThreePath = path.join(profileDir, `${r33FixThreeTitle}.md`);
    const r33FixUncheckedPath = path.join(profileDir, `${r33FixUncheckedTitle}.md`);
    const r33FixSoloPath = path.join(profileDir, `${r33FixSoloTitle}.md`);
    await fsp.writeFile(r33FixThreePath, r33FixThreeMd, 'utf8');
    await fsp.writeFile(r33FixUncheckedPath, r33FixUncheckedMd, 'utf8');
    await fsp.writeFile(r33FixSoloPath, r33FixSoloMd, 'utf8');

    const r33FixReadConsent = async () =>
      await evaluate(`(() => {
        const modal = document.querySelector('.qa-consent');
        if (!modal) return null;
        const whole = modal.querySelector('[data-consent-whole]');
        return {
          count: (modal.querySelector('[data-consent-count]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          summary: (modal.querySelector('[data-consent-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          wholeChecked: whole instanceof HTMLInputElement ? whole.checked : null,
          excerpts: Array.from(modal.querySelectorAll('.qa-consent-excerpt')).map((el) => {
            const head = (el.querySelector('.qa-consent-excerpt-head')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
            const charsRaw = el.getAttribute('data-consent-chars') || (head.match(/(\\d+)\\s*字/) || [])[1] || '';
            return {
              head,
              quote: (el.querySelector('.qa-consent-quote')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
              text: (el.querySelector('.qa-consent-text')?.textContent ?? '').trim(),
              header: (el.querySelector('[data-consent-header-text]')?.textContent ?? '').trim(),
              prev: (el.querySelector('[data-consent-neighbor-text="prev"]')?.textContent ?? '').trim(),
              next: (el.querySelector('[data-consent-neighbor-text="next"]')?.textContent ?? '').trim(),
              markers: JSON.parse(el.dataset.consentMarkers),
              showsMarkers: el.innerText.includes('检索标记：'),
              chars: Number(charsRaw || 'NaN'),
            };
          }),
          text: (modal.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        };
      })()`);
    const r33FixOpenConsent = async (question, label) => {
      const beforeTurns = await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`);
      await fillQaViaUi(question);
      const sent = await evaluate(`(() => {
        const btn = document.querySelector('.qa-send');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(sent, `R3-3 修复：未能提交问题“${question}”（${label}）`);
      await waitFor(
        `R3-3 修复外发确认（${label}）`,
        async () => await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
        10000,
        50,
      );
      await expandConsent();
      const consent = await r33FixReadConsent();
      assert(consent, `R3-3 修复：确认框未渲染（${label}）`);
      return { beforeTurns, consent };
    };
    const r33FixReadPayload = (reqIndex) => {
      const req = r33Mock.chatRequests[reqIndex];
      assert(req, `R3-3 修复：缺少第 ${reqIndex + 1} 次回环请求`);
      const body = JSON.parse(req.postData);
      const user = (body.messages ?? []).find((m) => m.role === 'user')?.content ?? '';
      const marker = '\n\n资料摘录：\n';
      const at = user.indexOf(marker);
      const rest = at >= 0 ? user.slice(at + marker.length) : '';
      const blocks = [];
      let cur = [];
      for (const line of rest.split('\n')) {
        if (/^\[\d+\]\s/.test(line) && cur.length > 0) {
          blocks.push(cur.join('\n'));
          cur = [];
        }
        if (/^\[\d+\]\s/.test(line) || cur.length > 0) cur.push(line);
      }
      if (cur.length > 0) blocks.push(cur.join('\n'));
      return { body, user, blocks: blocks.map((b) => b.trim()).filter(Boolean) };
    };
    const r33FixCompareConsentPayload = (consent, reqIndex, label) => {
      const payload = r33FixReadPayload(reqIndex);
      const count = Number(consent.count);
      assert(
        Number.isInteger(count) && count === consent.excerpts.length && payload.blocks.length === count,
        `R3-3 修复：页面片段数与回环实收不一致（${label}，页面 ${consent.count}/${consent.excerpts.length}，实收 ${payload.blocks.length}）`,
      );
      consent.excerpts.forEach((item, i) => {
        const block = payload.blocks[i];
        assert(!item.showsMarkers, '检索标记不能显示给学生');
        assert(
          block.startsWith(`[${i + 1}] `),
          `R3-3 修复：回环实收第 ${i + 1} 段来源头不匹配（${label}）`,
        );
        const visibleMetaLines = [
          ...(item.header ? [`表头：${item.header}`] : []),
          ...item.markers,
          ...(item.prev ? [`上文邻句：${item.prev}`] : []),
          ...(item.next ? [`下文邻句：${item.next}`] : []),
        ];
        const sentMetaLines = block
          .split('\n')
          .filter((line) => /^(表头：|检索标记：|上文邻句：|下文邻句：)/.test(line));
        assert(
          JSON.stringify(sentMetaLines) === JSON.stringify(visibleMetaLines),
          `R3-3 修复：回环实收的附加资料与页面清单不一致（${label}，实收 ${JSON.stringify(sentMetaLines)}，页面 ${JSON.stringify(visibleMetaLines)}）`,
        );
        assert(
          block.includes(`原文：${item.text}`),
          `R3-3 修复：回环实收正文与页面清单不一致（${label}）`,
        );
        const expectedChars = item.text.length + (item.header?.length ?? 0) + item.prev.length + item.next.length;
        assert(
          item.chars === expectedChars,
          `R3-3 修复：片段字统计未按实发正文与邻句统计（${label}，页面 ${item.chars}，实发应为 ${expectedChars}）`,
        );
      });
      const totalChars = consent.excerpts.reduce((sum, item) => sum + item.chars, 0);
      assert(
        consent.summary.includes(`合计 ${totalChars} 字`),
        `R3-3 修复：合计字统计与逐段实算不一致（${label}，页面 ${consent.summary}，实算 ${totalChars}）`,
      );
      return payload;
    };
    const r33FixWaitTurnAfter = async (label, minTurns) =>
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return !document.querySelector('.qa-consent') &&
              !document.querySelector('.qa-turn-pending') &&
              turns.length >= ${minTurns};
          })()`),
        10000,
        50,
      );
    const r33FixClickWhole = async () => {
      const clicked = await evaluate(`(() => {
        const box = document.querySelector('.qa-consent [data-consent-whole]');
        if (!(box instanceof HTMLInputElement) || box.checked) return false;
        box.click();
        return true;
      })()`);
      assert(clicked, 'R3-3 修复：无法勾选整本外发');
      await waitFor(
        'R3-3 修复整本外发切换生效',
        async () =>
          await evaluate(`document.querySelector('.qa-consent [data-consent-whole]')?.checked === true &&
            Array.from(document.querySelectorAll('.qa-consent-excerpt')).some((el) =>
              (el.querySelector('.qa-consent-excerpt-head')?.textContent ?? '').includes('整本全文'))`),
        8000,
        40,
      );
    };

    // 1) 有邻文：三节 Markdown，只问中节；确认框必须列出实际随请求发送的上/下文邻句
    await createNotebookViaUi(r33FixNotebookA);
    await waitFor(
      'R3-3 修复有邻文临时学习本就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33FixNotebookA)} && document.querySelectorAll('.doc-row').length === 0;
        })()`),
      15000,
      80,
    );
    await clickTab('问答');
    await waitFor(
      'R3-3 修复有邻文本问答就绪',
      async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
      8000,
      50,
    );
    await importViaUi(r33FixThreePath, r33FixThreeTitle);
    await importViaUi(r33FixUncheckedPath, r33FixUncheckedTitle);
    await clickTab('问答');
    await waitFor(
      'R3-3 修复有邻文本两节资料导入并勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const titles = rows.map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim());
          return rows.length === 2 &&
            titles.includes(${JSON.stringify(r33FixThreeTitle)}) &&
            titles.includes(${JSON.stringify(r33FixUncheckedTitle)}) &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      80,
    );
    await r33ToggleDoc(r33FixUncheckedTitle, 'R3-3 修复取消勾选未勾选资料');
    await waitFor(
      'R3-3 修复仅保留三节 Markdown 为勾选范围',
      async () =>
        await evaluate(`(() => {
          const row = Array.from(document.querySelectorAll('.doc-row')).find(
            (el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r33FixUncheckedTitle)},
          );
          return row?.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'false';
        })()`),
      5000,
      40,
    );
    const r33FixReqBase = r33Mock.chatRequests.length;
    r33Mock.chatResponse = { text: 'R3-3 修复回归桩回答 [1]。', model: 'local-mock-model' };

    const r33FixOpenA1 = await r33FixOpenConsent(r33FixQuery, '有邻文');
    assert(
      r33FixOpenA1.consent.wholeChecked === false &&
        r33FixOpenA1.consent.count === '1' &&
        r33FixOpenA1.consent.excerpts.length === 1 &&
        r33FixOpenA1.consent.text.includes(r33FixThreeBody) &&
        !r33FixOpenA1.consent.text.includes(r33FixUncheckedMark) &&
        r33FixOpenA1.consent.excerpts[0].prev.includes(r33FixPrevMark) &&
        r33FixOpenA1.consent.excerpts[0].next.includes(r33FixNextMark),
      `R3-3 修复回归（预期当前失败）：确认框未列出实际发送的上文/下文邻句（${JSON.stringify({ count: r33FixOpenA1.consent.count, summary: r33FixOpenA1.consent.summary, excerpt: r33FixOpenA1.consent.excerpts[0], hasUnchecked: r33FixOpenA1.consent.text.includes(r33FixUncheckedMark) })}）`,
    );
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await r33FixWaitTurnAfter('R3-3 修复有邻文回合完成', r33FixOpenA1.beforeTurns + 1);
    assert(r33Mock.chatRequests.length === r33FixReqBase + 1, 'R3-3 修复：有邻文确认后请求次数异常');
    const r33FixPayloadA1 = r33FixCompareConsentPayload(r33FixOpenA1.consent, r33FixReqBase, '有邻文');
    assert(
      r33FixPayloadA1.user.includes(r33FixPrevMark) &&
        r33FixPayloadA1.user.includes(r33FixNextMark) &&
        r33FixPayloadA1.user.includes(r33FixThreeBody) &&
        !r33FixPayloadA1.user.includes(r33FixUncheckedMark),
      'R3-3 修复：有邻文回环实收正文/邻句/未勾选排除异常',
    );

    // 2) 取消：生成请求为零
    const r33FixOpenA2 = await r33FixOpenConsent(r33FixQuery, '取消');
    await evaluate(`document.querySelector('.qa-consent-cancel')?.click()`);
    await r33FixWaitTurnAfter('R3-3 修复取消后回退本地检索', r33FixOpenA2.beforeTurns + 1);
    assert(
      r33Mock.chatRequests.length === r33FixReqBase + 1,
      `R3-3 修复：取消确认后仍发出生成请求（${r33Mock.chatRequests.length - r33FixReqBase}）`,
    );

    // 3) Esc：生成请求为零
    const r33FixOpenA3 = await r33FixOpenConsent(r33FixQuery, 'Esc');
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
    await r33FixWaitTurnAfter('R3-3 修复 Esc 后回退本地检索', r33FixOpenA3.beforeTurns + 1);
    assert(
      r33Mock.chatRequests.length === r33FixReqBase + 1,
      `R3-3 修复：Esc 取消后仍发出生成请求（${r33Mock.chatRequests.length - r33FixReqBase}）`,
    );

    // 4) 再次发问仍默认关闭整本；主动勾选整本后清单立即更新为整本全文，取消仍零请求
    const r33FixOpenA4 = await r33FixOpenConsent(r33FixQuery, '整本切换后取消');
    assert(r33FixOpenA4.consent.wholeChecked === false, 'R3-3 修复：再次发问时整本外发未默认关闭');
    await r33FixClickWhole();
    const r33FixWholePreview = await r33FixReadConsent();
    assert(
      r33FixWholePreview.excerpts.length === 1 &&
        r33FixWholePreview.excerpts[0].text.includes(r33FixPrevSentence) &&
        r33FixWholePreview.excerpts[0].text.includes(r33FixThreeBody) &&
        r33FixWholePreview.excerpts[0].text.includes(r33FixNextSentence) &&
        !r33FixWholePreview.text.includes(r33FixUncheckedMark) &&
        r33FixWholePreview.excerpts[0].chars === r33FixWholePreview.excerpts[0].text.length,
      `R3-3 修复：主动勾选整本后的清单未完整展示已勾选正文或夹带未勾选资料（${JSON.stringify(r33FixWholePreview.excerpts[0])}）`,
    );
    await evaluate(`document.querySelector('.qa-consent-cancel')?.click()`);
    await r33FixWaitTurnAfter('R3-3 修复整本切换后取消', r33FixOpenA4.beforeTurns + 1);
    assert(
      r33Mock.chatRequests.length === r33FixReqBase + 1,
      'R3-3 修复：整本预览取消后仍发出生成请求',
    );

    // 5) 主动整本外发确认：页面清单与实收一致；未勾选资料不出现；随后中止并重试需重新确认且整本回到默认关闭
    r33Mock.chatResponse = {
      events: [
        { type: 'delta', seq: 1, text: '修复回归：整本外发中止前已收到的部分。' },
        { type: 'error', seq: 2, code: 'upstream_disconnected' },
      ],
    };
    const r33FixOpenA5 = await r33FixOpenConsent(r33FixQuery, '整本外发确认');
    assert(r33FixOpenA5.consent.wholeChecked === false, 'R3-3 修复：整本外发确认前默认状态不是关闭');
    await r33FixClickWhole();
    const r33FixWholeConsent = await r33FixReadConsent();
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await waitFor(
      'R3-3 修复整本外发回合中止并出现重试',
      async () =>
        await evaluate(`(() => {
          const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
          const last = turns[turns.length - 1];
          return !document.querySelector('.qa-consent') &&
            turns.length >= ${r33FixOpenA5.beforeTurns + 1} &&
            Boolean(last?.querySelector('[data-qa-retry]'));
        })()`),
      10000,
      50,
    );
    assert(r33Mock.chatRequests.length === r33FixReqBase + 2, 'R3-3 修复：整本确认后请求次数异常');
    const r33FixPayloadA5 = r33FixCompareConsentPayload(r33FixWholeConsent, r33FixReqBase + 1, '主动整本');
    assert(
      r33FixPayloadA5.blocks.length === 1 &&
        r33FixPayloadA5.user.includes(r33FixPrevSentence) &&
        r33FixPayloadA5.user.includes(r33FixThreeBody) &&
        r33FixPayloadA5.user.includes(r33FixNextSentence) &&
        !r33FixPayloadA5.user.includes(r33FixUncheckedMark) &&
        !r33FixPayloadA5.blocks[0].includes('上文邻句：') &&
        !r33FixPayloadA5.blocks[0].includes('下文邻句：'),
      'R3-3 修复：整本外发实收内容与页面清单不一致或夹带未勾选资料',
    );

    // 重试重新确认：未确认前请求数不变；整本默认关闭；页面清单恢复为带邻句的具体片段
    const r33FixRetryClicked = await evaluate(`(() => {
      const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
      const last = turns[turns.length - 1];
      const btn = last?.querySelector('[data-qa-retry]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r33FixRetryClicked, 'R3-3 修复：未找到重试按钮');
    await waitFor(
      'R3-3 修复重试重新弹出外发确认',
      async () => await evaluate(`Boolean(document.querySelector('.qa-consent[data-qa-consent="qa"]'))`),
      10000,
      50,
    );
    assert(
      r33Mock.chatRequests.length === r33FixReqBase + 2,
      'R3-3 修复：重试未经确认即发出生成请求',
    );
    const r33FixRetryConsent = await r33FixReadConsent();
    assert(
      r33FixRetryConsent.wholeChecked === false &&
        r33FixRetryConsent.count === '1' &&
        r33FixRetryConsent.excerpts[0].prev.includes(r33FixPrevMark) &&
        r33FixRetryConsent.excerpts[0].next.includes(r33FixNextMark) &&
        !r33FixRetryConsent.text.includes(r33FixUncheckedMark),
      `R3-3 修复：重试确认框未恢复默认关闭整本或未列全邻句（${JSON.stringify(r33FixRetryConsent)}）`,
    );
    r33Mock.chatResponse = { text: 'R3-3 修复回归重试成功回答 [1]。', model: 'local-mock-model' };
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await waitFor(
      'R3-3 修复重试确认后回合完成',
      async () =>
        await evaluate(`(() => {
          const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
          const last = turns[turns.length - 1];
          return !document.querySelector('.qa-consent') &&
            !document.querySelector('.qa-turn-pending') &&
            turns.length > ${r33FixOpenA5.beforeTurns + 1} &&
            !last?.querySelector('[data-qa-retry]');
        })()`),
      10000,
      50,
    );
    assert(r33Mock.chatRequests.length === r33FixReqBase + 3, 'R3-3 修复：重试确认后请求次数异常');
    const r33FixPayloadRetry = r33FixCompareConsentPayload(r33FixRetryConsent, r33FixReqBase + 2, '重试');
    assert(
      r33FixPayloadRetry.blocks.length === 1 &&
        r33FixPayloadRetry.user.includes(r33FixPrevMark) &&
        r33FixPayloadRetry.user.includes(r33FixNextMark) &&
        !r33FixPayloadRetry.user.includes(r33FixUncheckedMark),
      'R3-3 修复：重试确认实收内容与页面清单不一致',
    );

    // 6) 无邻文：单节 Markdown，确认框与实收均只含正文，不出现邻句行
    await createNotebookViaUi(r33FixNotebookB);
    await waitFor(
      'R3-3 修复无邻文临时学习本就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r33FixNotebookB)} && document.querySelectorAll('.doc-row').length === 0;
        })()`),
      15000,
      80,
    );
    await clickTab('问答');
    await waitFor(
      'R3-3 修复无邻文本问答就绪',
      async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
      8000,
      50,
    );
    await importViaUi(r33FixSoloPath, r33FixSoloTitle);
    await clickTab('问答');
    await waitFor(
      'R3-3 修复无邻文资料导入并勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 1 &&
            (rows[0].querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(r33FixSoloTitle)} &&
            rows[0].querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true';
        })()`),
      15000,
      80,
    );
    r33Mock.chatResponse = { text: 'R3-3 修复回归无邻回答 [1]。', model: 'local-mock-model' };
    const r33FixReqSoloBase = r33Mock.chatRequests.length;
    const r33FixOpenB = await r33FixOpenConsent(r33FixSoloQuery, '无邻文');
    assert(
      r33FixOpenB.consent.wholeChecked === false &&
        r33FixOpenB.consent.count === '1' &&
        r33FixOpenB.consent.excerpts.length === 1 &&
        r33FixOpenB.consent.excerpts[0].text === r33FixSoloBody &&
        r33FixOpenB.consent.excerpts[0].prev === '' &&
        r33FixOpenB.consent.excerpts[0].next === '' &&
        !r33FixOpenB.consent.text.includes('上文邻句：') &&
        !r33FixOpenB.consent.text.includes('下文邻句：') &&
        r33FixOpenB.consent.excerpts[0].chars === r33FixSoloBody.length,
      `R3-3 修复回归：无邻文确认框混入邻句或字统计异常（${JSON.stringify(r33FixOpenB.consent)}）`,
    );
    await evaluate(`document.querySelector('.qa-consent-confirm')?.click()`);
    await r33FixWaitTurnAfter('R3-3 修复无邻文回合完成', r33FixOpenB.beforeTurns + 1);
    assert(r33Mock.chatRequests.length === r33FixReqSoloBase + 1, 'R3-3 修复：无邻文确认后请求次数异常');
    const r33FixPayloadSolo = r33FixCompareConsentPayload(r33FixOpenB.consent, r33FixReqSoloBase, '无邻文');
    assert(
      r33FixPayloadSolo.blocks.length === 1 &&
        r33FixPayloadSolo.blocks[0].includes(`原文：${r33FixSoloBody}`) &&
        !r33FixPayloadSolo.blocks[0].includes('上文邻句：') &&
        !r33FixPayloadSolo.blocks[0].includes('下文邻句：') &&
        !r33FixPayloadSolo.user.includes(r33FixUncheckedMark),
      'R3-3 修复：无邻文实收出现多余邻句或未列内容',
    );
    console.log(
      'R3-3 局部修复通过：确认框与实际请求共用同一份冻结清单；有邻文/无邻文/主动整本逐项比对页面与回环实收一致，未勾选资料不出现；取消与 Esc 零生成请求，再次发问与重试均重新确认且整本默认关闭',
    );

    // R3-5 逐句核验修复：空白临时学习本生产页面回归（相反证据/旁句否定/正确引文）
    r33Mock.statusConnected = false;
    r33Mock.chatResponse = null;
    const r35FixChatBefore = r33Mock.chatRequests.length;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 修复：页面回到未连接状态',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return Boolean(name) && Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：本地问答输入区就绪',
      async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
      8000,
    );

    const r35FixWriteDoc = (name, lines) => {
      const filePath = path.join(profileDir, `${name}.txt`);
      fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
      return filePath;
    };
    const r35FixNewBlankNotebook = async (name) => {
      await createNotebookViaUi(name);
      await waitFor(
        `R3-5 修复：空白临时学习本《${name}》就绪`,
        async () =>
          await evaluate(`(() => {
            const current = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
            return current === ${JSON.stringify(name)} && document.querySelectorAll('.doc-row').length === 0;
          })()`),
        15000,
        60,
      );
      await clickTab('问答');
      await waitFor(
        'R3-5 修复：新学习本问答区就绪',
        async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
        8000,
      );
    };
    const r35FixReadLastTurn = async () =>
      await evaluate(`(() => {
        const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
        const turn = turns[turns.length - 1];
        if (!turn) return null;
        const lines = Array.from(turn.querySelectorAll('.qa-local-line'));
        const sources = lines.map(row => ({
          quote: row.querySelector('.qa-local-text')?.textContent.trim(),
          head: row.querySelector('.qa-local-step-label')?.textContent.trim(),
          cite: Boolean(row.querySelector('.cite')),
        }));
        return {
          count: turns.length, question: turn.querySelector('.qa-q-text')?.textContent.trim(),
          mode: turn.querySelector('.qa-mode-tag')?.getAttribute('data-qa-mode'),
          sources, summaryText: sources[0]?.quote,
          hitTexts: Array.from(turn.querySelectorAll('.hit-item .hit-text')).map(el=>el.textContent.trim()),
          note: turn.querySelector('.qa-local-answer-note')?.textContent,
          verification: Boolean(turn.querySelector('[data-qa-local-verification], .claim-item, [data-local-blocked], [data-local-conflict]')),
          refusal: Boolean(turn.querySelector('[data-qa-refusal]')),
          consent: Boolean(document.querySelector('.qa-consent')),
        };
      })()`);
    const assertLocalQuotes = (turn, label) => {
      assert(turn && turn.sources.length > 0 && turn.sources.length <= 3, label + '：原句数量不符');
      assert(!turn.verification && !turn.refusal && !turn.consent, label + '：本地模式不应核验、拒答或联网');
      assert(turn.note.includes('不一定直接回答问题'), label + '：未标注原句局限');
      assert(turn.sources.every(s => s.cite && s.head && s.quote && turn.hitTexts.some(hit => hit.includes(s.quote))),
        label + '：原句与可回读依据不符 ' + JSON.stringify(turn.sources));
    };
    const r35FixAssertBothQuotes = (turn, label, titleA, titleB, quoteA, quoteB) => {
      assertLocalQuotes(turn, label);
      for (const [title,quote] of [[titleA,quoteA],[titleB,quoteB]]) {
        assert(turn.sources.some(s => s.head.includes(title.replace(/\.txt$/, '')) && s.quote.includes(quote)),
          label + '：不同说法必须各自保留原句与出处 ' + title + ' ' + quote);
      }
    };
    const r35FixAssertCleanTurn = (turn, label, expectedTexts) => {
      assertLocalQuotes(turn, label);
      for (const expected of expectedTexts) {
        assert(turn.sources.some(s => s.quote.includes(expected)), label + '：没有保留相关原句 ' + expected);
      }
    };

    const r35FixCangA = r35FixWriteDoc('仓单甲', ['梅林仓库这批样品已通过验收。']);
    const r35FixCangB = r35FixWriteDoc('仓单乙', ['梅林仓库这批样品未通过验收。']);
    const r35FixYanA = r35FixWriteDoc('雁塔通知甲', ['雁塔站星期六允许蓝组学生进馆。']);
    const r35FixYanB = r35FixWriteDoc('雁塔通知乙', ['雁塔站星期六不允许蓝组学生进馆。']);
    const r35FixYanC = r35FixWriteDoc('雁塔通知丙', [
      '雁塔站星期六允许蓝组学生进馆。记录仅供本周登记，不能拿来代替后续记录。',
    ]);
    const r35FixYanD = r35FixWriteDoc('雁塔通知丁', ['雁塔站星期日不允许蓝组学生进馆。']);
    const r35FixYanE = r35FixWriteDoc('雁塔通知戊', ['雁塔站星期六不允许红组学生进馆。']);
    const r35FixYanF = r35FixWriteDoc('雁塔通知己', ['雁塔站星期六不允许蓝组教师进馆。']);
    const r35FixBottle = r35FixWriteDoc('复核记录', [
      '白塔河边的红色水瓶装有 406 毫升清水。',
      '用同一个量具复核每次记录。',
      '原始水瓶为蓝色标牌，记录不含其他容器的数据。',
    ]);
    const r35FixQuestion = '梅林仓库这批样品通过验收了吗？';
    const r35FixYanQuestion = '雁塔站星期六允许蓝组学生进馆吗？';

    // 1) 甲乙导入顺序：两个空本分别按甲乙、乙甲导入
    const r35FixNbAB = `R3-5 修复甲乙 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35FixNbAB);
    await importViaUi(r35FixCangA, '仓单甲');
    await importViaUi(r35FixCangB, '仓单乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：仓单甲乙均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixQuestion, 'brief', 'R3-5 修复：甲乙简答完成');
    let r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '甲乙简答',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );
    const r35FixOpposeClicked = await evaluate(`(() => {
      const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
      const cite = Array.from(turn.querySelectorAll('.qa-local-line')).find(row => row.textContent.includes('仓单乙'))?.querySelector('.cite');
      if (!cite) return false;
      cite.click();
      return true;
    })()`);
    assert(r35FixOpposeClicked, 'R3-5 修复：反对方出处没有可点引用');
    await waitFor(
      'R3-5 修复：点击反对方出处打开仓单乙原文',
      async () =>
        await evaluate(`(document.querySelector('.reader-title')?.textContent ?? '').trim() === '仓单乙'`),
      10000,
      60,
    );
    await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
    await waitFor(
      'R3-5 修复：从仓单乙原文返回',
      async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
      8000,
      60,
    );

    await r33Ask(r35FixQuestion, 'explain', 'R3-5 修复：甲乙从头讲完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '甲乙从头讲',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      2,
    );
    await r33Ask(r35FixQuestion, 'think', 'R3-5 修复：甲乙先让我想完成');
    assert(!(await evaluate(`document.querySelector('.qa-turn:last-child').textContent.includes('通过验收。')`)), '思考时泄露结论');
    await evaluate(`document.querySelector('.qa-turn:last-child .qa-think-reveal').click()`);
    await waitFor('揭示甲乙原句', async () => await evaluate(`Boolean(document.querySelector('.qa-turn:last-child .qa-think-revealed'))`));
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '甲乙先让我想',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      2,
    );

    // 刷新后仍保留冲突回合与双方出处
    const r35FixTurnsBeforeReload = r35FixTurn.count;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 修复：刷新后恢复学习本与问答',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r35FixNbAB)} && Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：刷新后回合数恢复',
      async () =>
        await evaluate(
          `document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length === ${r35FixTurnsBeforeReload}`,
        ),
      10000,
      60,
    );
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '刷新后冲突回合',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      2,
    );

    // 单份勾选、重新勾选与换问法
    await r33ToggleDoc('仓单乙', 'R3-5 修复：取消勾选仓单乙');
    await r33Ask(r35FixQuestion, 'brief', 'R3-5 修复：只选仓单甲完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '只选仓单甲', ['梅林仓库这批样品已通过验收']);
    assert(
      !r35FixTurn.summaryText.includes('未通过验收') &&
        !r35FixTurn.hitTexts.some((text) => text.includes('未通过验收')),
      `R3-5 修复：未勾选的仓单乙仍出现在回答或命中中（${JSON.stringify(r35FixTurn)}）`,
    );
    await r33ToggleDoc('仓单甲', 'R3-5 修复：取消勾选仓单甲');
    await r33ToggleDoc('仓单乙', 'R3-5 修复：重新勾选仓单乙');
    await r33Ask(r35FixQuestion, 'brief', 'R3-5 修复：只选仓单乙完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '只选仓单乙', ['梅林仓库这批样品未通过验收']);
    assert(
      !r35FixTurn.summaryText.includes('已通过验收') &&
        !r35FixTurn.hitTexts.some((text) => text.includes('已通过验收')),
      `R3-5 修复：未勾选的仓单甲仍出现在回答或命中中（${JSON.stringify(r35FixTurn)}）`,
    );
    await r33ToggleDoc('仓单甲', 'R3-5 修复：重新勾选仓单甲');
    await r33Ask(r35FixQuestion, 'brief', 'R3-5 修复：重新双选完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '重新双选',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );
    const r35FixAltQuestion = '梅林仓库样品验收结果如何？';
    await r33Ask(r35FixAltQuestion, 'brief', 'R3-5 修复：换问法完成');
    r35FixTurn = await r35FixReadLastTurn();
    assert(r35FixTurn.question === r35FixAltQuestion, 'R3-5 修复：换问法后问题记录不一致');
    r35FixAssertBothQuotes(
      r35FixTurn,
      '换问法',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );

    // 2) 乙甲导入顺序：先导入仓单乙也必须是冲突，而不是先导入哪份答哪份
    const r35FixNbBA = `R3-5 修复乙甲 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35FixNbBA);
    await importViaUi(r35FixCangB, '仓单乙');
    await importViaUi(r35FixCangA, '仓单甲');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：仓单乙甲均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixQuestion, 'brief', 'R3-5 修复：乙甲简答完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '乙甲简答',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );
    await switchToNotebook(r35FixNbAB);
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：切回甲乙学习本恢复勾选与回合',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true') &&
            document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length >= 6;
        })()`),
      15000,
      60,
    );
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '切本后甲乙',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );

    // 3) 雁塔站真冲突、旁句否定不误报、不同日期/组别/对象不误报
    const r35FixNbYan = `R3-5 修复雁塔 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35FixNbYan);
    await importViaUi(r35FixYanA, '雁塔通知甲');
    await importViaUi(r35FixYanB, '雁塔通知乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：雁塔允许与不允许均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixYanQuestion, 'brief', 'R3-5 修复：雁塔真冲突简答完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35FixTurn,
      '雁塔真冲突',
      '雁塔通知甲.txt',
      '雁塔通知乙.txt',
      '雁塔站星期六允许蓝组学生进馆',
      '雁塔站星期六不允许蓝组学生进馆',
      1,
    );

    await r33ToggleDoc('雁塔通知乙', 'R3-5 修复：取消勾选雁塔通知乙');
    await importViaUi(r35FixYanD, '雁塔通知丁');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：雁塔甲与丁勾选就绪',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 3 &&
            checked.length === 2 &&
            checked.includes('雁塔通知甲') &&
            checked.includes('雁塔通知丁');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixYanQuestion, 'brief', 'R3-5 修复：不同日期不误报完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '不同日期', ['星期六允许', '蓝组学生']);
    assert(
      r35FixTurn.hitTexts.some((text) => text.includes('星期日')),
      `R3-5 修复：不同日期资料未被检索命中，无法验证不误报（${JSON.stringify(r35FixTurn.hitTexts)}）`,
    );

    await r33ToggleDoc('雁塔通知丁', 'R3-5 修复：取消勾选雁塔通知丁');
    await importViaUi(r35FixYanE, '雁塔通知戊');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：雁塔甲与戊勾选就绪',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 4 &&
            checked.length === 2 &&
            checked.includes('雁塔通知甲') &&
            checked.includes('雁塔通知戊');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixYanQuestion, 'brief', 'R3-5 修复：不同组别不误报完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '不同组别', ['星期六允许', '蓝组学生']);
    assert(
      r35FixTurn.hitTexts.some((text) => text.includes('红组')),
      `R3-5 修复：不同组别资料未被检索命中，无法验证不误报（${JSON.stringify(r35FixTurn.hitTexts)}）`,
    );

    await r33ToggleDoc('雁塔通知戊', 'R3-5 修复：取消勾选雁塔通知戊');
    await importViaUi(r35FixYanF, '雁塔通知己');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：雁塔甲与己勾选就绪',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 5 &&
            checked.length === 2 &&
            checked.includes('雁塔通知甲') &&
            checked.includes('雁塔通知己');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixYanQuestion, 'brief', 'R3-5 修复：不同对象不误报完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '不同对象', ['星期六允许', '蓝组学生']);
    assert(
      r35FixTurn.hitTexts.some((text) => text.includes('教师')),
      `R3-5 修复：不同对象资料未被检索命中，无法验证不误报（${JSON.stringify(r35FixTurn.hitTexts)}）`,
    );

    const r35FixNbExtra = `R3-5 修复旁句 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35FixNbExtra);
    await importViaUi(r35FixYanA, '雁塔通知甲');
    await importViaUi(r35FixYanC, '雁塔通知丙');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：两份允许通知均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 &&
            rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35FixYanQuestion, 'brief', 'R3-5 修复：旁句否定不误报完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '两份允许加旁句否定', ['星期六允许蓝组学生进馆']);
    assert(
      r35FixTurn.hitTexts.some((text) => text.includes('记录仅供本周登记')) &&
        r35FixTurn.hitTexts.some((text) => text.includes('不能拿来代替后续记录')),
      `R3-5 修复：含旁句否定的资料未参与检索，无法验证不误报（${JSON.stringify(r35FixTurn.hitTexts)}）`,
    );

    // 4) 红色水瓶：正确引文出现且结论受支持，不被后文旁句否定撤回
    const r35FixNbBottle = `R3-5 修复水瓶 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35FixNbBottle);
    await importViaUi(r35FixBottle, '复核记录');
    await clickTab('问答');
    await waitFor(
      'R3-5 修复：水瓶复核记录已勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 1 &&
            rows[0].querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true';
        })()`),
      15000,
      60,
    );
    await r33Ask('红色水瓶装有多少毫升清水？', 'brief', 'R3-5 修复：红色水瓶简答完成');
    r35FixTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35FixTurn, '红色水瓶 406', ['红色水瓶', '406']);
    assert(
      r35FixTurn.hitTexts.some((text) => text.includes('不含其他容器')),
      `R3-5 修复：水瓶后文否定句未参与检索，无法验证不撤回（${JSON.stringify(r35FixTurn.hitTexts)}）`,
    );
    const r35FixBottleCite = await evaluate(`(() => {
      const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
      const cite = turn?.querySelector('.qa-local-line .cite');
      if (!cite) return false;
      cite.click();
      return true;
    })()`);
    assert(r35FixBottleCite, 'R3-5 修复：水瓶命中缺少可点原文引用');
    await waitFor(
      'R3-5 修复：点击水瓶命中打开原文',
      async () =>
        await evaluate(`(document.querySelector('.reader-title')?.textContent ?? '').trim() === '复核记录'`),
      10000,
      60,
    );
    await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
    await waitFor(
      'R3-5 修复：从水瓶原文返回',
      async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
      8000,
      60,
    );
    assert(
      r33Mock.chatRequests.length === r35FixChatBefore,
      `R3-5 修复：未连接本地问答不应发出生成请求（前 ${r35FixChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 离线原句和出处通过，复查两种导入顺序、刷新、切本、勾选、日期和旁句否定',
    );

    // R3-5 冲突复修：空白临时学习本生产页面回归（保存/导出、同段多句、条件与量值）
    const r35cDownloadDir = path.join(profileDir, 'downloads-r35c');
    fs.mkdirSync(r35cDownloadDir, { recursive: true });
    try {
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: r35cDownloadDir,
        eventsEnabled: false,
      });
    } catch {
      // 旧版浏览器回退到页面级下载设置
    }
    try {
      await send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: r35cDownloadDir,
      });
    } catch {
      // 已在浏览器级设置
    }
    const r35cClearDownloads = () => {
      for (const name of fs.readdirSync(r35cDownloadDir)) {
        try {
          fs.rmSync(path.join(r35cDownloadDir, name), { recursive: true, force: true });
        } catch {
          // 忽略临时下载清理失败
        }
      }
    };
    const r35cWaitDownload = async (ext, label) => {
      let found = '';
      await waitFor(
        label,
        async () => {
          const files = fs
            .readdirSync(r35cDownloadDir)
            .filter((name) => name.endsWith(ext) && !name.endsWith('.crdownload'));
          if (files.length === 0) return false;
          const filePath = path.join(r35cDownloadDir, files[0]);
          const stat = fs.statSync(filePath);
          if (!stat.size) return false;
          found = filePath;
          return true;
        },
        15000,
        100,
      );
      return fs.readFileSync(found, 'utf8');
    };
    const r35cReadWs = async () =>
      await evaluate(`new Promise((resolve, reject) => {
        const req = indexedDB.open('xunye-db');
        req.onerror = () => reject(new Error('无法打开 IndexedDB'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['kv', 'notebooks', 'nb_workspaces'], 'readonly');
          const activeReq = tx.objectStore('kv').get('xunye.meta.activeNotebook');
          const notebooksReq = tx.objectStore('notebooks').getAll();
          const wsAllReq = tx.objectStore('nb_workspaces').getAll();
          tx.onerror = () => reject(new Error('读取学习本失败'));
          tx.oncomplete = () => {
            const activeId = activeReq.result && activeReq.result.value;
            const notebooks = notebooksReq.result || [];
            const nb = notebooks.find((item) => item.id === activeId) || notebooks.find((item) => item.isDefault) || notebooks[0];
            const rec = (wsAllReq.result || []).find((item) => item.notebookId === (nb && nb.id));
            const ws = rec && rec.workspace;
            resolve(ws ? {
              notebookId: rec.notebookId,
              notebookName: nb ? nb.name : '',
              notes: ws.notes || [],
              excerpts: ws.excerpts || [],
              cards: ws.cards || [],
              qaTurns: (ws.qaTurns || []).map((t) => ({
                id: t.id,
                question: t.question,
                mode: t.mode,
                qaMode: t.qaMode,
                answer: t.answer || '',
                localAnswer: t.localAnswer || null,
                verification: t.verification ? { counts: t.verification.counts, items: t.verification.items } : null,
                hits: (t.hits || []).map((h) => ({
                  index: h.index,
                  docTitle: h.docTitle,
                  docId: h.docId,
                  anchor: h.anchor || null,
                  snapshotQuote: h.snapshot ? h.snapshot.quote : '',
                })),
              })),
            } : null);
          };
        };
      })`);
    const r35cWaitState = async (predicate, label, timeout = 10000) => {
      const end = Date.now() + timeout;
      let last = null;
      while (Date.now() < end) {
        last = await r35cReadWs();
        if (last && predicate(last)) return last;
        await sleep(120);
      }
      throw new Error(
        `等待超时：${label}（${JSON.stringify(
          last
            ? {
                notes: last.notes.length,
                excerpts: last.excerpts.length,
                cards: last.cards.length,
                turns: last.qaTurns.length,
              }
            : null,
        )}）`,
      );
    };
    const r35cClickLastTurnSave = async (selector, label) => {
      await evaluate("Array.from(document.querySelectorAll('[data-qa-turn-id]')).at(-1)?.querySelector('[data-qa-save][aria-expanded=false]')?.click()");
      await waitFor('当前回答保存菜单展开', async () => evaluate("Array.from(document.querySelectorAll('[data-qa-turn-id]')).at(-1)?.querySelector('.save-menu')?.getClientRects().length"));
      const ok = await evaluate(`(() => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const btn = turn?.querySelector(${JSON.stringify(selector)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(ok, `${label}：未找到保存按钮 ${selector}`);
    };
    const r35cGeneratedEntries = (ws) =>
      ws.notes.flatMap((note) =>
        (note.entries || [])
          .filter((entry) => entry.kind === 'generated')
          .map((entry) => ({ noteId: note.id, text: entry.text, sourceRefs: entry.sourceRefs || [] })),
      );
    const r35cAssertQuotesText = (text, label, options = {}) => {
      const unique = options.unique !== false;
      assert(typeof text === 'string' && text.length > 0, `${label}：保存文本为空`);
      assert(
        text.includes('资料里最相关的原句'),
        label + '：缺本地原句标识',
      );
      assert(
        text.includes('已通过验收') && text.includes('未通过验收'),
        `${label}：缺少双方原句（${text}）`,
      );
      assert(
        text.includes('仓单甲') && text.includes('仓单乙'),
        `${label}：缺少双方出处标题（${text}）`,
      );
      assert(
        text.includes('v1') && text.includes('第 1 段'),
        `${label}：缺少版本或段位（${text}）`,
      );
      assert(
        text.includes('不一定直接回答问题') && !text.includes('证据冲突'),
        label + '：未保留检索局限或错误裁定冲突',
      );
      if (unique) {
        assert(!text.includes('已核验'), `${label}：冲突内容不得标为已核验（${text}）`);
        assert(
          (text.match(/梅林仓库这批样品已通过验收/g) || []).length === 1,
          `${label}：通过方结论重复或缺失（${text}）`,
        );
        assert(
          (text.match(/梅林仓库这批样品未通过验收/g) || []).length === 1,
          `${label}：未通过方结论重复或缺失（${text}）`,
        );
      } else {
        assert(
          (text.match(/梅林仓库这批样品未通过验收/g) || []).length === 1,
          `${label}：冲突块应只出现一次（${text.slice(0, 200)}）`,
        );
        const conflictPart = text.slice(text.lastIndexOf('【资料里最相关的原句】'));
        assert(
          !conflictPart.includes('已核验'),
          `${label}：冲突块自身不得标为已核验（${conflictPart.slice(0, 200)}）`,
        );
      }
    };
    const r35cSaveAllThree = async (label) => {
      await clickTab('问答');
      const before = await r35cReadWs();
      const noteBefore = before ? r35cGeneratedEntries(before).length : 0;
      const excerptBefore = before ? before.excerpts.length : 0;
      const cardBefore = before ? before.cards.length : 0;
      await r35cClickLastTurnSave('[data-qa-save-note]', `${label} 存笔记`);
      const afterNote = await r35cWaitState(
        (ws) => r35cGeneratedEntries(ws).length > noteBefore,
        `${label} 存笔记落盘`,
      );
      const entries = r35cGeneratedEntries(afterNote);
      const noteEntry = entries[entries.length - 1];
      await clickTab('问答');
      await r35cClickLastTurnSave('[data-qa-save-excerpt]', `${label} 存摘录`);
      const afterExcerpt = await r35cWaitState(
        (ws) => ws.excerpts.length > excerptBefore,
        `${label} 存摘录落盘`,
      );
      const excerpt = afterExcerpt.excerpts[0];
      await clickTab('问答');
      await r35cClickLastTurnSave('[data-qa-save-card]', `${label} 存闪卡`);
      const afterCard = await r35cWaitState(
        (ws) => ws.cards.length > cardBefore,
        `${label} 存闪卡落盘`,
      );
      const card = afterCard.cards[0];
      return { noteEntry, excerpt, card, ws: afterCard };
    };
    const r35cSaveLocalNote = async (label) => {
      const before = await r35cReadWs();
      const noteBefore = before ? r35cGeneratedEntries(before).length : 0;
      await clickTab('问答');
      await r35cClickLastTurnSave('[data-qa-save-note]', `${label} 存本地原句笔记`);
      const ws = await r35cWaitState(
        (state) => r35cGeneratedEntries(state).length > noteBefore,
        `${label} 存本地原句笔记落盘`,
      );
      const entries = r35cGeneratedEntries(ws);
      const entry = entries[entries.length - 1];
      const note = ws.notes.find((item) => item.id === entry.noteId);
      return {
        entry,
        noteId: entry.noteId,
        noteEntries: (note?.entries || []).length,
        noteVersions: (note?.versions || []).length,
      };
    };
    const r35cClickConflictSource = async (sourcePosition, label) => {
      const clicked = await evaluate(`(() => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const rows = Array.from(turn?.querySelectorAll('.qa-local-line') ?? []);
        const row = rows[${sourcePosition}];
        const cite = row?.querySelector('.cite');
        if (!cite) return false;
        cite.click();
        return true;
      })()`);
      assert(clicked, `${label}：冲突出处缺少可点引用`);
      await waitFor(
        `${label}：打开原文并定位句级高亮`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
        10000,
        60,
      );
      const hit = await evaluate(`(() => ({
        title: (document.querySelector('.reader-title')?.textContent || '').trim(),
        hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
      }))()`);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `${label}：返回资料列表`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
      return hit;
    };
    const r35cReadNotesUi = async () =>
      await evaluate(`(() => ({
        body: document.querySelector('.note-body')?.value || '',
        entries: Array.from(document.querySelectorAll('.note-entry')).map((el) => ({
          text: (el.querySelector('.note-entry-text')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          links: Array.from(el.querySelectorAll('.note-source-link')).map((btn) => (btn.textContent || '').replace(/\\s+/g, ' ').trim()),
        })),
      }))()`);
    const r35cReadExcerptsUi = async () =>
      await evaluate(`Array.from(document.querySelectorAll('.excerpt-text')).map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())`);
    const r35cOpenCardBack = async (label) => {
      await openTool('闪卡');
      await waitFor(
        `${label}：闪卡页打开`,
        async () =>
          await evaluate(`(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim() === '闪卡' && Boolean(document.querySelector('[data-cards-export]'))`),
        10000,
        80,
      );
      const flipped = await evaluate(`(() => {
        const btn = document.querySelector('[data-card-flip]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(flipped, `${label}：未找到闪卡翻面按钮`);
      await waitFor(
        `${label}：闪卡背面显示`,
        async () => await evaluate(`Boolean(document.querySelector('.flashcard-back'))`),
        6000,
        60,
      );
      return await evaluate(`(document.querySelector('.flashcard-back')?.textContent || '').replace(/\\s+/g, ' ').trim()`);
    };

    const r35cQuestion = '梅林仓库这批样品通过验收了吗？';
    const r35cNbAB = `R3-5 复修保存甲乙 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35cNbAB);
    await importViaUi(r35FixCangA, '仓单甲');
    await importViaUi(r35FixCangB, '仓单乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：保存本甲乙均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33ToggleDoc('仓单乙', 'R3-5 复修：保存本先取消仓单乙');
    await r33Ask(r35cQuestion, 'brief', 'R3-5 复修：保存本先问已验证简答');
    let r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '保存本已验证简答', ['梅林仓库这批样品已通过验收']);
    const r35cPrevNote = await r35cSaveLocalNote('R3-5 复修甲乙');
    await clickTab('问答');
    await r33ToggleDoc('仓单乙', 'R3-5 复修：保存本重新勾选仓单乙');
    await r33Ask(r35cQuestion, 'brief', 'R3-5 复修：保存本冲突简答');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35cTurn,
      '保存本冲突简答',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );
    const r35cAbSaved = await r35cSaveAllThree('R3-5 复修甲乙');
    r35cAssertQuotesText(r35cAbSaved.noteEntry.text, '甲乙存笔记');
    r35cAssertQuotesText(r35cAbSaved.excerpt.text, '甲乙存摘录');
    r35cAssertQuotesText(r35cAbSaved.card.back, '甲乙存闪卡背面');
    assert(
      r35cAbSaved.noteEntry.text === r35cAbSaved.card.back,
      'R3-5 复修：同一回合存笔记与闪卡背面内容应一致',
    );
    assert(
      r35cAbSaved.noteEntry.sourceRefs.length >= 2 &&
        r35cAbSaved.excerpt.sourceRefs?.length >= 2 &&
        r35cAbSaved.card.evidence?.length >= 2,
      `R3-5 复修：三种保存未保留双方出处（${JSON.stringify({
        noteRefs: r35cAbSaved.noteEntry.sourceRefs.length,
        excerptRefs: r35cAbSaved.excerpt.sourceRefs?.length ?? 0,
        cardEvidence: r35cAbSaved.card.evidence?.length ?? 0,
      })}）`,
    );
    const r35cAnchorQuotes = [
      ...r35cAbSaved.noteEntry.sourceRefs.map((ref) => ref.anchor?.quote || ref.quote || ''),
      ...r35cAbSaved.card.evidence.map((ev) => ev.anchor?.quote || ev.quote || ''),
    ].join('|');
    assert(
      r35cAnchorQuotes.includes('已通过验收') && r35cAnchorQuotes.includes('未通过验收'),
      `R3-5 复修：保存出处未保留双方原句锚点（${r35cAnchorQuotes}）`,
    );
    const r35cAbAfter = await r35cReadWs();
    const r35cAbNote = r35cAbAfter.notes.find((note) => note.id === r35cPrevNote.noteId);
    const r35cAbGenerated = r35cGeneratedEntries(r35cAbAfter).filter(
      (entry) => entry.noteId === r35cPrevNote.noteId,
    );
    assert(
      r35cAbGenerated.length >= 2 &&
        r35cAbGenerated[0].text === r35cPrevNote.entry.text &&
        r35cAbGenerated[0].text.includes('已通过验收'),
      'R3-5 复修：追加冲突笔记覆盖了已有生成条目',
    );
    assert(
      (r35cAbNote?.versions?.length ?? 0) > r35cPrevNote.noteVersions,
      'R3-5 复修：追加冲突笔记未保留旧版历史',
    );

    const r35cNbBA = `R3-5 复修保存乙甲 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35cNbBA);
    await importViaUi(r35FixCangB, '仓单乙');
    await importViaUi(r35FixCangA, '仓单甲');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：保存本乙甲均勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33ToggleDoc('仓单甲', 'R3-5 复修：保存本乙甲先取消仓单甲');
    await r33Ask(r35cQuestion, 'brief', 'R3-5 复修：乙甲先问已验证简答');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '保存本乙甲已验证简答', ['梅林仓库这批样品未通过验收']);
    const r35cBaPrevNote = await r35cSaveLocalNote('R3-5 复修乙甲');
    await clickTab('问答');
    await r33ToggleDoc('仓单甲', 'R3-5 复修：保存本乙甲重新勾选仓单甲');
    await r33Ask(r35cQuestion, 'brief', 'R3-5 复修：乙甲冲突简答');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35cTurn,
      '保存本乙甲冲突简答',
      '仓单甲.txt',
      '仓单乙.txt',
      '梅林仓库这批样品已通过验收',
      '梅林仓库这批样品未通过验收',
      1,
    );
    const r35cBaSaved = await r35cSaveAllThree('R3-5 复修乙甲');
    r35cAssertQuotesText(r35cBaSaved.noteEntry.text, '乙甲存笔记');
    r35cAssertQuotesText(r35cBaSaved.excerpt.text, '乙甲存摘录');
    r35cAssertQuotesText(r35cBaSaved.card.back, '乙甲存闪卡背面');
    assert(
      r35cBaSaved.noteEntry.text === r35cAbSaved.noteEntry.text,
      `R3-5 复修：甲乙/乙甲保存的冲突文本不一致（${JSON.stringify({
        ab: r35cAbSaved.noteEntry.text,
        ba: r35cBaSaved.noteEntry.text,
      })}）`,
    );
    assert(
      r35cBaSaved.excerpt.text === r35cAbSaved.excerpt.text &&
        r35cBaSaved.card.back === r35cAbSaved.card.back,
      'R3-5 复修：乙甲摘录或闪卡背面随导入顺序改变',
    );
    assert(
      r35cBaSaved.noteEntry.sourceRefs.length >= 2 &&
        r35cBaSaved.card.evidence?.length >= 2,
      'R3-5 复修：乙甲保存未保留双方出处',
    );
    const r35cBaAfter = await r35cReadWs();
    const r35cBaNote = r35cBaAfter.notes.find((note) => note.id === r35cBaPrevNote.noteId);
    assert(
      r35cGeneratedEntries(r35cBaAfter).filter((entry) => entry.noteId === r35cBaPrevNote.noteId).length >= 2 &&
        (r35cBaNote?.versions?.length ?? 0) > r35cBaPrevNote.noteVersions,
      'R3-5 复修：乙甲追加冲突笔记覆盖旧条目或未留旧版',
    );

    // 刷新、切本后重开，再真实下载 Markdown 与 CSV 并回读正文/背面
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 复修：刷新后恢复乙甲学习本',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r35cNbBA)} && Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    await clickTab('笔记');
    let r35cNotesUi = await r35cReadNotesUi();
    const r35cBaUiConflict = r35cNotesUi.entries.find(
      (entry) => entry.text.includes('已通过验收') && entry.text.includes('未通过验收'),
    );
    assert(
      r35cBaUiConflict &&
        r35cBaUiConflict.text.includes('已通过验收') &&
        r35cBaUiConflict.text.includes('未通过验收') &&
        r35cBaUiConflict.text.includes('仓单甲') &&
        r35cBaUiConflict.text.includes('仓单乙'),
      `R3-5 复修：刷新后乙甲笔记冲突内容丢失（${JSON.stringify(r35cNotesUi)}）`,
    );
    let r35cExcerptsUi = await r35cReadExcerptsUi();
    assert(
      r35cExcerptsUi.some((text) => text.includes('不一定直接回答问题') && text.includes('已通过验收') && text.includes('未通过验收')),
      `R3-5 复修：刷新后乙甲摘录冲突内容丢失（${JSON.stringify(r35cExcerptsUi)}）`,
    );
    let r35cCardBack = await r35cOpenCardBack('R3-5 复修刷新乙甲');
    r35cAssertQuotesText(r35cCardBack, '刷新后乙甲闪卡背面');

    await switchToNotebook(r35cNbAB);
    await clickTab('笔记');
    r35cNotesUi = await r35cReadNotesUi();
    const r35cAbUiConflict = r35cNotesUi.entries.find(
      (entry) => entry.text.includes('已通过验收') && entry.text.includes('未通过验收'),
    );
    assert(
      r35cAbUiConflict &&
        r35cAbUiConflict.text.includes('已通过验收') &&
        r35cAbUiConflict.text.includes('未通过验收') &&
        r35cNotesUi.body.includes('不一定直接回答问题') &&
        r35cNotesUi.body.includes('已通过验收') &&
        r35cNotesUi.body.includes('未通过验收'),
      `R3-5 复修：切本后甲乙笔记未保留冲突正文（${JSON.stringify(r35cNotesUi)}）`,
    );
    r35cExcerptsUi = await r35cReadExcerptsUi();
    assert(
      r35cExcerptsUi.some((text) => text.includes('不一定直接回答问题') && text.includes('已通过验收') && text.includes('未通过验收')),
      `R3-5 复修：切本后甲乙摘录冲突内容丢失（${JSON.stringify(r35cExcerptsUi)}）`,
    );
    const r35cAbLinks = r35cAbUiConflict.links;
    assert(
      r35cAbLinks.length >= 2,
      `R3-5 复修：冲突笔记缺少双方可回读出处（${JSON.stringify(r35cAbUiConflict)}）`,
    );
    const r35cLinkHits = [];
    for (let i = 0; i < r35cAbLinks.length; i += 1) {
      const clicked = await evaluate(`(() => {
        const entry = Array.from(document.querySelectorAll('.note-entry')).find(
          el => (el.textContent || '').includes('已通过验收') && (el.textContent || '').includes('未通过验收'),
        );
        const links = Array.from(entry?.querySelectorAll('.note-source-link') ?? []);
        const link = links[${i}];
        if (!link) return false;
        link.click();
        return true;
      })()`);
      assert(clicked, `R3-5 复修：第 ${i + 1} 个笔记出处不可点击`);
      await waitFor(
        `R3-5 复修：第 ${i + 1} 个笔记出处打开原文`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
        10000,
        60,
      );
      const info = await evaluate(`(() => ({
        title: (document.querySelector('.reader-title')?.textContent || '').trim(),
        hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
      }))()`);
      r35cLinkHits.push(info);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `R3-5 复修：第 ${i + 1} 个笔记出处返回`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
    }
    assert(
      r35cLinkHits.some((item) => item.title.includes('仓单甲') && item.hit.includes('已通过验收')) &&
        r35cLinkHits.some((item) => item.title.includes('仓单乙') && item.hit.includes('未通过验收')),
      `R3-5 复修：笔记出处未按双方原句回读（${JSON.stringify(r35cLinkHits)}）`,
    );

    await clickTab('笔记');
    r35cClearDownloads();
    await evaluate("document.querySelector('[data-note-menu]').click()");
    await waitFor('笔记菜单打开',async()=>await evaluate("!!document.querySelector('.notes-tools .menu')"));
    const r35cMdClicked = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.notes-tools button')).find(
        (el) => (el.textContent || '').trim() === '导出 Markdown',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r35cMdClicked, 'R3-5 复修：未找到导出 Markdown 按钮');
    const r35cMd = await r35cWaitDownload('.md', 'R3-5 复修：真实下载 Markdown');
    r35cAssertQuotesText(r35cMd, 'Markdown 导出正文', { unique: false });
    assert(
      r35cMd.includes('## 正文') && r35cMd.includes('已通过验收') && r35cMd.includes('未通过验收'),
      `R3-5 复修：Markdown 正文未保留冲突内容（${r35cMd.slice(0, 300)}）`,
    );
    r35cCardBack = await r35cOpenCardBack('R3-5 复修下载闪卡');
    r35cAssertQuotesText(r35cCardBack, '下载前闪卡背面');
    r35cClearDownloads();
    const r35cCsvClicked = await evaluate(`(() => {
      const btn = document.querySelector('[data-cards-export]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r35cCsvClicked, 'R3-5 复修：未找到导出 CSV 按钮');
    const r35cCsv = await r35cWaitDownload('.csv', 'R3-5 复修：真实下载闪卡 CSV');
    const r35cCsvRows = parseCardsCsv(r35cCsv);
    assert(r35cCsvRows.length >= 1, 'R3-5 复修：下载的闪卡 CSV 无法回读');
    const r35cCsvCard = r35cCsvRows.find((card) => card.back.includes('已通过验收') || card.back.includes('未通过验收'));
    assert(r35cCsvCard, `R3-5 复修：CSV 背面列缺少冲突原句（${JSON.stringify(r35cCsvRows.map((card) => card.back))}）`);
    r35cAssertQuotesText(r35cCsvCard.back, 'CSV 闪卡背面');

    // 2) 同一段两句相反结论、句序互换与“尚未通过”冲突，双方可点回各自原句
    const r35cSameParagraph = '梅林仓库这批样品已通过验收。梅林仓库这批样品未通过验收。';
    const r35cSameParagraphRev = '梅林仓库这批样品未通过验收。梅林仓库这批样品已通过验收。';
    const r35cSameA = r35FixWriteDoc('同段仓单正序', [r35cSameParagraph]);
    const r35cSameB = r35FixWriteDoc('同段仓单倒序', [r35cSameParagraphRev]);
    for (const [label, filePath, docTitle] of [
      ['同段正序', r35cSameA, '同段仓单正序'],
      ['同段倒序', r35cSameB, '同段仓单倒序'],
    ]) {
      const nb = `R3-5 复修${label} ${Date.now().toString(36)}`;
      await r35FixNewBlankNotebook(nb);
      await importViaUi(filePath, docTitle);
      await clickTab('问答');
      await waitFor(
        `R3-5 复修：${label}资料勾选`,
        async () =>
          await evaluate(`(() => {
            const rows = Array.from(document.querySelectorAll('.doc-row'));
            return rows.length === 1 && rows[0].querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true';
          })()`),
        15000,
        60,
      );
      await r33Ask(r35cQuestion, 'brief', `R3-5 复修：${label}提问`);
      r35cTurn = await r35FixReadLastTurn();
      r35FixAssertBothQuotes(
        r35cTurn,
        label,
        `${docTitle}.txt`,
        `${docTitle}.txt`,
        '梅林仓库这批样品已通过验收',
        '梅林仓库这批样品未通过验收',
        1,
      );
      const firstHit = await r35cClickConflictSource(0, `${label}第一方`);
      const secondHit = await r35cClickConflictSource(1, `${label}第二方`);
      assert(
        firstHit.title.includes(docTitle) &&
          secondHit.title.includes(docTitle) &&
          firstHit.hit !== secondHit.hit &&
          firstHit.hit.includes('验收') &&
          secondHit.hit.includes('验收') &&
          [firstHit.hit, secondHit.hit].some((hit) => hit.includes('已通过验收')) &&
          [firstHit.hit, secondHit.hit].some((hit) => hit.includes('未通过验收')),
        `R3-5 复修：${label}双方未各自回跳同段对应原句（${JSON.stringify({ firstHit, secondHit })}）`,
      );
      const r35cSameBefore = await r35cReadWs();
      const r35cSameNoteBefore = r35cGeneratedEntries(r35cSameBefore).length;
      await clickTab('问答');
      await r35cClickLastTurnSave('[data-qa-save-note]', `${label}存笔记`);
      const r35cSameAfter = await r35cWaitState(
        (ws) => r35cGeneratedEntries(ws).length > r35cSameNoteBefore,
        `${label}存笔记落盘`,
      );
      const r35cSameEntry = r35cGeneratedEntries(r35cSameAfter).pop();
      assert(
        r35cSameEntry &&
          r35cSameEntry.text.includes('已通过验收') &&
          r35cSameEntry.text.includes('未通过验收') &&
          (r35cSameEntry.text.includes('不一定直接回答问题') || r35cSameEntry.text.includes('资料里最相关的原句')) &&
          r35cSameEntry.text.includes(docTitle) &&
          r35cSameEntry.text.includes('v1') &&
          r35cSameEntry.sourceRefs.length >= 2 &&
          r35cSameEntry.sourceRefs.some((ref) => (ref.anchor?.quote || ref.quote || '').includes('已通过验收')) &&
          r35cSameEntry.sourceRefs.some((ref) => (ref.anchor?.quote || ref.quote || '').includes('未通过验收')),
        `R3-5 复修：${label}同段冲突保存未保留双方原句或句级出处（${JSON.stringify(r35cSameEntry)}）`,
      );
    }

    const r35cJxA = r35FixWriteDoc('锦溪复检甲', ['锦溪中心青桥批次已通过复检。']);
    const r35cJxB = r35FixWriteDoc('锦溪复检乙', ['锦溪中心青桥批次尚未通过复检。']);
    const r35cNbJx = `R3-5 复修锦溪 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35cNbJx);
    await importViaUi(r35cJxA, '锦溪复检甲');
    await importViaUi(r35cJxB, '锦溪复检乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：锦溪两份勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask('锦溪中心青桥批次通过复检了吗？', 'brief', 'R3-5 复修：锦溪复检提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35cTurn,
      '锦溪复检',
      '锦溪复检甲.txt',
      '锦溪复检乙.txt',
      '锦溪中心青桥批次已通过复检',
      '锦溪中心青桥批次尚未通过复检',
      1,
    );
    const r35cJxFirst = await r35cClickConflictSource(0, '锦溪第一方');
    const r35cJxSecond = await r35cClickConflictSource(1, '锦溪第二方');
    assert(
      [r35cJxFirst, r35cJxSecond].some((item) => item.title.includes('锦溪复检甲') && item.hit.includes('已通过复检')) &&
        [r35cJxFirst, r35cJxSecond].some((item) => item.title.includes('锦溪复检乙') && item.hit.includes('尚未通过复检')),
      `R3-5 复修：锦溪复检双方未回跳各自原句（${JSON.stringify({ r35cJxFirst, r35cJxSecond })}）`,
    );

    // 3) 逗号条件不误报；同条件不同量值冲突，东西量杯/不同日期/等价单位可区分
    const r35cSunny = r35FixWriteDoc('晴雨记录甲', ['晴天时，栖湖工坊允许橙组学员使用烘箱。']);
    const r35cRainy = r35FixWriteDoc('晴雨记录乙', ['雨天时，栖湖工坊不允许橙组学员使用烘箱。']);
    const r35cNbWeather = `R3-5 复修晴雨 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35cNbWeather);
    await importViaUi(r35cSunny, '晴雨记录甲');
    await importViaUi(r35cRainy, '晴雨记录乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：晴雨两份勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    await r33Ask('晴天时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 复修：晴天条件提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '晴天条件', ['晴天时，栖湖工坊允许橙组学员使用烘箱']);
    assert(
      r35cTurn.hitTexts.some((text) => text.includes('雨天时')) &&
        r35cTurn.hitTexts.some((text) => text.includes('晴天时')),
      `R3-5 复修：晴雨条件资料未同时参与检索（${JSON.stringify(r35cTurn.hitTexts)}）`,
    );

    const r35cCup328 = r35FixWriteDoc('量杯记录甲', ['同一轮，东侧量杯记录 328 毫升。']);
    const r35cCup516 = r35FixWriteDoc('量杯记录乙', ['同一轮，东侧量杯记录 516 毫升。']);
    const r35cCupWest = r35FixWriteDoc('量杯记录丙', ['同一轮，西侧量杯记录 516 毫升。']);
    const r35cCupDay2 = r35FixWriteDoc('量杯记录丁', ['10月2日，东侧量杯记录 516 毫升。']);
    const r35cCupLiter = r35FixWriteDoc('量杯记录戊', ['同一轮，东侧量杯记录 0.328 升。']);
    const r35cNbCup = `R3-5 复修量杯 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35cNbCup);
    await importViaUi(r35cCup328, '量杯记录甲');
    await importViaUi(r35cCup516, '量杯记录乙');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：同杯两份勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return rows.length === 2 && rows.every((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true');
        })()`),
      15000,
      60,
    );
    const r35cCupQuestion = '同一轮，东侧量杯记录了多少毫升？';
    await r33Ask(r35cCupQuestion, 'brief', 'R3-5 复修：同杯不同量值提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35cTurn,
      '同杯不同量值',
      '量杯记录甲.txt',
      '量杯记录乙.txt',
      '328 毫升',
      '516 毫升',
      1,
    );
    const r35cCupSides = r35cTurn.sources;
    const r35cCupCiteHit = await r35cClickConflictSource(0, '同杯第一方');
    assert(
      r35cCupCiteHit.hit.includes('毫升') && (r35cCupCiteHit.hit.includes('328') || r35cCupCiteHit.hit.includes('516')),
      `R3-5 复修：同杯冲突出处未定位到量值原句（${JSON.stringify(r35cCupCiteHit)}）`,
    );

    await r33ToggleDoc('量杯记录乙', 'R3-5 复修：取消同杯乙');
    await importViaUi(r35cCupWest, '量杯记录丙');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：东杯与西杯勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 3 && checked.length === 2 && checked.includes('量杯记录甲') && checked.includes('量杯记录丙');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35cCupQuestion, 'brief', 'R3-5 复修：东西量杯区分提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '东西量杯', ['328 毫升']);
    assert(
      r35cTurn.hitTexts.some((text) => text.includes('西侧')),
      `R3-5 复修：西侧量杯未参与检索（${JSON.stringify(r35cTurn.hitTexts)}）`,
    );

    await r33ToggleDoc('量杯记录丙', 'R3-5 复修：取消西杯');
    await importViaUi(r35cCupDay2, '量杯记录丁');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：东杯与次日勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 4 && checked.length === 2 && checked.includes('量杯记录甲') && checked.includes('量杯记录丁');
        })()`),
      15000,
      60,
    );
    await r33Ask('同一轮，东侧量杯记录了多少毫升？', 'brief', 'R3-5 复修：不同日期区分提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '不同日期量杯', ['328 毫升']);
    assert(
      r35cTurn.hitTexts.some((text) => text.includes('10月2日')),
      `R3-5 复修：不同日期量杯未参与检索（${JSON.stringify(r35cTurn.hitTexts)}）`,
    );

    await r33ToggleDoc('量杯记录丁', 'R3-5 复修：取消次日量杯');
    await importViaUi(r35cCupLiter, '量杯记录戊');
    await clickTab('问答');
    await waitFor(
      'R3-5 复修：东杯与升单位勾选',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          const checked = rows
            .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
            .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim())
            .sort();
          return rows.length === 5 && checked.length === 2 && checked.includes('量杯记录甲') && checked.includes('量杯记录戊');
        })()`),
      15000,
      60,
    );
    await r33Ask(r35cCupQuestion, 'brief', 'R3-5 复修：等价单位提问');
    r35cTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35cTurn, '等价单位', ['328 毫升']);
    assert(
      r35cTurn.hitTexts.some((text) => text.includes('0.328 升')),
      `R3-5 复修：等价单位资料未参与检索（${JSON.stringify(r35cTurn.hitTexts)}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35FixChatBefore,
      `R3-5 复修：本地复测不应发出生成请求（前 ${r35FixChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 多份资料中不同说法保持原样。存笔记、摘录、闪卡、Markdown 和 CSV 均保留原句与出处',
    );

    // R3-5 收尾：问题条件匹配、主句/附注、直接量值与摘录/闪卡逐出处回看（独立临时本 + 新合成材料）
    const r35wWaitDocsChecked = async (titles, label) =>
      await waitFor(
        label,
        async () =>
          await evaluate(`(() => {
            const rows = Array.from(document.querySelectorAll('.doc-row'));
            const checked = rows
              .filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
              .map((row) => (row.querySelector('.doc-title')?.textContent ?? '').trim());
            return ${JSON.stringify(titles)}.every((title) => checked.includes(title)) && checked.length === ${titles.length};
          })()`),
        15000,
        60,
      );
    const r35wAssertRelatedTurn = (turn, label, conditionToken) => {
      assertLocalQuotes(turn, label);
      assert(turn.question.includes(conditionToken), label + '：丢失所问条件');
      assert(turn.sources.every(s => s.head.includes('v1')), label + '：缺少来源版本');
    };
    const r35wClickExcerptSource = async (matchText, sourceIndex, label) => {
      const clicked = await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.excerpt-row')).find((el) =>
          ((el.querySelector('.excerpt-text')?.textContent ?? '').includes(${JSON.stringify(matchText)})),
        );
        const btn = row?.querySelector('[data-excerpt-source-index="${sourceIndex}"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `${label}：摘录第 ${sourceIndex + 1} 条出处按钮不存在`);
      await waitFor(
        `${label}：摘录第 ${sourceIndex + 1} 条出处打开原句`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
        10000,
        60,
      );
      const info = await evaluate(`(() => ({
        title: (document.querySelector('.reader-title')?.textContent || '').trim(),
        hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
      }))()`);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `${label}：摘录第 ${sourceIndex + 1} 条出处返回`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
      return info;
    };
    const r35wOpenCardBack = async (label) => {
      await openTool('闪卡');
      await waitFor(
        `${label}：闪卡页就绪`,
        async () =>
          await evaluate(`(document.querySelector('.tab.is-active .tab-main')?.textContent ?? '').trim() === '闪卡' && Boolean(document.querySelector('[data-cards-export]'))`),
        10000,
        80,
      );
      if (!(await evaluate(`Boolean(document.querySelector('.flashcard-back'))`))) {
        const flipped = await evaluate(`(() => {
          const btn = document.querySelector('[data-card-flip]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        assert(flipped, `${label}：未找到闪卡翻面按钮`);
      }
      await waitFor(
        `${label}：闪卡背面显示`,
        async () => await evaluate(`Boolean(document.querySelector('.flashcard-back'))`),
        6000,
        60,
      );
    };
    const r35wClickCardEvidence = async (evidenceIndex, label) => {
      await r35wOpenCardBack(label);
      const clicked = await evaluate(`(() => {
        const btn = document.querySelector('.flashcard-source [data-card-evidence-index="${evidenceIndex}"][data-card-open-source]');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `${label}：闪卡第 ${evidenceIndex + 1} 条原句出处按钮不存在或不可用`);
      await waitFor(
        `${label}：闪卡第 ${evidenceIndex + 1} 条原句打开`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
        10000,
        60,
      );
      const info = await evaluate(`(() => ({
        title: (document.querySelector('.reader-title')?.textContent || '').trim(),
        hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
      }))()`);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `${label}：闪卡第 ${evidenceIndex + 1} 条原句返回`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
      return info;
    };

    // 1) 问雨天答雨天；双序、改问法、只选一边与缺依据缺口；保存/刷新/切本
    const r35wSunnyPath = r35FixWriteDoc('天气新甲', ['晴天时，栖湖工坊允许橙组学员使用烘箱。']);
    const r35wRainyPath = r35FixWriteDoc('天气新乙', ['雨天时，栖湖工坊不允许橙组学员使用烘箱。']);
    const r35wRainQuestion = '雨天时，栖湖工坊允许橙组学员使用烘箱吗？';
    const r35wSunQuestion = '晴天时，栖湖工坊允许橙组学员使用烘箱吗？';
    const r35wNbAB = `R3-5 收尾晴雨甲乙 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbAB);
    await importViaUi(r35wSunnyPath, '天气新甲');
    await importViaUi(r35wRainyPath, '天气新乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['天气新甲', '天气新乙'], 'R3-5 收尾：晴雨甲乙均勾选');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 收尾：甲乙问雨天');
    let r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾甲乙问雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    assert(
      !r35wTurn.summaryText.includes('晴天时') &&
        r35wTurn.hitTexts.some((text) => text.includes('晴天时')) &&
        r35wTurn.hitTexts.some((text) => text.includes('雨天时')),
      `R3-5 收尾：问雨天未同时检索到晴雨两句或摘要误取晴天（${JSON.stringify({ summary: r35wTurn.summaryText, hits: r35wTurn.hitTexts })}）`,
    );
    const r35wRainSaved = await r35cSaveAllThree('R3-5 收尾雨天');
    for (const [label, text] of [
      ['笔记', r35wRainSaved.noteEntry.text],
      ['摘录', r35wRainSaved.excerpt.text],
      ['闪卡背面', r35wRainSaved.card.back],
    ]) {
      assert(
        text.includes('不一定直接回答问题') &&
          text.includes('雨天时，栖湖工坊不允许橙组学员使用烘箱') &&
          text.includes('晴天时，栖湖工坊允许橙组学员使用烘箱'),
        `R3-5 收尾：问雨天保存${label}写错条件（${text}）`,
      );
    }
    await clickTab('问答');
    await r33Ask(r35wSunQuestion, 'brief', 'R3-5 收尾：甲乙问晴天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾甲乙问晴天', ['晴天时，栖湖工坊允许橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('雨天时'), 'R3-5 收尾：问晴天误取雨天原句');

    await r33ToggleDoc('天气新乙', 'R3-5 收尾：只留晴天');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 收尾：只选晴天问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35wAssertRelatedTurn(r35wTurn, '只选晴天问雨天', '雨天');
    const r35wMissingNote = await r35cSaveLocalNote('R3-5 收尾缺雨天');
    assert(
      (r35wMissingNote.entry.text.includes('不一定直接回答问题') || r35wMissingNote.entry.text.includes('资料里最相关的原句')) &&
        r35wMissingNote.entry.text.includes('晴天时，栖湖工坊允许橙组学员使用烘箱') &&
        !r35wMissingNote.entry.text.includes('【已核验】'),
      `R3-5 收尾：缺条件保存未写缺口或混入另一条件原句（${r35wMissingNote.entry.text}）`,
    );

    await clickTab('问答');
    await r33ToggleDoc('天气新乙', 'R3-5 收尾：重新勾选雨天');
    await r33ToggleDoc('天气新甲', 'R3-5 收尾：只留雨天');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 收尾：只选雨天问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾只选雨天问雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    await r33Ask(r35wSunQuestion, 'brief', 'R3-5 收尾：只选雨天问晴天');
    r35wTurn = await r35FixReadLastTurn();
    r35wAssertRelatedTurn(r35wTurn, '只选雨天问晴天', '晴天');

    await r33ToggleDoc('天气新甲', 'R3-5 收尾：恢复晴雨双选');
    await r33Ask('如果雨天，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 收尾：改问法问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾改问法问雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);

    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 收尾：刷新后恢复晴雨甲乙本',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r35wNbAB)} && Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    let r35wWsAfterReload = await r35cReadWs();
    const r35wRainTurnPersisted = [...r35wWsAfterReload.qaTurns]
      .reverse()
      .find((turn) => turn.question === r35wRainQuestion && turn.localAnswer?.lines[0]?.text?.includes('雨天时'));
    assert(
      r35wRainTurnPersisted &&
        !r35wRainTurnPersisted.verification &&
        r35wRainTurnPersisted.hits.some(hit => hit.snapshotQuote.includes('雨天时')) &&
        r35wRainTurnPersisted.localAnswer.lines[0].text.includes('不允许'),
      `R3-5 收尾：刷新后雨天核验结果丢失或写回晴天（${JSON.stringify(r35wRainTurnPersisted)}）`,
    );
    assert(
      r35cGeneratedEntries(r35wWsAfterReload).some(
        (entry) => entry.text.includes('雨天时，栖湖工坊不允许') && entry.text.includes('晴天时，栖湖工坊允许'),
      ) &&
        r35wWsAfterReload.notes.some((note) =>
          (note.entries || []).some(
            (entry) => entry.kind === 'generated' && entry.text.includes('不一定直接回答问题') && entry.text.includes('晴天'),
          ),
        ),
      'R3-5 收尾：刷新后雨天保存或缺口保存丢失',
    );

    const r35wNbBA = `R3-5 收尾晴雨乙甲 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbBA);
    await importViaUi(r35wRainyPath, '天气新乙');
    await importViaUi(r35wSunnyPath, '天气新甲');
    await clickTab('问答');
    await r35wWaitDocsChecked(['天气新甲', '天气新乙'], 'R3-5 收尾：晴雨乙甲均勾选');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 收尾：乙甲问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾乙甲问雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    const r35wBaRainNote = await r35cSaveLocalNote('R3-5 收尾乙甲雨天');
    assert(
      r35wBaRainNote.entry.text.includes('雨天时，栖湖工坊不允许') &&
        r35wBaRainNote.entry.text.includes('晴天时，栖湖工坊允许'),
      'R3-5 收尾：乙甲顺序保存雨天结论反转',
    );
    await clickTab('问答');
    await r33Ask(r35wSunQuestion, 'brief', 'R3-5 收尾：乙甲问晴天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾乙甲问晴天', ['晴天时，栖湖工坊允许橙组学员使用烘箱']);
    await switchToNotebook(r35wNbAB);
    const r35wAbWsAfterSwitch = await r35cReadWs();
    assert(
      r35cGeneratedEntries(r35wAbWsAfterSwitch).some((entry) => entry.text.includes('雨天时，栖湖工坊不允许')),
      'R3-5 收尾：切本回甲乙后雨天保存内容丢失',
    );
    await switchToNotebook(r35wNbBA);
    const r35wBaWsAfterSwitch = await r35cReadWs();
    assert(
      r35cGeneratedEntries(r35wBaWsAfterSwitch).some((entry) => entry.text.includes('雨天时，栖湖工坊不允许')),
      'R3-5 收尾：切本回乙甲后雨天保存内容丢失',
    );

    // 2) 星期三/星期四、组别、有预约/无预约
    const r35wWedPath = r35FixWriteDoc('星期三新记录', ['星期三时，栖湖工坊允许橙组学员使用烘箱。']);
    const r35wThuPath = r35FixWriteDoc('星期四新记录', ['星期四时，栖湖工坊不允许橙组学员使用烘箱。']);
    const r35wResYesPath = r35FixWriteDoc('有预约新记录', ['有预约时，栖湖工坊允许橙组学员使用烘箱。']);
    const r35wResNoPath = r35FixWriteDoc('无预约新记录', ['无预约时，栖湖工坊不允许橙组学员使用烘箱。']);
    const r35wNbCond = `R3-5 收尾条件 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbCond);
    await importViaUi(r35wWedPath, '星期三新记录');
    await importViaUi(r35wThuPath, '星期四新记录');
    await importViaUi(r35wResYesPath, '有预约新记录');
    await importViaUi(r35wResNoPath, '无预约新记录');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['星期三新记录', '星期四新记录', '有预约新记录', '无预约新记录'],
      'R3-5 收尾：条件四份勾选',
    );
    await r33Ask('星期三时，橙组学员可以使用烘箱吗？', 'brief', 'R3-5 收尾：问星期三橙组');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾星期三', ['星期三时，栖湖工坊允许橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('星期四'), 'R3-5 收尾：问星期三误答星期四');
    await r33Ask('无预约时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 收尾：问无预约');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾无预约', ['无预约时，栖湖工坊不允许橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('有预约时'), 'R3-5 收尾：问无预约误答有预约');
    await r33Ask('没有预约时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 收尾：改问没有预约');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾没有预约', ['无预约时，栖湖工坊不允许橙组学员使用烘箱']);
    const r35wCondSaved = await r35cSaveLocalNote('R3-5 收尾无预约保存');
    assert(
      r35wCondSaved.entry.text.includes('无预约时，栖湖工坊不允许') &&
        r35wCondSaved.entry.sourceRefs[0].anchor.quote.includes('无预约时，栖湖工坊不允许') &&
        r35wTurn.sources.every(s => r35wCondSaved.entry.text.includes(s.quote)),
      'R3-5 收尾：无预约保存写错条件',
    );

    // 3) 主句与附注
    const r35wAnnPath = r35FixWriteDoc('复检附注新甲', ['锦溪中心青桥批次已通过复检，记录不含其他批次。']);
    const r35wMainPath = r35FixWriteDoc('复检主句新乙', ['锦溪中心青桥批次已通过复检。']);
    const r35wBorrowAnnPath = r35FixWriteDoc('画架附注新甲', ['允许借用画架，无需另行登记。']);
    const r35wBorrowPlainPath = r35FixWriteDoc('画架主句新乙', ['允许借用画架。']);
    const r35wNbAnn = `R3-5 收尾附注 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbAnn);
    await importViaUi(r35wAnnPath, '复检附注新甲');
    await importViaUi(r35wMainPath, '复检主句新乙');
    await importViaUi(r35wBorrowAnnPath, '画架附注新甲');
    await importViaUi(r35wBorrowPlainPath, '画架主句新乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['复检附注新甲', '复检主句新乙', '画架附注新甲', '画架主句新乙'],
      'R3-5 收尾：附注四份勾选',
    );
    await r33Ask('锦溪中心青桥批次通过复检了吗？', 'brief', 'R3-5 收尾：问附注复检');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾附注复检', ['锦溪中心青桥批次已通过复检']);
    const r35wAnnSaved = await r35cSaveLocalNote('R3-5 收尾附注保存');
    assert(
      r35wAnnSaved.entry.text.includes('已通过复检') &&
        !r35wAnnSaved.entry.text.includes('已撤回') &&
        !r35wAnnSaved.entry.text.includes('待核'),
      'R3-5 收尾：附注否定被误判为冲突/撤回',
    );
    await clickTab('问答');
    await r33Ask('允许借用画架吗？', 'brief', 'R3-5 收尾：问画架附注');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾画架附注', ['允许借用画架']);
    assert(!r35wTurn.summaryText.includes('已撤回'), 'R3-5 收尾：无需另行登记被误判撤回');

    // 4) 直接给出的量值不强制公式；同对象同时间异值冲突
    const r35wSignupPath = r35FixWriteDoc('报名新记录', ['雪松社这次活动的报名人数为 18 人。']);
    const r35wPricePath = r35FixWriteDoc('定价新记录', ['本次活动每份纪念品定价为 168 元。']);
    const r35wRatePath = r35FixWriteDoc('满意度新记录', ['本次活动现场满意度为 92%。']);
    const r35wNbDirect = `R3-5 收尾直引 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbDirect);
    await importViaUi(r35wSignupPath, '报名新记录');
    await importViaUi(r35wPricePath, '定价新记录');
    await importViaUi(r35wRatePath, '满意度新记录');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['报名新记录', '定价新记录', '满意度新记录'],
      'R3-5 收尾：直引三份勾选',
    );
    await r33Ask('雪松社这次活动的报名人数是多少？', 'brief', 'R3-5 收尾：问直接报名人数');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾直接报名人数', ['18 人']);
    const r35wDirectSaved = await r35cSaveAllThree('R3-5 收尾直接量值');
    for (const [label, text] of [
      ['笔记', r35wDirectSaved.noteEntry.text],
      ['摘录', r35wDirectSaved.excerpt.text],
      ['闪卡背面', r35wDirectSaved.card.back],
    ]) {
      assert(
        text.includes('不一定直接回答问题') && text.includes('18 人') && !text.includes('已撤回') && !text.includes('缺口'),
        `R3-5 收尾：直接量值保存${label}被误撤回（${text}）`,
      );
    }
    await clickTab('问答');
    await r33Ask('本次活动每份纪念品定价多少元？', 'brief', 'R3-5 收尾：问直接 168 元');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾直接 168 元', ['168 元']);
    await r33Ask('本次活动现场满意度是多少？', 'brief', 'R3-5 收尾：问直接 92%');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 收尾直接 92%', ['92%']);

    const r35wSignupBPath = r35FixWriteDoc('报名新乙', ['雪松社这次活动的报名人数为 36 人。']);
    const r35wBooksAPath = r35FixWriteDoc('图书新甲', ['同一批图书采购 168 本。']);
    const r35wBooksBPath = r35FixWriteDoc('图书新乙', ['同一批图书采购 217 本。']);
    const r35wNbValueConflict = `R3-5 收尾异值 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbValueConflict);
    await importViaUi(r35wSignupPath, '报名新记录');
    await importViaUi(r35wSignupBPath, '报名新乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['报名新记录', '报名新乙'], 'R3-5 收尾：报名异值两份勾选');
    await r33Ask('雪松社这次活动的报名人数是多少？', 'brief', 'R3-5 收尾：问报名异值冲突');
    r35wTurn = await r35FixReadLastTurn();
    assert(
      !r35wTurn.verification && r35wTurn.sources.length >= 2,
      `R3-5 收尾：报名 18/36 未按出处保留各自原句（${JSON.stringify(r35wTurn)}）`,
    );
    const r35wValueSources = r35wTurn.sources;
    assert(
      r35wValueSources.some((source) => source.quote.includes('18 人')) &&
        r35wValueSources.some((source) => source.quote.includes('36 人')),
      `R3-5 收尾：报名冲突缺少 18/36 双方原句（${JSON.stringify(r35wValueSources)}）`,
    );
    const r35wValueSaved = await r35cSaveAllThree('R3-5 收尾报名异值');
    for (const [label, text] of [
      ['笔记', r35wValueSaved.noteEntry.text],
      ['摘录', r35wValueSaved.excerpt.text],
      ['闪卡背面', r35wValueSaved.card.back],
    ]) {
      assert(
        (text.includes('不一定直接回答问题') || text.includes('资料里最相关的原句')) &&
          text.includes('18 人') &&
          text.includes('36 人') &&
          !text.includes('已核验'),
        `R3-5 收尾：报名异值保存${label}未保留冲突双方（${text}）`,
      );
    }
    await r33ToggleDoc('报名新乙', 'R3-5 收尾：取消报名新乙');
    await importViaUi(r35wBooksAPath, '图书新甲');
    await importViaUi(r35wBooksBPath, '图书新乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['报名新记录', '图书新甲', '图书新乙'], 'R3-5 收尾：图书异值勾选');
    await r33Ask('同一批图书采购了多少本？', 'brief', 'R3-5 收尾：问图书异值冲突');
    r35wTurn = await r35FixReadLastTurn();
    const r35wBookSources = r35wTurn.sources;
    assert(
      !r35wTurn.verification && r35wTurn.sources.length >= 2 &&
        r35wBookSources.some((source) => source.quote.includes('168 本')) &&
        r35wBookSources.some((source) => source.quote.includes('217 本')),
      `R3-5 收尾：图书 168/217 本未按出处保留各自原句（${JSON.stringify({ turn: r35wTurn, sources: r35wBookSources })}）`,
    );

    // 5) 冲突保存与导出保留；摘录/闪卡逐出处回看双方原句；刷新、切本、真实下载核对正文与背面
    const r35wCaPath = r35FixWriteDoc('新仓单甲', ['青岚仓库这批样品已通过验收。']);
    const r35wCbPath = r35FixWriteDoc('新仓单乙', ['青岚仓库这批样品未通过验收。']);
    const r35wConflictQuestion = '青岚仓库这批样品通过验收了吗？';
    const r35wNbConflict = `R3-5 收尾新冲突 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbConflict);
    await importViaUi(r35wCaPath, '新仓单甲');
    await importViaUi(r35wCbPath, '新仓单乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['新仓单甲', '新仓单乙'], 'R3-5 收尾：新仓单两份勾选');
    await r33Ask(r35wConflictQuestion, 'brief', 'R3-5 收尾：新仓单冲突');
    r35wTurn = await r35FixReadLastTurn();
    assert(
      !r35wTurn.verification && r35wTurn.sources.length >= 2,
      `R3-5 收尾：新仓单未按出处保留各自原句（${JSON.stringify(r35wTurn)}）`,
    );
    const r35wConflictSaved = await r35cSaveAllThree('R3-5 收尾新仓单');
    const r35wAssertNewConflict = (text, label, unique = true) => {
      assert(
        (text.includes('不一定直接回答问题') || text.includes('资料里最相关的原句')) &&
          text.includes('青岚仓库这批样品已通过验收') &&
          text.includes('青岚仓库这批样品未通过验收') &&
          text.includes('新仓单甲') &&
          text.includes('新仓单乙') &&
          text.includes('v1') &&
          text.includes('第 1 段') &&
          text.includes('不一定直接回答问题') &&
          !text.includes('已核验'),
        `${label}：冲突保存/导出未保留待核、双方原句、版本与缺口（${text}）`,
      );
      if (unique) {
        assert(
          (text.match(/青岚仓库这批样品已通过验收/g) || []).length === 1 &&
            (text.match(/青岚仓库这批样品未通过验收/g) || []).length === 1,
          `${label}：冲突双方原句重复或缺失（${text}）`,
        );
      }
    };
    r35wAssertNewConflict(r35wConflictSaved.noteEntry.text, '新仓单笔记');
    r35wAssertNewConflict(r35wConflictSaved.excerpt.text, '新仓单摘录');
    r35wAssertNewConflict(r35wConflictSaved.card.back, '新仓单闪卡背面');
    assert(
      r35wConflictSaved.noteEntry.sourceRefs.length >= 2 &&
        r35wConflictSaved.excerpt.sourceRefs?.length >= 2 &&
        r35wConflictSaved.card.evidence?.length >= 2,
      'R3-5 收尾：新仓单三种保存未保留双来源',
    );
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 收尾：刷新后恢复新冲突本',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r35wNbConflict)} && Boolean(document.querySelector('.qa-textarea'));
        })()`),
      25000,
      100,
    );
    const r35wExcerptHit0 = await r35wClickExcerptSource('青岚仓库', 0, 'R3-5 收尾刷新后摘录');
    const r35wExcerptHit1 = await r35wClickExcerptSource('青岚仓库', 1, 'R3-5 收尾刷新后摘录');
    assert(
      [r35wExcerptHit0, r35wExcerptHit1].some(
        (item) => item.title.includes('新仓单甲') && item.hit.includes('已通过验收'),
      ) &&
        [r35wExcerptHit0, r35wExcerptHit1].some(
          (item) => item.title.includes('新仓单乙') && item.hit.includes('未通过验收'),
        ),
      `R3-5 收尾：摘录只能回看单方或未定位原句（${JSON.stringify({ r35wExcerptHit0, r35wExcerptHit1 })}）`,
    );
    const r35wCardHit0 = await r35wClickCardEvidence(0, 'R3-5 收尾刷新后闪卡');
    const r35wCardHit1 = await r35wClickCardEvidence(1, 'R3-5 收尾刷新后闪卡');
    assert(
      [r35wCardHit0, r35wCardHit1].some(
        (item) => item.title.includes('新仓单甲') && item.hit.includes('已通过验收'),
      ) &&
        [r35wCardHit0, r35wCardHit1].some(
          (item) => item.title.includes('新仓单乙') && item.hit.includes('未通过验收'),
        ),
      `R3-5 收尾：闪卡只能回看单方或未定位原句（${JSON.stringify({ r35wCardHit0, r35wCardHit1 })}）`,
    );

    await clickTab('笔记');
    r35cClearDownloads();
    await evaluate("document.querySelector('[data-note-menu]').click()");
    await waitFor('笔记菜单打开',async()=>await evaluate("!!document.querySelector('.notes-tools .menu')"));
    const r35wMdClicked = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.notes-tools button')).find(
        (el) => (el.textContent || '').trim() === '导出 Markdown',
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r35wMdClicked, 'R3-5 收尾：未找到导出 Markdown 按钮');
    const r35wMd = await r35cWaitDownload('.md', 'R3-5 收尾：真实下载 Markdown');
    r35wAssertNewConflict(r35wMd, 'R3-5 收尾 Markdown 正文', false);
    await r35wOpenCardBack('R3-5 收尾下载闪卡');
    r35cClearDownloads();
    const r35wCsvClicked = await evaluate(`(() => {
      const btn = document.querySelector('[data-cards-export]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r35wCsvClicked, 'R3-5 收尾：未找到导出 CSV 按钮');
    const r35wCsv = await r35cWaitDownload('.csv', 'R3-5 收尾：真实下载闪卡 CSV');
    const r35wCsvRows = parseCardsCsv(r35wCsv);
    const r35wCsvCard = r35wCsvRows.find(
      (card) => card.back.includes('青岚仓库这批样品已通过验收') || card.back.includes('青岚仓库这批样品未通过验收'),
    );
    assert(r35wCsvCard, `R3-5 收尾：CSV 背面缺少新仓单冲突内容（${JSON.stringify(r35wCsvRows.map((card) => card.back))}）`);
    r35wAssertNewConflict(r35wCsvCard.back, 'R3-5 收尾 CSV 闪卡背面', false);

    // 同段两句分别从摘录、闪卡回看各自原句
    const r35wSamePath = r35FixWriteDoc('新同段仓单', [
      '青岚仓库这批样品已通过验收。青岚仓库这批样品未通过验收。',
    ]);
    const r35wNbSame = `R3-5 收尾同段 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35wNbSame);
    await importViaUi(r35wSamePath, '新同段仓单');
    await clickTab('问答');
    await r35wWaitDocsChecked(['新同段仓单'], 'R3-5 收尾：新同段勾选');
    await r33Ask(r35wConflictQuestion, 'brief', 'R3-5 收尾：新同段冲突');
    r35wTurn = await r35FixReadLastTurn();
    assert(
      !r35wTurn.verification && r35wTurn.sources.length >= 2,
      `R3-5 收尾：新同段未按出处保留各自原句（${JSON.stringify(r35wTurn)}）`,
    );
    await r35cSaveAllThree('R3-5 收尾新同段');
    const r35wSameEx0 = await r35wClickExcerptSource('青岚仓库', 0, 'R3-5 收尾同段摘录');
    const r35wSameEx1 = await r35wClickExcerptSource('青岚仓库', 1, 'R3-5 收尾同段摘录');
    assert(
      r35wSameEx0.hit !== r35wSameEx1.hit &&
        [r35wSameEx0, r35wSameEx1].some((item) => item.hit.includes('已通过验收')) &&
        [r35wSameEx0, r35wSameEx1].some((item) => item.hit.includes('未通过验收')),
      `R3-5 收尾：同段摘录双方未分别定位到各自原句（${JSON.stringify({ r35wSameEx0, r35wSameEx1 })}）`,
    );
    const r35wSameCard0 = await r35wClickCardEvidence(0, 'R3-5 收尾同段闪卡');
    const r35wSameCard1 = await r35wClickCardEvidence(1, 'R3-5 收尾同段闪卡');
    assert(
      r35wSameCard0.hit !== r35wSameCard1.hit &&
        [r35wSameCard0, r35wSameCard1].some((item) => item.hit.includes('已通过验收')) &&
        [r35wSameCard0, r35wSameCard1].some((item) => item.hit.includes('未通过验收')),
      `R3-5 收尾：同段闪卡双方未分别定位到各自原句（${JSON.stringify({ r35wSameCard0, r35wSameCard1 })}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35FixChatBefore,
      `R3-5 收尾：本地复测不应发出生成请求（前 ${r35FixChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 不同条件、数值与同段原句可分开回读。本地没有逐句拒答或核验',
    );

    // R3-5 条件复修：引语前缀/同段逐句条件/雨量强度/主句附注，独立临时本真实重问、刷新、切本与保存导出
    const r35fReloadNotebook = async (name, label) => {
      await send('Page.reload', { ignoreCache: true });
      let lastState = null;
      try {
        await waitFor(
          label,
          async () => {
            lastState = await evaluate(`(() => ({
              name: (document.querySelector('.nb-current-name')?.textContent ?? '').trim(),
              qa: Boolean(document.querySelector('.qa-textarea')),
              ready: Boolean(document.querySelector('.left-nb-bar')),
            }))()`);
            return Boolean(lastState && lastState.name === name);
          },
          25000,
          100,
        );
      } catch (err) {
        throw new Error(`${label}：刷新后状态 ${JSON.stringify(lastState)}（${err?.message || err}）`);
      }
      if (!(await evaluate(`Boolean(document.querySelector('.qa-textarea'))`))) {
        await clickTab('问答');
      }
      await waitFor(
        `${label}：问答区就绪`,
        async () => await evaluate(`Boolean(document.querySelector('.qa-textarea'))`),
        8000,
        60,
      );
    };
    const r35fAssertBothQuotes = (turn, label, quotes) => {
      assertLocalQuotes(turn, label);
      const sources = turn.sources;
      for (const quote of quotes) {
        assert(
          sources.some((source) => source.quote.includes(quote)),
          `${label}：冲突双方缺原句“${quote}”（${JSON.stringify(sources)}）`,
        );
      }
    };
    const r35fAssertBothSaved = (text, label, quotes) => {
      assert(
        (text.includes('不一定直接回答问题') || text.includes('资料里最相关的原句')) &&
          text.includes('v1') &&
          text.includes('第 1 段') &&
          text.includes('不一定直接回答问题') &&
          !text.includes('已核验'),
        `${label}：冲突保存/导出未保留待核、版本、段位与缺口（${text}）`,
      );
      for (const quote of quotes) {
        assert(text.includes(quote), `${label}：缺少冲突原句“${quote}”`);
        assert(
          text.split(quote).length - 1 === 1,
          `${label}：冲突原句“${quote}”重复或缺失（${text}）`,
        );
      }
    };
    const r35fClickNoteSource = async (matchText, sourceIndex, label) => {
      await clickTab('笔记');
      const clicked = await evaluate(`(() => {
        const entry = Array.from(document.querySelectorAll('.note-entry')).find((el) =>
          (el.textContent || '').includes(${JSON.stringify(matchText)}),
        );
        const links = Array.from(entry?.querySelectorAll('.note-source-link') ?? []);
        const link = links[${sourceIndex}];
        if (!link) return false;
        link.click();
        return true;
      })()`);
      assert(clicked, `${label}：笔记第 ${sourceIndex + 1} 条出处不可点击`);
      await waitFor(
        `${label}：笔记第 ${sourceIndex + 1} 条出处打开原文`,
        async () =>
          await evaluate(`Boolean(document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit'))`),
        10000,
        60,
      );
      const info = await evaluate(`(() => ({
        title: (document.querySelector('.reader-title')?.textContent || '').trim(),
        hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
      }))()`);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `${label}：笔记第 ${sourceIndex + 1} 条出处返回`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
      return info;
    };
    const r35fDownloadMd = async (label) => {
      await clickTab('笔记');
      r35cClearDownloads();
      await evaluate("document.querySelector('[data-note-menu]').click()");
      await waitFor('笔记菜单打开',async()=>await evaluate("!!document.querySelector('.notes-tools .menu')"));
      const clicked = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.notes-tools button')).find(
          (el) => (el.textContent || '').trim() === '导出 Markdown',
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `${label}：未找到导出 Markdown 按钮`);
      return await r35cWaitDownload('.md', `${label}：真实下载 Markdown`);
    };
    const r35fDownloadCsvBack = async (label, matchQuote) => {
      await r35wOpenCardBack(label);
      r35cClearDownloads();
      const clicked = await evaluate(`(() => {
        const btn = document.querySelector('[data-cards-export]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `${label}：未找到导出 CSV 按钮`);
      const csv = await r35cWaitDownload('.csv', `${label}：真实下载闪卡 CSV`);
      const rows = parseCardsCsv(csv);
      const card = rows.find((row) => row.back.includes(matchQuote));
      assert(card, `${label}：CSV 背面缺少目标冲突卡（${JSON.stringify(rows.map((row) => row.back))}）`);
      return card.back;
    };

    // 1) 某册记载后的净装量：双序冲突、保存/刷新/切本、双来源回跳与 Markdown/CSV 正文背面
    const r35fCupAPath = r35FixWriteDoc('复修南池甲', ['南池校验册记载，东侧量杯在本轮检测中的净装量为 328 毫升。']);
    const r35fCupBPath = r35FixWriteDoc('复修南池乙', ['南池校验册记载，东侧量杯在本轮检测中的净装量为 516 毫升。']);
    const r35fCupQ = '东侧量杯在本轮检测中的净装量是多少毫升？';
    const r35fCupQuotes = ['328 毫升', '516 毫升'];
    const r35fNbCup = `R3-5 复修杯量 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbCup);
    await importViaUi(r35fCupAPath, '复修南池甲');
    await importViaUi(r35fCupBPath, '复修南池乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修南池甲', '复修南池乙'], 'R3-5 复修：杯量双份勾选');
    await r33Ask(r35fCupQ, 'brief', 'R3-5 复修：杯量问净装量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修杯量', r35fCupQuotes);
    const r35fCupSaved = await r35cSaveAllThree('R3-5 复修杯量');
    for (const [label, text] of [
      ['笔记', r35fCupSaved.noteEntry.text],
      ['摘录', r35fCupSaved.excerpt.text],
      ['闪卡背面', r35fCupSaved.card.back],
    ]) {
      r35fAssertBothSaved(text, `R3-5 复修杯量${label}`, r35fCupQuotes);
    }
    assert(
      r35fCupSaved.noteEntry.sourceRefs.length >= 2 &&
        r35fCupSaved.excerpt.sourceRefs?.length >= 2 &&
        r35fCupSaved.card.evidence?.length >= 2,
      'R3-5 复修：杯量冲突三种保存未保留双来源',
    );
    await r35fReloadNotebook(r35fNbCup, 'R3-5 复修：刷新杯量本');
    const r35fCupWsReload = await r35cReadWs();
    assert(
      r35fCupWsReload.qaTurns.some(
        (turn) =>
          turn.question === r35fCupQ &&
          !turn.verification && turn.localAnswer?.lines.length >= 2 &&
          turn.localAnswer?.note.includes('不一定直接回答问题'),
      ) &&
        r35cGeneratedEntries(r35fCupWsReload).some(
          (entry) => entry.text.includes('328 毫升') && entry.text.includes('516 毫升') && entry.text.includes('不一定直接回答问题'),
        ) &&
        r35fCupWsReload.excerpts.some(
          (excerpt) => excerpt.text.includes('328 毫升') && excerpt.text.includes('516 毫升'),
        ) &&
        r35fCupWsReload.cards.some(
          (card) => card.back.includes('328 毫升') && card.back.includes('516 毫升'),
        ),
      'R3-5 复修：刷新后杯量冲突核验或保存内容丢失',
    );
    const r35fCupNoteHits = [
      await r35fClickNoteSource('328 毫升', 0, 'R3-5 复修刷新后杯量笔记'),
      await r35fClickNoteSource('328 毫升', 1, 'R3-5 复修刷新后杯量笔记'),
    ];
    assert(
      r35fCupNoteHits.some((item) => item.title.includes('复修南池甲') && item.hit.includes('328 毫升')) &&
        r35fCupNoteHits.some((item) => item.title.includes('复修南池乙') && item.hit.includes('516 毫升')),
      `R3-5 复修：杯量笔记未分别回读双方原句（${JSON.stringify(r35fCupNoteHits)}）`,
    );
    const r35fCupExHits = [
      await r35wClickExcerptSource('328 毫升', 0, 'R3-5 复修刷新后杯量摘录'),
      await r35wClickExcerptSource('328 毫升', 1, 'R3-5 复修刷新后杯量摘录'),
    ];
    assert(
      r35fCupExHits.some((item) => item.title.includes('复修南池甲') && item.hit.includes('328 毫升')) &&
        r35fCupExHits.some((item) => item.title.includes('复修南池乙') && item.hit.includes('516 毫升')),
      `R3-5 复修：杯量摘录未分别回读双方原句（${JSON.stringify(r35fCupExHits)}）`,
    );
    const r35fCupCardHits = [
      await r35wClickCardEvidence(0, 'R3-5 复修刷新后杯量闪卡'),
      await r35wClickCardEvidence(1, 'R3-5 复修刷新后杯量闪卡'),
    ];
    assert(
      r35fCupCardHits.some((item) => item.title.includes('复修南池甲') && item.hit.includes('328 毫升')) &&
        r35fCupCardHits.some((item) => item.title.includes('复修南池乙') && item.hit.includes('516 毫升')),
      `R3-5 复修：杯量闪卡未分别回读双方原句（${JSON.stringify(r35fCupCardHits)}）`,
    );
    const r35fCupMd = await r35fDownloadMd('R3-5 复修杯量');
    r35fAssertBothSaved(r35fCupMd, 'R3-5 复修杯量 Markdown 正文', r35fCupQuotes);
    const r35fCupCsvBack = await r35fDownloadCsvBack('R3-5 复修杯量 CSV', '328 毫升');
    r35fAssertBothSaved(r35fCupCsvBack, 'R3-5 复修杯量 CSV 背面', r35fCupQuotes);
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35fNbCup);
    await clickTab('问答');
    await r33Ask(r35fCupQ, 'brief', 'R3-5 复修：切本后重问杯量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修切本重问杯量', r35fCupQuotes);
    const r35fCupWsAfterSwitch = await r35cReadWs();
    assert(
      r35fCupWsAfterSwitch.qaTurns.filter(
        (turn) => turn.question === r35fCupQ && !turn.verification && turn.localAnswer?.lines.length >= 2,
      ).length >= 2,
      'R3-5 复修：切本重问后杯量冲突核验未保留',
    );

    const r35fNbCupBA = `R3-5 复修杯量乙甲 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbCupBA);
    await importViaUi(r35fCupBPath, '复修南池乙');
    await importViaUi(r35fCupAPath, '复修南池甲');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修南池甲', '复修南池乙'], 'R3-5 复修：乙甲杯量勾选');
    await r33Ask(r35fCupQ, 'brief', 'R3-5 复修：乙甲杯量问净装量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修乙甲杯量', r35fCupQuotes);
    const r35fCupBaNote = await r35cSaveLocalNote('R3-5 复修乙甲杯量');
    r35fAssertBothSaved(r35fCupBaNote.entry.text, 'R3-5 复修乙甲杯量笔记', r35fCupQuotes);
    await r35fReloadNotebook(r35fNbCupBA, 'R3-5 复修：刷新乙甲杯量本');
    const r35fCupBaWs = await r35cReadWs();
    assert(
      r35fCupBaWs.qaTurns.some(
        (turn) =>
          turn.question === r35fCupQ &&
          !turn.verification && turn.localAnswer?.lines.length >= 2 &&
          turn.localAnswer?.note.includes('不一定直接回答问题'),
      ),
      'R3-5 复修：乙甲顺序刷新后杯量冲突核验丢失',
    );

    // 月报记载 21/37 人双序冲突
    const r35fMonthAPath = r35FixWriteDoc('复修月报甲', ['月报记载，银杏社本月的借阅人数为 21 人。']);
    const r35fMonthBPath = r35FixWriteDoc('复修月报乙', ['月报记载，银杏社本月的借阅人数为 37 人。']);
    const r35fMonthQ = '银杏社本月的借阅人数是多少人？';
    const r35fMonthQuotes = ['21 人', '37 人'];
    const r35fNbMonth = `R3-5 复修月报 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbMonth);
    await importViaUi(r35fMonthAPath, '复修月报甲');
    await importViaUi(r35fMonthBPath, '复修月报乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修月报甲', '复修月报乙'], 'R3-5 复修：月报双份勾选');
    await r33Ask(r35fMonthQ, 'brief', 'R3-5 复修：月报问借阅人数');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修月报', r35fMonthQuotes);
    const r35fMonthSaved = await r35cSaveAllThree('R3-5 复修月报');
    for (const [label, text] of [
      ['笔记', r35fMonthSaved.noteEntry.text],
      ['摘录', r35fMonthSaved.excerpt.text],
      ['闪卡背面', r35fMonthSaved.card.back],
    ]) {
      r35fAssertBothSaved(text, `R3-5 复修月报${label}`, r35fMonthQuotes);
    }
    await r35fReloadNotebook(r35fNbMonth, 'R3-5 复修：刷新月报本');
    await switchToNotebook(r35fNbCup);
    await switchToNotebook(r35fNbMonth);
    const r35fMonthWs = await r35cReadWs();
    assert(
      r35fMonthWs.qaTurns.some(
        (turn) => turn.question === r35fMonthQ && !turn.verification && turn.localAnswer?.lines.length >= 2,
      ) &&
        r35cGeneratedEntries(r35fMonthWs).some(
          (entry) => entry.text.includes('21 人') && entry.text.includes('37 人') && entry.text.includes('不一定直接回答问题'),
        ),
      'R3-5 复修：月报冲突刷新切本后丢失',
    );

    // 2) 石泉馆星期日与绿组主句：带附注仍冲突，双来源回跳与下载正文/背面
    const r35fSqAPath = r35FixWriteDoc('复修石泉甲', ['石泉馆星期日允许绿组访客借用画架。']);
    const r35fSqBPath = r35FixWriteDoc('复修石泉乙', ['石泉馆星期日不允许绿组访客借用画架，其他访客可以登记。']);
    const r35fSqQ = '绿组访客星期日可以借用画架吗？';
    const r35fSqQuotes = ['石泉馆星期日允许绿组访客借用画架。', '石泉馆星期日不允许绿组访客借用画架，其他访客可以登记。'];
    const r35fNbStone = `R3-5 复修石泉 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbStone);
    await importViaUi(r35fSqAPath, '复修石泉甲');
    await importViaUi(r35fSqBPath, '复修石泉乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修石泉甲', '复修石泉乙'], 'R3-5 复修：石泉双份勾选');
    await r33Ask(r35fSqQ, 'brief', 'R3-5 复修：石泉问绿组星期日');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修石泉', r35fSqQuotes);
    const r35fSqSaved = await r35cSaveAllThree('R3-5 复修石泉');
    for (const [label, text] of [
      ['笔记', r35fSqSaved.noteEntry.text],
      ['摘录', r35fSqSaved.excerpt.text],
      ['闪卡背面', r35fSqSaved.card.back],
    ]) {
      r35fAssertBothSaved(text, `R3-5 复修石泉${label}`, r35fSqQuotes);
    }
    await r35fReloadNotebook(r35fNbStone, 'R3-5 复修：刷新石泉本');
    const r35fSqNoteHits = [
      await r35fClickNoteSource('石泉馆星期日', 0, 'R3-5 复修石泉笔记'),
      await r35fClickNoteSource('石泉馆星期日', 1, 'R3-5 复修石泉笔记'),
    ];
    assert(
      r35fSqNoteHits.some((item) => item.title.includes('复修石泉甲') && item.hit.includes('石泉馆星期日允许')) &&
        r35fSqNoteHits.some((item) => item.title.includes('复修石泉乙') && item.hit.includes('不允许绿组访客借用画架')),
      `R3-5 复修：石泉笔记未分别回读双方（${JSON.stringify(r35fSqNoteHits)}）`,
    );
    const r35fSqExHits = [
      await r35wClickExcerptSource('石泉馆星期日', 0, 'R3-5 复修石泉摘录'),
      await r35wClickExcerptSource('石泉馆星期日', 1, 'R3-5 复修石泉摘录'),
    ];
    assert(
      r35fSqExHits.some((item) => item.title.includes('复修石泉甲') && item.hit.includes('石泉馆星期日允许')) &&
        r35fSqExHits.some((item) => item.title.includes('复修石泉乙') && item.hit.includes('不允许绿组访客借用画架')),
      `R3-5 复修：石泉摘录未分别回读双方（${JSON.stringify(r35fSqExHits)}）`,
    );
    const r35fSqCardHits = [
      await r35wClickCardEvidence(0, 'R3-5 复修石泉闪卡'),
      await r35wClickCardEvidence(1, 'R3-5 复修石泉闪卡'),
    ];
    assert(
      r35fSqCardHits.some((item) => item.title.includes('复修石泉甲') && item.hit.includes('石泉馆星期日允许')) &&
        r35fSqCardHits.some((item) => item.title.includes('复修石泉乙') && item.hit.includes('不允许绿组访客借用画架')),
      `R3-5 复修：石泉闪卡未分别回读双方（${JSON.stringify(r35fSqCardHits)}）`,
    );
    const r35fSqMd = await r35fDownloadMd('R3-5 复修石泉');
    r35fAssertBothSaved(r35fSqMd, 'R3-5 复修石泉 Markdown 正文', r35fSqQuotes);
    const r35fSqCsvBack = await r35fDownloadCsvBack('R3-5 复修石泉 CSV', '石泉馆星期日允许');
    r35fAssertBothSaved(r35fSqCsvBack, 'R3-5 复修石泉 CSV 背面', r35fSqQuotes);
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35fNbStone);
    await clickTab('问答');
    await r33Ask(r35fSqQ, 'brief', 'R3-5 复修：切本后重问石泉');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 复修切本重问石泉', r35fSqQuotes);
    const r35fSqWs = await r35cReadWs();
    assert(
      r35fSqWs.qaTurns.filter(
        (turn) => turn.question === r35fSqQ && !turn.verification && turn.localAnswer?.lines.length >= 2,
      ).length >= 2,
      'R3-5 复修：石泉切本重问后冲突核验未保留',
    );

    // 3) 同一命中段内逐句按条件选句（晴雨/星期/预约）与小雨/大雨区分
    const r35fParaPath = r35FixWriteDoc('复修同段条件', [
      '晴天时，栖湖工坊允许橙组学员使用烘箱。雨天时，栖湖工坊不允许橙组学员使用烘箱。星期三时，栖湖工坊允许橙组学员使用烘箱。星期四时，栖湖工坊不允许橙组学员使用烘箱。有预约时，栖湖工坊允许橙组学员使用烘箱。无预约时，栖湖工坊不允许橙组学员使用烘箱。',
    ]);
    const r35fNbPara = `R3-5 复修同段 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbPara);
    await importViaUi(r35fParaPath, '复修同段条件');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修同段条件'], 'R3-5 复修：同段条件勾选');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 复修：同段问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修同段问雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('晴天时'), 'R3-5 复修：同段问雨天误取晴天句');
    const r35fParaSaved = await r35cSaveLocalNote('R3-5 复修同段雨天');
    assert(
      r35fParaSaved.entry.text.includes('雨天时，栖湖工坊不允许橙组学员使用烘箱') &&
        r35fParaSaved.entry.text.includes('晴天时，栖湖工坊允许橙组学员使用烘箱'),
      'R3-5 复修：同段雨天保存写错句子',
    );
    await clickTab('问答');
    await r33Ask('如果雨天，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 复修：同段换问法问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修同段换问法', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    await r33Ask('星期四时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 复修：同段问星期四');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修同段星期四', ['星期四时，栖湖工坊不允许橙组学员使用烘箱']);
    await r33Ask('没有预约时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 复修：同段问没有预约');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修同段无预约', ['无预约时，栖湖工坊不允许橙组学员使用烘箱']);
    await r35fReloadNotebook(r35fNbPara, 'R3-5 复修：刷新同段条件本');
    await switchToNotebook(r35fNbCup);
    await switchToNotebook(r35fNbPara);
    await clickTab('问答');
    await r33Ask(r35wRainQuestion, 'brief', 'R3-5 复修：切本后重问同段雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修切本重问同段雨天', ['雨天时，栖湖工坊不允许橙组学员使用烘箱']);
    const r35fParaWs = await r35cReadWs();
    assert(
      r35fParaWs.qaTurns.some(
        (turn) =>
          turn.question === r35wRainQuestion &&
          !turn.verification && turn.hits.length > 0 &&
          turn.localAnswer?.lines[0]?.text?.includes('雨天时'),
      ) &&
        r35cGeneratedEntries(r35fParaWs).some(
          (entry) =>
            entry.text.includes('雨天时，栖湖工坊不允许') &&
            entry.text.includes('晴天时，栖湖工坊允许'),
        ),
      'R3-5 复修：同段雨天刷新切本后核验或保存内容丢失',
    );

    const r35fLightPath = r35FixWriteDoc('复修暮谷小雨', ['小雨时，暮谷馆允许游客参观庭院。']);
    const r35fHeavyPath = r35FixWriteDoc('复修暮谷大雨', ['大雨时，暮谷馆不允许游客参观庭院。']);
    const r35fHeavyQ = '大雨时，暮谷馆允许游客参观庭院吗？';
    const r35fLightQ = '小雨时，暮谷馆允许游客参观庭院吗？';
    const r35fNbRain = `R3-5 复修雨量 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35fNbRain);
    await importViaUi(r35fLightPath, '复修暮谷小雨');
    await importViaUi(r35fHeavyPath, '复修暮谷大雨');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修暮谷小雨', '复修暮谷大雨'], 'R3-5 复修：雨量双份勾选');
    await r33Ask(r35fHeavyQ, 'brief', 'R3-5 复修：雨量双选问大雨');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修双选问大雨', ['大雨时，暮谷馆不允许游客参观庭院']);
    assert(!r35wTurn.summaryText.includes('小雨时'), 'R3-5 复修：问大雨套用了小雨句');
    await r33ToggleDoc('复修暮谷大雨', 'R3-5 复修：只留小雨');
    await r33Ask(r35fHeavyQ, 'brief', 'R3-5 复修：只选小雨问大雨');
    r35wTurn = await r35FixReadLastTurn();
    r35wAssertRelatedTurn(r35wTurn, 'R3-5 复修只选小雨问大雨', '大雨');
    const r35fHeavyGapSaved = await r35cSaveLocalNote('R3-5 复修缺大雨');
    assert(
      (r35fHeavyGapSaved.entry.text.includes('不一定直接回答问题') || r35fHeavyGapSaved.entry.text.includes('资料里最相关的原句')) &&
        r35fHeavyGapSaved.entry.text.includes('小雨时，暮谷馆允许游客参观庭院') &&
        !r35fHeavyGapSaved.entry.text.includes('【已核验】'),
      'R3-5 复修：缺大雨条件保存未写缺口或混入小雨句',
    );
    await clickTab('问答');
    await r33ToggleDoc('复修暮谷大雨', 'R3-5 复修：恢复大雨');
    await r33ToggleDoc('复修暮谷小雨', 'R3-5 复修：只留大雨');
    await r33Ask(r35fLightQ, 'brief', 'R3-5 复修：只选大雨问小雨');
    r35wTurn = await r35FixReadLastTurn();
    r35wAssertRelatedTurn(r35wTurn, 'R3-5 复修只选大雨问小雨', '小雨');
    await r33ToggleDoc('复修暮谷小雨', 'R3-5 复修：恢复雨量双选');
    await r33Ask(r35fLightQ, 'brief', 'R3-5 复修：双选问小雨');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修双选问小雨', ['小雨时，暮谷馆允许游客参观庭院']);
    assert(!r35wTurn.summaryText.includes('大雨时'), 'R3-5 复修：问小雨套用了大雨句');
    await r35fReloadNotebook(r35fNbRain, 'R3-5 复修：刷新雨量本');
    await switchToNotebook(r35fNbCup);
    await switchToNotebook(r35fNbRain);
    await clickTab('问答');
    await r33Ask(r35fHeavyQ, 'brief', 'R3-5 复修：切本后重问大雨');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 复修切本重问大雨', ['大雨时，暮谷馆不允许游客参观庭院']);
    const r35fRainWs = await r35cReadWs();
    assert(
      r35fRainWs.qaTurns.some(
        (turn) =>
          turn.question === r35fHeavyQ &&
          !turn.verification && turn.hits.length > 0 &&
          turn.localAnswer?.lines[0]?.text?.includes('大雨时'),
      ) &&
        r35fRainWs.notes.some((note) =>
          (note.entries || []).some(
            (entry) => entry.kind === 'generated' && entry.text.includes('不一定直接回答问题') && entry.text.includes('小雨'),
          ),
        ),
      'R3-5 复修：雨量刷新切本后核验或缺口保存丢失',
    );
    assert(
      r33Mock.chatRequests.length === r35FixChatBefore,
      `R3-5 条件复修：本地复测不应发出生成请求（前 ${r35FixChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 同段引语、量值、附注与天气条件在刷新和切本后仍可按句回看',
    );

    // R3-5 证据匹配修复：注明/未知引述词数值冲突、对象动作指标缺口、句级证据引用与同名修订回读
    const r35eChatBefore = r33Mock.chatRequests.length;
    const r35eReadReader = async (label) => {
      await waitFor(
        `${label}：打开原文或旧版保留并出现句级高亮`,
        async () =>
          await evaluate(`Boolean(
            (document.querySelector('.reader-title') && document.querySelector('.reader .reader-hit')) ||
            (document.querySelector('.archive-reader') && (document.querySelector('.archive-reader-mark') || document.querySelector('.archive-reader-quote')))
          )`),
        10000,
        60,
      );
      const info = await evaluate(`(() => {
        const reader = document.querySelector('article.reader');
        const archive = document.querySelector('.archive-reader');
        if (archive) {
          const meta = (archive.querySelector('.archive-reader-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
          const match = meta.match(/v(\\d+)/);
          return {
            title: (archive.querySelector('.archive-reader-title')?.textContent ?? '').trim(),
            hit: ((archive.querySelector('.archive-reader-mark')?.textContent ?? '') || (archive.querySelector('.archive-reader-quote')?.textContent ?? '')).trim(),
            revNo: match ? match[1] : '',
            version: meta,
            archive: true,
          };
        }
        return {
          title: (document.querySelector('.reader-title')?.textContent ?? '').trim(),
          hit: Array.from(document.querySelectorAll('.reader .reader-hit')).map((el) => (el.textContent || '').trim()).join(''),
          revNo: reader?.dataset.revisionNo ?? '',
          version: (document.querySelector('.reader-version')?.textContent ?? '').trim(),
          archive: false,
        };
      })()`);
      await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
      await waitFor(
        `${label}：返回资料列表`,
        async () => await evaluate(`Boolean(document.querySelector('.doc-list'))`),
        8000,
        60,
      );
      return info;
    };
    const r35eClickHitCiteFor = async (matchText, label) => {
      const clicked = await evaluate(`(() => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const details = turn?.querySelector('[data-qa-hit-evidence]');
        if (details && !details.open) details.querySelector('summary').click();
        const item = Array.from(turn?.querySelectorAll('.hit-item') ?? []).find((el) =>
          (el.querySelector('.hit-text')?.textContent ?? '').includes(${JSON.stringify(matchText)}),
        );
        const cite = item?.querySelector('.cite');
        if (!cite) return false;
        cite.click();
        return true;
      })()`);
      assert(clicked, `${label}：未找到包含“${matchText}”的命中引用`);
      return await r35eReadReader(label);
    };
    const r35eClickViewFor = async (matchText, label) => {
      const clicked = await evaluate(`(() => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const details = turn?.querySelector('[data-qa-hit-evidence]');
        if (details && !details.open) details.querySelector('summary').click();
        const item = Array.from(turn?.querySelectorAll('.hit-item') ?? []).find((el) =>
          (el.querySelector('.hit-text')?.textContent ?? '').includes(${JSON.stringify(matchText)}),
        );
        const btn = Array.from(item?.querySelectorAll('button') ?? []).find(
          (el) => (el.textContent ?? '').trim() === '在原文中查看',
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `${label}：未找到“在原文中查看”按钮`);
      return await r35eReadReader(label);
    };
    const r35ePreviewHitCiteFor = async (matchText, label) => {
      await r13Press('Tab',{wait:100});
      const focused = await evaluate(`(async () => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const details = turn?.querySelector('[data-qa-hit-evidence]');
        if (details && !details.open) details.querySelector('summary').click();
        const item = Array.from(turn?.querySelectorAll('.hit-item') ?? []).find((el) =>
          (el.querySelector('.hit-text')?.textContent ?? '').includes(${JSON.stringify(matchText)}),
        );
        const cite = item?.querySelector('.cite');
        if (!cite) return false;
        cite.scrollIntoView({block:'center',behavior:'instant'});
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        cite.focus({preventScroll:true});
        return document.activeElement===cite && cite.matches(':focus-visible');
      })()`);
      assert(focused, `${label}：未找到可预览的命中引用`);
      let text = '';
      try {
        await waitFor(
          `${label}：引用预览出现`,
          async () => {
            text = await evaluate(
              `(document.querySelector('.cite-preview .cite-preview-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`,
            );
            return Boolean(text);
          },
          4000,
          60,
        );
      } finally {
        await evaluate(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
      }
      return text;
    };
    const r35eAssertRelatedTurn = (turn, label, token) => {
      assertLocalQuotes(turn, label);
      assert(turn.question.includes(token), label + '：问题对象或动作丢失');
      assert(!turn.note.includes('核验'), label + '：相似原句不得作确定结论');
    };

    // 1) 注明引述：328/516 双序、单选、刷新切本、双来源回跳与 Markdown/CSV 正文背面
    const r35eCupAPath = r35FixWriteDoc('证据南池注明甲', [
      '南池校验册注明，东侧量杯在本轮检测中的净装量为 328 毫升。',
    ]);
    const r35eCupBPath = r35FixWriteDoc('证据南池注明乙', [
      '南池校验册注明，东侧量杯在本轮检测中的净装量为 516 毫升。',
    ]);
    const r35eCupQ = '东侧量杯在本轮检测中的净装量是多少毫升？';
    const r35eCupQuotes = ['328 毫升', '516 毫升'];
    const r35eNbCupAB = `R3-5 证据杯量注明 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbCupAB);
    await importViaUi(r35eCupAPath, '证据南池注明甲');
    await importViaUi(r35eCupBPath, '证据南池注明乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据南池注明甲', '证据南池注明乙'], 'R3-5 证据：注明杯量双份勾选');
    await r33Ask(r35eCupQ, 'brief', 'R3-5 证据：注明甲乙问净装量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据注明甲乙杯量', r35eCupQuotes);
    await r33ToggleDoc('证据南池注明乙', 'R3-5 证据：注明杯量只留甲');
    await r33Ask(r35eCupQ, 'brief', 'R3-5 证据：注明单选甲问净装量');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据注明单选甲', ['328 毫升']);
    assert(!r35wTurn.summaryText.includes('516 毫升'), 'R3-5 证据：单选甲误取 516 毫升');
    await r33ToggleDoc('证据南池注明乙', 'R3-5 证据：注明杯量恢复双选');
    await r33Ask(r35eCupQ, 'brief', 'R3-5 证据：注明恢复双选再问');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据注明恢复双选杯量', r35eCupQuotes);
    const r35eCupSaved = await r35cSaveAllThree('R3-5 证据注明杯量');
    for (const [label, text] of [
      ['笔记', r35eCupSaved.noteEntry.text],
      ['摘录', r35eCupSaved.excerpt.text],
      ['闪卡背面', r35eCupSaved.card.back],
    ]) {
      r35fAssertBothSaved(text, `R3-5 证据注明杯量${label}`, r35eCupQuotes);
    }
    assert(
      r35eCupSaved.noteEntry.sourceRefs.length >= 2 &&
        r35eCupSaved.excerpt.sourceRefs?.length >= 2 &&
        r35eCupSaved.card.evidence?.length >= 2,
      'R3-5 证据：注明杯量冲突保存未保留双方出处',
    );
    await r35fReloadNotebook(r35eNbCupAB, 'R3-5 证据：刷新注明杯量本');
    const r35eCupWs = await r35cReadWs();
    assert(
      r35eCupWs.qaTurns.some(
        (turn) =>
          turn.question === r35eCupQ &&
          !turn.verification && turn.localAnswer?.lines.length >= 2 &&
          turn.localAnswer?.note.includes('不一定直接回答问题'),
      ) &&
        r35cGeneratedEntries(r35eCupWs).some(
          (entry) => entry.text.includes('328 毫升') && entry.text.includes('516 毫升') && entry.text.includes('不一定直接回答问题'),
        ),
      'R3-5 证据：注明杯量刷新后冲突核验或保存内容丢失',
    );
    const r35eCupNoteHits = [
      await r35fClickNoteSource('328 毫升', 0, 'R3-5 证据刷新后注明杯量笔记'),
      await r35fClickNoteSource('328 毫升', 1, 'R3-5 证据刷新后注明杯量笔记'),
    ];
    assert(
      r35eCupNoteHits.some((item) => item.title.includes('证据南池注明甲') && item.hit.includes('328 毫升')) &&
        r35eCupNoteHits.some((item) => item.title.includes('证据南池注明乙') && item.hit.includes('516 毫升')),
      `R3-5 证据：注明杯量笔记未分别回读双方原句（${JSON.stringify(r35eCupNoteHits)}）`,
    );
    const r35eCupExHits = [
      await r35wClickExcerptSource('328 毫升', 0, 'R3-5 证据刷新后注明杯量摘录'),
      await r35wClickExcerptSource('328 毫升', 1, 'R3-5 证据刷新后注明杯量摘录'),
    ];
    assert(
      r35eCupExHits.some((item) => item.title.includes('证据南池注明甲') && item.hit.includes('328 毫升')) &&
        r35eCupExHits.some((item) => item.title.includes('证据南池注明乙') && item.hit.includes('516 毫升')),
      `R3-5 证据：注明杯量摘录未分别回读双方原句（${JSON.stringify(r35eCupExHits)}）`,
    );
    const r35eCupCardHits = [
      await r35wClickCardEvidence(0, 'R3-5 证据刷新后注明杯量闪卡'),
      await r35wClickCardEvidence(1, 'R3-5 证据刷新后注明杯量闪卡'),
    ];
    assert(
      r35eCupCardHits.some((item) => item.title.includes('证据南池注明甲') && item.hit.includes('328 毫升')) &&
        r35eCupCardHits.some((item) => item.title.includes('证据南池注明乙') && item.hit.includes('516 毫升')),
      `R3-5 证据：注明杯量闪卡未分别回读双方原句（${JSON.stringify(r35eCupCardHits)}）`,
    );
    const r35eCupMd = await r35fDownloadMd('R3-5 证据注明杯量');
    r35fAssertBothSaved(r35eCupMd, 'R3-5 证据注明杯量 Markdown 正文', r35eCupQuotes);
    const r35eCupCsvBack = await r35fDownloadCsvBack('R3-5 证据注明杯量 CSV', '328 毫升');
    r35fAssertBothSaved(r35eCupCsvBack, 'R3-5 证据注明杯量 CSV 背面', r35eCupQuotes);
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35eNbCupAB);
    await clickTab('问答');
    await r33Ask(r35eCupQ, 'brief', 'R3-5 证据：切本后重问注明杯量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据切本重问注明杯量', r35eCupQuotes);

    const r35eNbCupBA = `R3-5 证据杯量乙甲 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbCupBA);
    await importViaUi(r35eCupBPath, '证据南池注明乙');
    await importViaUi(r35eCupAPath, '证据南池注明甲');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据南池注明甲', '证据南池注明乙'], 'R3-5 证据：注明乙甲杯量勾选');
    await r33Ask(r35eCupQ, 'brief', 'R3-5 证据：注明乙甲问净装量');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据注明乙甲杯量', r35eCupQuotes);
    const r35eCupBaNote = await r35cSaveLocalNote('R3-5 证据注明乙甲杯量');
    r35fAssertBothSaved(r35eCupBaNote.entry.text, 'R3-5 证据注明乙甲杯量笔记', r35eCupQuotes);
    await r35fReloadNotebook(r35eNbCupBA, 'R3-5 证据：刷新注明乙甲杯量本');
    const r35eCupBaWs = await r35cReadWs();
    assert(
      r35eCupBaWs.qaTurns.some(
        (turn) =>
          turn.question === r35eCupQ &&
          !turn.verification && turn.localAnswer?.lines.length >= 2 &&
          turn.localAnswer?.note.includes('不一定直接回答问题'),
      ),
      'R3-5 证据：注明乙甲刷新后冲突核验丢失',
    );

    // 月报注明 21/37 人、会议纪要注明 62%/88% 在界面真实重问、保存与刷新切本
    const r35eMonthAPath = r35FixWriteDoc('证据月报注明甲', ['月报注明，银杏社本月的借阅人数为 21 人。']);
    const r35eMonthBPath = r35FixWriteDoc('证据月报注明乙', ['月报注明，银杏社本月的借阅人数为 37 人。']);
    const r35eRateAPath = r35FixWriteDoc('证据纪要注明甲', ['会议纪要注明，青芒站的本期通过率为 62%。']);
    const r35eRateBPath = r35FixWriteDoc('证据纪要注明乙', ['会议纪要注明，青芒站的本期通过率为 88%。']);
    const r35eMonthQ = '银杏社本月的借阅人数是多少人？';
    const r35eRateQ = '青芒站的本期通过率是多少？';
    const r35eNbExtra = `R3-5 证据月报纪要 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbExtra);
    await importViaUi(r35eMonthAPath, '证据月报注明甲');
    await importViaUi(r35eMonthBPath, '证据月报注明乙');
    await importViaUi(r35eRateAPath, '证据纪要注明甲');
    await importViaUi(r35eRateBPath, '证据纪要注明乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['证据月报注明甲', '证据月报注明乙', '证据纪要注明甲', '证据纪要注明乙'],
      'R3-5 证据：月报与纪要四份勾选',
    );
    await r33Ask(r35eMonthQ, 'brief', 'R3-5 证据：注明月报问人数');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据注明月报', ['21 人', '37 人']);
    const r35eMonthSaved = await r35cSaveLocalNote('R3-5 证据注明月报');
    r35fAssertBothSaved(r35eMonthSaved.entry.text, 'R3-5 证据注明月报笔记', ['21 人', '37 人']);
    await clickTab('问答');
    await r33Ask(r35eRateQ, 'brief', 'R3-5 证据：注明纪要问通过率');
    r35wTurn = await r35FixReadLastTurn();
    r35fAssertBothQuotes(r35wTurn, 'R3-5 证据注明纪要', ['62%', '88%']);
    const r35eRateSaved = await r35cSaveLocalNote('R3-5 证据注明纪要');
    r35fAssertBothSaved(r35eRateSaved.entry.text, 'R3-5 证据注明纪要笔记', ['62%', '88%']);
    await r35fReloadNotebook(r35eNbExtra, 'R3-5 证据：刷新月报纪要本');
    await switchToNotebook(r35eNbCupAB);
    await switchToNotebook(r35eNbExtra);
    const r35eExtraWs = await r35cReadWs();
    assert(
      r35eExtraWs.qaTurns.some(
        (turn) => turn.question === r35eMonthQ && !turn.verification && turn.localAnswer?.lines.length >= 2,
      ) &&
        r35eExtraWs.qaTurns.some(
          (turn) => turn.question === r35eRateQ && !turn.verification && turn.localAnswer?.lines.length >= 2,
        ) &&
        r35cGeneratedEntries(r35eExtraWs).some(
          (entry) => entry.text.includes('21 人') && entry.text.includes('37 人') && entry.text.includes('不一定直接回答问题'),
        ) &&
        r35cGeneratedEntries(r35eExtraWs).some(
          (entry) => entry.text.includes('62%') && entry.text.includes('88%') && entry.text.includes('不一定直接回答问题'),
        ),
      'R3-5 证据：注明月报/纪要刷新切本后冲突或保存内容丢失',
    );

    // 2) 问题问到的对象/动作/指标缺依据：相似句不得标已核验，加回对应规定精确答对，取消勾选恢复缺口
    const r35eSimilarOvenPath = r35FixWriteDoc('证据相似天平', [
      '雨天时，栖湖工坊允许橙组学员使用天平。',
    ]);
    const r35eCorrectOvenPath = r35FixWriteDoc('证据对应烘箱', [
      '雨天时，栖湖工坊允许橙组学员使用烘箱。',
    ]);
    const r35eOvenQ = '雨天时，栖湖工坊允许橙组学员使用烘箱吗？';
    const r35eNbTarget = `R3-5 证据对象缺口 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbTarget);
    await importViaUi(r35eSimilarOvenPath, '证据相似天平');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据相似天平'], 'R3-5 证据：仅相似天平勾选');
    await r33Ask(r35eOvenQ, 'brief', 'R3-5 证据：仅天平问烘箱');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 证据仅天平问烘箱', '烘箱');
    const r35eGapSaved = await r35cSaveLocalNote('R3-5 证据仅天平问烘箱');
    assert(
      (r35eGapSaved.entry.text.includes('不一定直接回答问题') || r35eGapSaved.entry.text.includes('资料里最相关的原句')) &&
        r35eGapSaved.entry.text.includes('天平') &&
        !r35eGapSaved.entry.text.includes('【已核验】') &&
        r35eGapSaved.entry.text.includes('使用天平'),
      `R3-5 证据：仅相似天平缺口保存异常（${r35eGapSaved.entry.text}）`,
    );
    await clickTab('问答');
    await importViaUi(r35eCorrectOvenPath, '证据对应烘箱');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据相似天平', '证据对应烘箱'], 'R3-5 证据：相似与对应烘箱均勾选');
    await r33Ask(r35eOvenQ, 'brief', 'R3-5 证据：加回对应烘箱再问');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据加回烘箱', ['雨天时，栖湖工坊允许橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('使用天平'), 'R3-5 证据：加回烘箱后仍误取天平');
    await r35cSaveLocalNote('R3-5 证据对应烘箱');
    await clickTab('问答');
    await r33ToggleDoc('证据对应烘箱', 'R3-5 证据：取消对应烘箱只留相似天平');
    await r33Ask(r35eOvenQ, 'brief', 'R3-5 证据：取消对应烘箱再问');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 证据取消烘箱恢复缺口', '烘箱');
    await r35cSaveLocalNote('R3-5 证据取消烘箱缺口');
    await r35fReloadNotebook(r35eNbTarget, 'R3-5 证据：刷新对象缺口本');
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35eNbTarget);
    await clickTab('问答');
    await r33Ask(r35eOvenQ, 'brief', 'R3-5 证据：切本后重问烘箱缺口');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 证据切本重问烘箱缺口', '烘箱');
    const r35eTargetWs = await r35cReadWs();
    assert(
      r35eTargetWs.qaTurns.some(
        turn => turn.question === r35eOvenQ && !turn.verification && turn.hits.some(h => h.snapshotQuote.includes('使用烘箱')),
      ) &&
        r35eTargetWs.qaTurns.filter(
        turn => turn.question === r35eOvenQ && !turn.verification && turn.hits.every(h => !h.snapshotQuote.includes('使用烘箱')),
        ).length >= 2 &&
        r35cGeneratedEntries(r35eTargetWs).some(
        (entry) => entry.text.includes('使用烘箱') && entry.text.includes('不一定直接回答问题') && !entry.text.includes('已核验'),
        ) &&
        r35cGeneratedEntries(r35eTargetWs).some(
          (entry) => entry.text.includes('天平') && entry.text.includes('不一定直接回答问题') && !entry.text.includes('【已核验】'),
        ),
      'R3-5 证据：对象缺口刷新切本后核验或保存内容丢失',
    );

    // 3) 句级证据引用：晴雨同段问雨天，命中引用/预览/在原文中查看都定位雨天句，保存刷新切本一致
    const r35eSunny = '晴天时，栖湖工坊允许橙组学员使用烘箱。';
    const r35eRainy = '雨天时，栖湖工坊不允许橙组学员使用烘箱。';
    const r35eRainQ = '雨天时，栖湖工坊允许橙组学员使用烘箱吗？';
    const r35eCitePath = r35FixWriteDoc('证据同段晴雨', [`${r35eSunny}${r35eRainy}`]);
    const r35eNbCite = `R3-5 证据句级引用 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbCite);
    await importViaUi(r35eCitePath, '证据同段晴雨');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据同段晴雨'], 'R3-5 证据：同段晴雨勾选');
    await r33Ask(r35eRainQ, 'brief', 'R3-5 证据：同段问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据同段问雨天', [r35eRainy]);
    assert(!r35wTurn.summaryText.includes('晴天时'), 'R3-5 证据：同段问雨天简答误取晴天');
    const r35ePreview = await r35ePreviewHitCiteFor('雨天时', 'R3-5 证据同段雨天引用预览');
    assert(
      r35ePreview.includes(r35eRainy) && !r35ePreview.includes(r35eSunny),
      `R3-5 证据：引用预览未显示选中的雨天句（${r35ePreview}）`,
    );
    const r35eCiteHit = await r35eClickHitCiteFor('雨天时', 'R3-5 证据点击命中引用');
    assert(
      r35eCiteHit.title.includes('证据同段晴雨') &&
        r35eCiteHit.hit === r35eRainy &&
        !r35eCiteHit.hit.includes(r35eSunny) &&
        r35eCiteHit.revNo === '1',
      `R3-5 证据：点击引用编号未只高亮雨天句（${JSON.stringify(r35eCiteHit)}）`,
    );
    const r35eViewHit = await r35eClickViewFor('雨天时', 'R3-5 证据在原文中查看');
    assert(
      r35eViewHit.title.includes('证据同段晴雨') &&
        r35eViewHit.hit === r35eRainy &&
        !r35eViewHit.hit.includes(r35eSunny) &&
        r35eViewHit.revNo === '1',
      `R3-5 证据：“在原文中查看”未定位到雨天句（${JSON.stringify(r35eViewHit)}）`,
    );
    const r35eCiteSaved = await r35cSaveAllThree('R3-5 证据同段雨天');
    assert(
      r35eCiteSaved.noteEntry.text.includes(r35eRainy) &&
        r35eCiteSaved.noteEntry.text.includes(r35eSunny) &&
        r35eCiteSaved.excerpt.text.includes(r35eRainy) &&
        r35eCiteSaved.excerpt.text.includes(r35eSunny) &&
        r35eCiteSaved.card.back.includes(r35eRainy) &&
        r35eCiteSaved.card.back.includes(r35eSunny) &&
        r35eCiteSaved.noteEntry.sourceRefs.length >= 2 &&
        (r35eCiteSaved.noteEntry.sourceRefs[0].anchor?.quote || r35eCiteSaved.noteEntry.sourceRefs[0].quote || '').includes(r35eRainy) &&
        r35eCiteSaved.card.evidence?.length >= 2 &&
        (r35eCiteSaved.card.evidence[0].anchor?.quote || r35eCiteSaved.card.evidence[0].quote || '').includes(r35eRainy),
      `R3-5 证据：同段雨天保存未只保留选中的雨天原句（${JSON.stringify({
        note: r35eCiteSaved.noteEntry.text,
        refs: r35eCiteSaved.noteEntry.sourceRefs,
        cardRefs: r35eCiteSaved.card.evidence,
      })}）`,
    );
    await r35fReloadNotebook(r35eNbCite, 'R3-5 证据：刷新句级引用本');
    const r35eCiteWs = await r35cReadWs();
    assert(
      r35eCiteWs.qaTurns.some(
        (turn) =>
          turn.question === r35eRainQ &&
          !turn.verification && turn.hits.length > 0 &&
          turn.localAnswer?.lines[0]?.text === r35eRainy,
      ) &&
        r35cGeneratedEntries(r35eCiteWs).some(
          (entry) => entry.text.includes(r35eRainy) && entry.text.includes(r35eSunny),
        ),
      'R3-5 证据：同段雨天刷新后核验或保存内容丢失',
    );
    const r35eCiteNoteHit = await r35fClickNoteSource('雨天时', 0, 'R3-5 证据刷新后雨天笔记');
    const r35eCiteExHit = await r35wClickExcerptSource('雨天时', 0, 'R3-5 证据刷新后雨天摘录');
    const r35eCiteCardHit = await r35wClickCardEvidence(0, 'R3-5 证据刷新后雨天闪卡');
    assert(
      [r35eCiteNoteHit, r35eCiteExHit, r35eCiteCardHit].every(
        (item) => item.hit === r35eRainy && item.title.includes('证据同段晴雨'),
      ),
      `R3-5 证据：刷新后笔记/摘录/闪卡未回读雨天句（${JSON.stringify({
        note: r35eCiteNoteHit,
        excerpt: r35eCiteExHit,
        card: r35eCiteCardHit,
      })}）`,
    );
    const r35eCiteMd = await r35fDownloadMd('R3-5 证据同段雨天');
    assert(
      r35eCiteMd.includes(r35eRainy) && r35eCiteMd.includes(r35eSunny),
      `R3-5 证据：雨天 Markdown 正文混入晴天句（${r35eCiteMd.slice(0, 300)}）`,
    );
    const r35eCiteCsvBack = await r35fDownloadCsvBack('R3-5 证据同段雨天 CSV', '雨天时');
    assert(
      r35eCiteCsvBack.includes(r35eRainy) && r35eCiteCsvBack.includes(r35eSunny),
      `R3-5 证据：雨天 CSV 背面混入晴天句（${r35eCiteCsvBack}）`,
    );
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35eNbCite);
    await clickTab('问答');
    await r33Ask(r35eRainQ, 'brief', 'R3-5 证据：切本后重问同段雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据切本重问同段雨天', [r35eRainy]);
    const r35eCiteReHit = await r35eClickHitCiteFor('雨天时', 'R3-5 证据切本重问点击引用');
    assert(
      r35eCiteReHit.hit === r35eRainy && !r35eCiteReHit.hit.includes(r35eSunny),
      `R3-5 证据：切本重问后引用未定位雨天句（${JSON.stringify(r35eCiteReHit)}）`,
    );

    // 同名修订后旧问题仍回旧版正确句（v1 雨天句），笔记/摘录/闪卡与“在原文中查看”一致
    const r35eCiteV2Text = `${r35eSunny}${r35eRainy.replace('。', '，并需登记。')}`;
    fs.writeFileSync(r35eCitePath, `${r35eCiteV2Text}\n`, 'utf8');
    await clickTab('问答');
    await importViaUi(r35eCitePath, '证据同段晴雨');
    await waitFor(
      'R3-5 证据：同名修订差异确认层出现',
      async () => Boolean(await evaluate(`Boolean(document.querySelector('.import-revision'))`)),
      10000,
      80,
    );
    const r35eRevisionConfirm = await evaluate(`(() => {
      const btn = document.querySelector('.import-conflict-confirm');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert(r35eRevisionConfirm, 'R3-5 证据：同名修订确认按钮不可用');
    await waitFor(
      'R3-5 证据：同名修订确认层关闭',
      async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)),
      8000,
      80,
    );
    await clickTab('问答');
    await waitFor(
      'R3-5 证据：旧回合出现上一版本标记',
      async () => await evaluate(`Boolean(document.querySelector('.qa-turn:not(.qa-turn-pending) [data-hit-stale="true"]'))`),
      10000,
      80,
    );
    const r35eOldCiteHit = await r35eClickHitCiteFor('雨天时', 'R3-5 证据同名修订后旧引用');
    const r35eOldViewHit = await r35eClickViewFor('雨天时', 'R3-5 证据同名修订后旧在原文查看');
    assert(
      r35eOldCiteHit.hit === r35eRainy &&
        r35eOldViewHit.hit === r35eRainy &&
        !r35eOldCiteHit.hit.includes('并需登记') &&
        !r35eOldViewHit.hit.includes('并需登记') &&
        r35eOldCiteHit.revNo === '1' &&
        r35eOldViewHit.revNo === '1' &&
        r35eOldCiteHit.version.includes('v1') &&
        r35eOldViewHit.version.includes('v1'),
      `R3-5 证据：同名修订后旧问题未回旧版雨天句（${JSON.stringify({
        cite: r35eOldCiteHit,
        view: r35eOldViewHit,
      })}）`,
    );
    await clickTab('笔记');
    const r35eOldNoteClicked = await evaluate(`(() => {
      const entry = Array.from(document.querySelectorAll('.note-entry')).find((el) =>
        (el.textContent || '').includes('雨天时'),
      );
      const link = entry?.querySelector('.note-source-link');
      if (!link) return false;
      link.click();
      return true;
    })()`);
    assert(r35eOldNoteClicked, 'R3-5 证据：同名修订后旧笔记出处不可点击');
    const r35eOldNoteHit = await r35eReadReader('R3-5 证据同名修订后旧笔记');
    const r35eOldExClicked = await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.excerpt-row')).find((el) =>
        (el.querySelector('.excerpt-text')?.textContent || '').includes('雨天时'),
      );
      const btn = row?.querySelector('[data-excerpt-source-index="0"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert(r35eOldExClicked, 'R3-5 证据：同名修订后旧摘录出处不可点击');
    const r35eOldExHit = await r35eReadReader('R3-5 证据同名修订后旧摘录');
    await r35wOpenCardBack('R3-5 证据同名修订后旧闪卡');
    const r35eOldCardClicked = await evaluate(`(() => {
      const btn = document.querySelector('.flashcard-source [data-card-evidence-index="0"][data-card-open-source]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert(r35eOldCardClicked, 'R3-5 证据：同名修订后旧闪卡出处不可点击');
    const r35eOldCardHit = await r35eReadReader('R3-5 证据同名修订后旧闪卡');
    assert(
      [r35eOldNoteHit, r35eOldExHit, r35eOldCardHit].every(
        (item) =>
          item.hit === r35eRainy &&
          !item.hit.includes('并需登记') &&
          item.archive &&
          item.title.includes('证据同段晴雨') &&
          item.revNo === '1',
      ),
      `R3-5 证据：同名修订后旧笔记/摘录/闪卡未回旧版雨天句（${JSON.stringify({
        note: r35eOldNoteHit,
        excerpt: r35eOldExHit,
        card: r35eOldCardHit,
      })}）`,
    );
    await r35fReloadNotebook(r35eNbCite, 'R3-5 证据：刷新同名修订本');
    await clickTab('问答');
    await waitFor(
      'R3-5 证据：刷新后旧回合仍标上一版本',
      async () => await evaluate(`Boolean(document.querySelector('.qa-turn:not(.qa-turn-pending) [data-hit-stale="true"]'))`),
      10000,
      80,
    );
    const r35eOldReloadCite = await r35eClickHitCiteFor('雨天时', 'R3-5 证据刷新后同名修订旧引用');
    assert(
      r35eOldReloadCite.hit === r35eRainy &&
        !r35eOldReloadCite.hit.includes('并需登记') &&
        r35eOldReloadCite.archive &&
        r35eOldReloadCite.revNo === '1' &&
        r35eOldReloadCite.version.includes('v1'),
      `R3-5 证据：刷新后同名修订旧问题未回旧版雨天句（${JSON.stringify(r35eOldReloadCite)}）`,
    );

    // 交换句序+隔空行、星期/预约重问、小雨/大雨句级引用
    const r35eSwapPath = r35FixWriteDoc('证据换序空行', [r35eRainy, '', r35eSunny]);
    const r35eNbSwap = `R3-5 证据换序空行 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbSwap);
    await importViaUi(r35eSwapPath, '证据换序空行');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据换序空行'], 'R3-5 证据：换序空行勾选');
    await r33Ask(r35eRainQ, 'brief', 'R3-5 证据：换序空行问雨天');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据换序空行问雨天', [r35eRainy]);
    const r35eSwapCite = await r35eClickHitCiteFor('雨天时', 'R3-5 证据换序空行点击引用');
    assert(
      r35eSwapCite.hit === r35eRainy && !r35eSwapCite.hit.includes(r35eSunny),
      `R3-5 证据：换序空行引用未定位雨天句（${JSON.stringify(r35eSwapCite)}）`,
    );

    const r35eWeekPath = r35FixWriteDoc('证据星期预约', [
      '星期三时，栖湖工坊允许橙组学员使用烘箱。星期四时，栖湖工坊不允许橙组学员使用烘箱。有预约时，栖湖工坊允许橙组学员使用烘箱。无预约时，栖湖工坊不允许橙组学员使用烘箱。',
    ]);
    const r35eNbWeek = `R3-5 证据星期预约 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbWeek);
    await importViaUi(r35eWeekPath, '证据星期预约');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据星期预约'], 'R3-5 证据：星期预约勾选');
    await r33Ask('星期四时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 证据：同段问星期四');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据同段星期四', ['星期四时，栖湖工坊不允许橙组学员使用烘箱']);
    const r35eWeekCite = await r35eClickHitCiteFor('星期四时', 'R3-5 证据同段星期四点击引用');
    assert(
      r35eWeekCite.hit.includes('星期四时，栖湖工坊不允许橙组学员使用烘箱') &&
        !r35eWeekCite.hit.includes('星期三时'),
      `R3-5 证据：星期四引用未定位星期四句（${JSON.stringify(r35eWeekCite)}）`,
    );
    await r33Ask('没有预约时，栖湖工坊允许橙组学员使用烘箱吗？', 'brief', 'R3-5 证据：同段问无预约');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据同段无预约', ['无预约时，栖湖工坊不允许橙组学员使用烘箱']);
    const r35eResCite = await r35eClickHitCiteFor('无预约时', 'R3-5 证据同段无预约点击引用');
    assert(
      r35eResCite.hit.includes('无预约时，栖湖工坊不允许橙组学员使用烘箱') &&
        !r35eResCite.hit.includes('有预约时'),
      `R3-5 证据：无预约引用未定位无预约句（${JSON.stringify(r35eResCite)}）`,
    );

    const r35eLightPath = r35FixWriteDoc('证据暮谷小雨', ['小雨时，暮谷馆允许游客参观庭院。']);
    const r35eHeavyPath = r35FixWriteDoc('证据暮谷大雨', ['大雨时，暮谷馆不允许游客参观庭院。']);
    const r35eHeavyQ = '大雨时，暮谷馆允许游客参观庭院吗？';
    const r35eLightQ = '小雨时，暮谷馆允许游客参观庭院吗？';
    const r35eNbRain = `R3-5 证据雨量引用 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35eNbRain);
    await importViaUi(r35eLightPath, '证据暮谷小雨');
    await importViaUi(r35eHeavyPath, '证据暮谷大雨');
    await clickTab('问答');
    await r35wWaitDocsChecked(['证据暮谷小雨', '证据暮谷大雨'], 'R3-5 证据：雨量双份勾选');
    await r33Ask(r35eHeavyQ, 'brief', 'R3-5 证据：双选问大雨');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据双选问大雨', ['大雨时，暮谷馆不允许游客参观庭院']);
    const r35eHeavyCite = await r35eClickHitCiteFor('大雨时', 'R3-5 证据大雨点击引用');
    assert(
      r35eHeavyCite.hit === '大雨时，暮谷馆不允许游客参观庭院。' &&
        !r35eHeavyCite.hit.includes('小雨时'),
      `R3-5 证据：大雨引用未定位大雨句（${JSON.stringify(r35eHeavyCite)}）`,
    );
    await r33ToggleDoc('证据暮谷大雨', 'R3-5 证据：只留小雨');
    await r33Ask(r35eHeavyQ, 'brief', 'R3-5 证据：只选小雨问大雨');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 证据只选小雨问大雨', '大雨');
    await r33ToggleDoc('证据暮谷大雨', 'R3-5 证据：恢复大雨');
    await r33ToggleDoc('证据暮谷小雨', 'R3-5 证据：只留大雨');
    await r33Ask(r35eLightQ, 'brief', 'R3-5 证据：只选大雨问小雨');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 证据只选大雨问小雨', '小雨');
    await r33ToggleDoc('证据暮谷小雨', 'R3-5 证据：恢复雨量双选');
    await r33Ask(r35eLightQ, 'brief', 'R3-5 证据：双选问小雨');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 证据双选问小雨', ['小雨时，暮谷馆允许游客参观庭院']);
    const r35eLightCite = await r35eClickHitCiteFor('小雨时', 'R3-5 证据小雨点击引用');
    assert(
      r35eLightCite.hit === '小雨时，暮谷馆允许游客参观庭院。' &&
        !r35eLightCite.hit.includes('大雨时'),
      `R3-5 证据：小雨引用未定位小雨句（${JSON.stringify(r35eLightCite)}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35eChatBefore,
      `R3-5 证据匹配修复：本地复测不应发出生成请求（前 ${r35eChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 不同对象和动作只返回相关原句，引用、预览、同名修订和旧版回读通过',
    );

    // R3-5 证据匹配复修：角色/方向/动作对象、自然问法与模拟流式逐句状态、长度单位归一，独立临时本回归
    const r35mChatBefore = r33Mock.chatRequests.length;
    const r35mAssertRelatedNote = async (label, tokens) => {
      const original = await r35FixReadLastTurn();
      assertLocalQuotes(original, label);
      const saved = await r35cSaveLocalNote(label);
      assert(
        saved.entry.text.includes('不一定直接回答问题') &&
          tokens.every(token => original.question.includes(token)) &&
          original.sources.every(s => saved.entry.text.includes(s.quote) &&
            saved.entry.sourceRefs.some(ref => (ref.anchor?.quote || ref.quote) === s.quote)) &&
          !saved.entry.text.includes('【已核验】'),
        `${label}：缺口保存异常（${saved.entry.text}）`,
      );
      await clickTab('问答');
      return saved;
    };
    const r35mReadLastVerificationCounts = async () =>
      await evaluate(`(() => {
        const turn = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).pop();
        const verify = turn?.querySelector('[data-qa-verification="true"]');
        return {
          answer: (turn?.querySelector('.qa-answer')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          summary: (turn?.querySelector('.grounded-details [data-verification-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          verified: turn?.querySelectorAll('[data-claim-kind="quote"][data-claim-status="verified"]').length ?? 0,
          cited: turn?.querySelectorAll('.qa-answer [data-claim-status="cited"]').length ?? 0,
          withdrawn: turn?.querySelectorAll('.qa-answer [data-claim-status="withdrawn"]').length ?? 0,
          pending: Boolean(document.querySelector('.qa-turn-pending')),
          consent: Boolean(document.querySelector('.qa-consent')),
        };
      })()`);

    // 1) 捐赠角色与方向：单选反向缺口、正向答 36、双选分别答 12/36 不冲突、撤选恢复缺口、同名修订回旧版
    const r35mDonateAPath = r35FixWriteDoc('复修捐赠甲', ['东桥书社向南岭书社捐赠了 36 本图书。']);
    const r35mDonateBPath = r35FixWriteDoc('复修捐赠乙', ['南岭书社向东桥书社捐赠了 12 本图书。']);
    const r35mDonateQRev = '南岭书社向东桥书社捐赠了多少本图书？';
    const r35mDonateQFwd = '东桥书社向南岭书社捐赠了多少本图书？';
    const r35mNbRole = `R3-5 匹配角色 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35mNbRole);
    await importViaUi(r35mDonateAPath, '复修捐赠甲');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修捐赠甲'], 'R3-5 匹配：仅捐赠甲勾选');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：仅甲反向问');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配仅甲反向问', '南岭');
    await r35mAssertRelatedNote('R3-5 匹配仅甲反向缺口', ['南岭', '东桥']);
    await r33Ask(r35mDonateQFwd, 'brief', 'R3-5 匹配：仅甲正向问');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配仅甲正向', ['36 本', '东桥书社向南岭书社']);

    await importViaUi(r35mDonateBPath, '复修捐赠乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修捐赠甲', '复修捐赠乙'], 'R3-5 匹配：捐赠甲乙均勾选');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：双选反向问');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配双选反向', ['12 本', '南岭书社向东桥书社']);
    assert(!r35wTurn.summaryText.includes('36 本'), 'R3-5 匹配：双选反向误取 36 本');
    const r35mDonatePreview = await r35ePreviewHitCiteFor('12 本', 'R3-5 匹配：反向引用预览');
    assert(
      r35mDonatePreview.includes('12 本') && !r35mDonatePreview.includes('36 本'),
      `R3-5 匹配：反向引用预览未显示 12 本句（${r35mDonatePreview}）`,
    );
    const r35mDonateCite = await r35eClickHitCiteFor('12 本', 'R3-5 匹配：反向点击引用编号');
    assert(
      r35mDonateCite.title.includes('复修捐赠乙') &&
        r35mDonateCite.hit.includes('12 本') &&
        !r35mDonateCite.hit.includes('36 本') &&
        r35mDonateCite.revNo === '1',
      `R3-5 匹配：反向点击引用编号未只高亮 12 本句（${JSON.stringify(r35mDonateCite)}）`,
    );
    const r35mDonateView = await r35eClickViewFor('12 本', 'R3-5 匹配：反向在原文中查看');
    assert(
      r35mDonateView.title.includes('复修捐赠乙') &&
        r35mDonateView.hit.includes('12 本') &&
        !r35mDonateView.hit.includes('36 本') &&
        r35mDonateView.revNo === '1',
      `R3-5 匹配：反向“在原文中查看”未只高亮 12 本句（${JSON.stringify(r35mDonateView)}）`,
    );
    const r35mDonateSaved = await r35cSaveAllThree('R3-5 匹配双选反向');
    for (const [label, text] of [
      ['笔记', r35mDonateSaved.noteEntry.text],
      ['摘录', r35mDonateSaved.excerpt.text],
      ['闪卡背面', r35mDonateSaved.card.back],
    ]) {
      assert(
        text.includes('不一定直接回答问题') &&
          text.includes('12 本') &&
          text.includes('36 本') &&
          !text.includes('证据冲突') &&
          !text.includes('待核'),
        `R3-5 匹配：双选反向保存${label}写错来源或误报冲突（${text}）`,
      );
    }
    assert(
      r35mDonateSaved.noteEntry.sourceRefs.length >= 1 &&
        r35mDonateSaved.excerpt.sourceRefs?.length >= 1 &&
        r35mDonateSaved.card.evidence?.length >= 1,
      'R3-5 匹配：双选反向保存缺少来源',
    );
    const r35mDonateMd = await r35fDownloadMd('R3-5 匹配双选反向');
    assert(
      r35mDonateMd.includes('12 本') &&
        r35mDonateMd.includes('36 本') &&
        r35mDonateMd.includes('不一定直接回答问题') &&
        !r35mDonateMd.includes('证据冲突'),
      `R3-5 匹配：反向 Markdown 正文写错（${r35mDonateMd.slice(0, 400)}）`,
    );
    const r35mDonateCsv = await r35fDownloadCsvBack('R3-5 匹配反向 CSV', '12 本');
    assert(
      r35mDonateCsv.includes('12 本') &&
        r35mDonateCsv.includes('36 本') &&
        r35mDonateCsv.includes('不一定直接回答问题') &&
        !r35mDonateCsv.includes('证据冲突'),
      `R3-5 匹配：反向 CSV 背面写错（${r35mDonateCsv}）`,
    );
    await clickTab('问答');
    await r33Ask(r35mDonateQFwd, 'brief', 'R3-5 匹配：双选正向问');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配双选正向', ['36 本', '东桥书社向南岭书社']);
    assert(!r35wTurn.summaryText.includes('12 本'), 'R3-5 匹配：双选正向误取 12 本');

    await r33ToggleDoc('复修捐赠乙', 'R3-5 匹配：取消勾选捐赠乙');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：撤选乙反向问');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配撤选乙反向恢复缺口', '南岭');
    await r35mAssertRelatedNote('R3-5 匹配撤选乙反向缺口', ['南岭', '东桥']);

    await r33ToggleDoc('复修捐赠乙', 'R3-5 匹配：重新勾选捐赠乙');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：修订前再问反向');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配修订前反向', ['12 本']);
    fs.writeFileSync(r35mDonateBPath, '南岭书社向东桥书社捐赠了 19 本图书。\n', 'utf8');
    await clickTab('问答');
    await importViaUi(r35mDonateBPath, '复修捐赠乙');
    await waitFor(
      'R3-5 匹配：同名修订确认层出现',
      async () => Boolean(await evaluate(`Boolean(document.querySelector('.import-revision'))`)),
      10000,
      80,
    );
    const r35mRevConfirm = await evaluate(`(() => {
      const btn = document.querySelector('.import-conflict-confirm');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    assert(r35mRevConfirm, 'R3-5 匹配：同名修订确认按钮不可用');
    await waitFor(
      'R3-5 匹配：同名修订确认层关闭',
      async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)),
      8000,
      80,
    );
    await clickTab('问答');
    await waitFor(
      'R3-5 匹配：修订后旧回合出现上一版本标记',
      async () => await evaluate(`Boolean(document.querySelector('.qa-turn:not(.qa-turn-pending) [data-hit-stale="true"]'))`),
      10000,
      80,
    );
    const r35mOldCite = await r35eClickHitCiteFor('12 本', 'R3-5 匹配：修订后旧引用');
    const r35mOldView = await r35eClickViewFor('12 本', 'R3-5 匹配：修订后旧在原文查看');
    assert(
      r35mOldCite.hit === '南岭书社向东桥书社捐赠了 12 本图书。' &&
        r35mOldView.hit === '南岭书社向东桥书社捐赠了 12 本图书。' &&
        !r35mOldCite.hit.includes('19 本') &&
        !r35mOldView.hit.includes('19 本') &&
        r35mOldCite.archive &&
        r35mOldView.archive &&
        r35mOldCite.revNo === '1' &&
        r35mOldView.revNo === '1' &&
        r35mOldCite.version.includes('v1') &&
        r35mOldView.version.includes('v1'),
      `R3-5 匹配：同名修订后旧引用未回 v1 的 12 本句（${JSON.stringify({ cite: r35mOldCite, view: r35mOldView })}）`,
    );
    await clickTab('笔记');
    const r35mOldNoteClicked = await evaluate(`(() => {
      const entry = Array.from(document.querySelectorAll('.note-entry')).find((el) =>
        (el.textContent || '').includes('12 本'),
      );
      const link = entry?.querySelector('.note-source-link');
      if (!link) return false;
      link.click();
      return true;
    })()`);
    assert(r35mOldNoteClicked, 'R3-5 匹配：同名修订后旧笔记出处不可点击');
    const r35mOldNoteHit = await r35eReadReader('R3-5 匹配：修订后旧笔记出处');
    assert(
      r35mOldNoteHit.hit.includes('12 本') &&
        !r35mOldNoteHit.hit.includes('19 本') &&
        r35mOldNoteHit.archive &&
        r35mOldNoteHit.revNo === '1' &&
        r35mOldNoteHit.version.includes('v1'),
      `R3-5 匹配：同名修订后旧笔记未回 v1 的 12 本句（${JSON.stringify(r35mOldNoteHit)}）`,
    );
    await clickTab('问答');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：修订后重问反向');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配修订后反向', ['19 本']);
    assert(!r35wTurn.summaryText.includes('12 本'), 'R3-5 匹配：修订后新问仍取旧值 12 本');
    await r35fReloadNotebook(r35mNbRole, 'R3-5 匹配：刷新角色本');
    await switchToNotebook(r35wNbAB);
    await switchToNotebook(r35mNbRole);
    await clickTab('问答');
    await r33Ask(r35mDonateQRev, 'brief', 'R3-5 匹配：切本回角色本重问');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配切本重问', ['19 本']);

    // 2) 委托否定句与机构名含对象字样：否定句准确引用、图书/报纸与烘箱/天平缺口、补规定答对、增减勾选与刷新切本
    const r35mEntrustAPath = r35FixWriteDoc('复修委托甲', ['松江馆委托莲山馆保管青瓷。']);
    const r35mEntrustBPath = r35FixWriteDoc('复修委托乙', ['莲山馆没有委托松江馆保管青瓷。']);
    const r35mLibPaperPath = r35FixWriteDoc('复修青禾报纸', ['青禾图书馆允许读者借阅报纸。']);
    const r35mOvenScalePath = r35FixWriteDoc('复修烘箱天平', ['烘箱实验室允许学员使用天平。']);
    const r35mLibBookPath = r35FixWriteDoc('复修青禾图书', ['青禾图书馆允许读者借阅图书。']);
    const r35mOvenOvenPath = r35FixWriteDoc('复修烘箱规定', ['烘箱实验室允许学员使用烘箱。']);
    const r35mNbObj = `R3-5 匹配对象 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35mNbObj);
    await importViaUi(r35mEntrustAPath, '复修委托甲');
    await importViaUi(r35mEntrustBPath, '复修委托乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修委托甲', '复修委托乙'], 'R3-5 匹配：委托甲乙勾选');
    await r33Ask('莲山馆是否委托松江馆保管青瓷？', 'brief', 'R3-5 匹配：问委托否定句');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配委托否定', ['没有', '莲山馆没有委托松江馆保管青瓷']);
    assert(!r35wTurn.summaryText.includes('松江馆委托莲山馆保管青瓷'), 'R3-5 匹配：委托问否定误取正向句');
    const r35mEntrustPreview = await r35ePreviewHitCiteFor('没有', 'R3-5 匹配：否定句引用预览');
    assert(
      r35mEntrustPreview.includes('没有') &&
        !r35mEntrustPreview.includes('松江馆委托莲山馆保管青瓷'),
      `R3-5 匹配：否定句引用预览未显示否定原句（${r35mEntrustPreview}）`,
    );
    const r35mEntrustCite = await r35eClickHitCiteFor('没有', 'R3-5 匹配：否定句点击引用');
    assert(
      r35mEntrustCite.title.includes('复修委托乙') &&
        r35mEntrustCite.hit === '莲山馆没有委托松江馆保管青瓷。' &&
        r35mEntrustCite.revNo === '1',
      `R3-5 匹配：否定句引用未定位否定原句（${JSON.stringify(r35mEntrustCite)}）`,
    );
    const r35mEntrustView = await r35eClickViewFor('没有', 'R3-5 匹配：否定句在原文查看');
    assert(
      r35mEntrustView.title.includes('复修委托乙') &&
        r35mEntrustView.hit === '莲山馆没有委托松江馆保管青瓷。' &&
        r35mEntrustView.revNo === '1',
      `R3-5 匹配：否定句“在原文中查看”未定位否定原句（${JSON.stringify(r35mEntrustView)}）`,
    );
    const r35mEntrustNote = await r35cSaveLocalNote('R3-5 匹配委托否定保存');
    assert(
      r35mEntrustNote.entry.text.includes('不一定直接回答问题') &&
        r35mEntrustNote.entry.text.includes('没有') &&
        r35mEntrustNote.entry.text.includes('松江馆委托莲山馆保管青瓷'),
      `R3-5 匹配：委托否定保存写错（${r35mEntrustNote.entry.text}）`,
    );
    await clickTab('问答');

    await importViaUi(r35mLibPaperPath, '复修青禾报纸');
    await importViaUi(r35mOvenScalePath, '复修烘箱天平');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['复修委托甲', '复修委托乙', '复修青禾报纸', '复修烘箱天平'],
      'R3-5 匹配：图书馆报纸与烘箱天平勾选',
    );
    await r33Ask('青禾图书馆是否允许读者借阅图书？', 'brief', 'R3-5 匹配：报纸问图书');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配图书馆名含图书', '图书');
    await r35mAssertRelatedNote('R3-5 匹配图书缺口保存', ['图书']);
    await r33Ask('学员能否使用烘箱？', 'brief', 'R3-5 匹配：天平问烘箱');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配烘箱实验室名含烘箱', '烘箱');
    await r35mAssertRelatedNote('R3-5 匹配烘箱缺口保存', ['烘箱']);

    await importViaUi(r35mLibBookPath, '复修青禾图书');
    await importViaUi(r35mOvenOvenPath, '复修烘箱规定');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['复修委托甲', '复修委托乙', '复修青禾报纸', '复修烘箱天平', '复修青禾图书', '复修烘箱规定'],
      'R3-5 匹配：补图书与烘箱规定勾选',
    );
    await r33Ask('青禾图书馆是否允许读者借阅图书？', 'brief', 'R3-5 匹配：补规定问图书');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配补图书规定', ['青禾图书馆允许读者借阅图书']);
    assert(!r35wTurn.summaryText.includes('报纸'), 'R3-5 匹配：补图书规定仍误取报纸');
    await r33Ask('学员能否使用烘箱？', 'brief', 'R3-5 匹配：补规定问烘箱');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配补烘箱规定', ['烘箱实验室允许学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('天平'), 'R3-5 匹配：补烘箱规定仍误取天平');
    await r33ToggleDoc('复修青禾图书', 'R3-5 匹配：取消勾选图书规定');
    await r33Ask('青禾图书馆是否允许读者借阅图书？', 'brief', 'R3-5 匹配：取消图书规定恢复缺口');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配取消图书规定恢复缺口', '图书');
    await r35mAssertRelatedNote('R3-5 匹配取消图书规定保存', ['图书']);
    await r35fReloadNotebook(r35mNbObj, 'R3-5 匹配：刷新对象本');
    const r35mObjWs = await r35cReadWs();
    assert(
      r35mObjWs.qaTurns.some(
        (turn) =>
          turn.question === '学员能否使用烘箱？' &&
          !turn.verification && turn.hits.length > 0 &&
          turn.localAnswer?.lines[0]?.text?.includes('使用烘箱'),
      ) &&
        r35mObjWs.qaTurns.filter(
          (turn) =>
            turn.question === '青禾图书馆是否允许读者借阅图书？' &&
            !turn.verification && turn.hits.length > 0 &&
            turn.localAnswer?.note.includes('不一定直接回答问题'),
        ).length >= 2 &&
        r35cGeneratedEntries(r35mObjWs).some(
          (entry) => entry.text.includes('图书') && entry.text.includes('不一定直接回答问题') && !entry.text.includes('【已核验】'),
        ) &&
        r35cGeneratedEntries(r35mObjWs).some(
          (entry) => entry.text.includes('烘箱') && entry.text.includes('不一定直接回答问题') && !entry.text.includes('【已核验】'),
        ),
      'R3-5 匹配：刷新后原句或保存状态丢失',
    );
    await switchToNotebook(r35mNbRole);
    await switchToNotebook(r35mNbObj);
    await clickTab('问答');
    await r33Ask('青禾图书馆是否允许读者借阅图书？', 'brief', 'R3-5 匹配：切本后仍为缺口');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配切本后图书缺口', '图书');
    await r33ToggleDoc('复修青禾图书', 'R3-5 匹配：重新勾选图书规定');
    await r33Ask('青禾图书馆是否允许读者借阅图书？', 'brief', 'R3-5 匹配：重新勾选后答对');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配重新勾选图书', ['青禾图书馆允许读者借阅图书']);

    // 3) 自然问法（有何规定/多久/多长时间/几份/多少份）、问通过但只有收到的拒答、模拟流式逐句状态
    const r35mRainyText = '雨天时，栖湖工坊不允许橙组学员使用烘箱。';
    const r35mDurationText = '香樟展厅的整场讲解时长为 2 小时。';
    const r35mAppText = '文澜社本周收到了 45 份申请。';
    const r35mRainyPath = r35FixWriteDoc('复修雨天规定', [r35mRainyText]);
    const r35mDurationPath = r35FixWriteDoc('复修讲解时长', [r35mDurationText]);
    const r35mAppPath = r35FixWriteDoc('复修申请数量', [r35mAppText]);
    const r35mNbNatural = `R3-5 匹配自然问法 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35mNbNatural);
    await importViaUi(r35mRainyPath, '复修雨天规定');
    await importViaUi(r35mDurationPath, '复修讲解时长');
    await importViaUi(r35mAppPath, '复修申请数量');
    await clickTab('问答');
    await r35wWaitDocsChecked(
      ['复修雨天规定', '复修讲解时长', '复修申请数量'],
      'R3-5 匹配：自然问法三份勾选',
    );
    const r35mRuleQ = '栖湖工坊在雨天对橙组学员使用烘箱有何规定？';
    await r33Ask(r35mRuleQ, 'brief', 'R3-5 匹配：问有何规定');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配有何规定', ['不允许', '橙组学员使用烘箱']);
    assert(!r35wTurn.summaryText.includes('工坊允许'), 'R3-5 匹配：有何规定误答允许');
    const r35mRuleSaved = await r35cSaveLocalNote('R3-5 匹配有何规定保存');
    assert(
      r35mRuleSaved.entry.text.includes('不一定直接回答问题') &&
        r35mRuleSaved.entry.text.includes('不允许') &&
        !r35mRuleSaved.entry.text.includes('已撤回'),
      `R3-5 匹配：原句保存未标检索局限（${r35mRuleSaved.entry.text}）`,
    );
    await clickTab('问答');
    await r33Ask('雨天时，橙组学员可以用烘箱吗？', 'brief', 'R3-5 匹配：改写自然问法');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配改写问法', ['不允许']);
    for (const [q, label] of [
      ['香樟展厅的整场讲解时长是多少？', '时长是多少'],
      ['香樟展厅的整场讲解时长多久？', '时长多久'],
      ['香樟展厅的整场讲解时长多长时间？', '时长多长时间'],
    ]) {
      await r33Ask(q, 'brief', `R3-5 匹配：${label}`);
      r35wTurn = await r35FixReadLastTurn();
      r35FixAssertCleanTurn(r35wTurn, `R3-5 匹配${label}`, ['2 小时']);
    }
    for (const [q, label] of [
      ['文澜社本周收到了几份申请？', '几份申请'],
      ['文澜社本周收到了多少份申请？', '多少份申请'],
    ]) {
      await r33Ask(q, 'brief', `R3-5 匹配：${label}`);
      r35wTurn = await r35FixReadLastTurn();
      r35FixAssertCleanTurn(r35wTurn, `R3-5 匹配${label}`, ['45 份']);
    }
    await r33Ask('文澜社本周通过了几份申请？', 'brief', 'R3-5 匹配：问通过只有收到');
    r35wTurn = await r35FixReadLastTurn();
    r35eAssertRelatedTurn(r35wTurn, 'R3-5 匹配问通过只有收到', '通过');
    const r35mPassGapNote = await r35mAssertRelatedNote('R3-5 匹配通过缺口保存', ['通过']);
    assert(
      r35mPassGapNote.entry.text.includes('45 份') && !r35mPassGapNote.entry.text.includes('【已核验】'),
      `R3-5 匹配：相似原句的保存结果或身份标记不符（${r35mPassGapNote.entry.text}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35mChatBefore,
      `R3-5 匹配：本地自然问法不应发出生成请求（前 ${r35mChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );

    // 联网只核实引句存在。故意写反、附真原文的转述可对照，但不得认证。
    r33Mock.statusConnected = true;
    r33Mock.chatResponse = {
      text: `${r35mRainyText} [1] 雨天时，栖湖工坊允许橙组学员使用烘箱[1|栖湖工坊不允许橙组学员使用烘箱]。`,
      model: 'local-mock-model',
    };
    const r35mStreamStatusBefore = r33Mock.statusFulfilled;
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'R3-5 匹配：模拟已连接刷新就绪',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          return name === ${JSON.stringify(r35mNbNatural)} &&
            Boolean(document.querySelector('.qa-textarea')) &&
            document.querySelectorAll('.qa-mode-row[aria-label="换问法"] [data-qa-mode-option]').length === 3 &&
            document.querySelectorAll('.qa-mode-row [aria-pressed="true"]').length === 1;
        })()`),
      25000,
      100,
    );
    await waitFor(
      'R3-5 匹配：状态接口命中本地测试桩',
      async () => r33Mock.statusFulfilled > r35mStreamStatusBefore,
      5000,
      50,
    );
    await sleep(160);
    await r34SelectMode('brief', '简答');
    await r34AskAndConfirm(r35mRuleQ, '自然问法模拟流式');
    await waitFor(
      'R3-5 匹配：模拟流式逐句核验完成',
      async () =>
        await evaluate(`(() => {
          const turns = Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)'));
          const last = turns[turns.length - 1];
          if (!last || document.querySelector('.qa-consent')) return false;
          const verify = last.querySelector('[data-qa-verification="true"]');
          return Boolean(verify) &&
            (last.querySelector('.qa-answer')?.textContent ?? '').includes('不允许') &&
            last.querySelectorAll('[data-claim-kind="quote"][data-claim-status="verified"]').length === 1 &&
            last.querySelectorAll('[data-claim-status="cited"] .cite[aria-label*="不允许"]').length === 1 &&
            (last.querySelector('.grounded-details [data-verification-summary]')?.textContent ?? '').includes('1 句附原句');
        })()`),
      12000,
      60,
    );
    const r35mStreamTurn = await r35mReadLastVerificationCounts();
    assert(
      r35mStreamTurn.verified === 1 &&
        r35mStreamTurn.withdrawn === 0 && r35mStreamTurn.cited === 1 &&
        r35mStreamTurn.summary.includes('1 句原文一致') &&
        r35mStreamTurn.summary.includes('1 句附原句') &&
        !r35mStreamTurn.answer.includes('已核验') &&
        !r35mStreamTurn.consent &&
        !r35mStreamTurn.pending,
      `R3-5 匹配：模拟流式逐句状态异常（${JSON.stringify(r35mStreamTurn)}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35mChatBefore + 1,
      `R3-5 匹配：模拟流式应恰好发出 1 次本地桩请求（前 ${r35mChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    r33Mock.statusConnected = false;
    r33Mock.chatResponse = null;
    await r35fReloadNotebook(r35mNbNatural, 'R3-5 匹配：模拟流式后恢复未连接');

    // 4) 长度单位归一：公里/千米/米异值冲突保留双方与原单位，等值一致，保存/导出/刷新/切本
    const r35mKmAPath = r35FixWriteDoc('复修里程甲', ['巡查简报披露，青泉站本轮巡查里程为 14 公里。']);
    const r35mKmBPath = r35FixWriteDoc('复修里程乙', ['复盘表摘录，青泉站本轮巡查里程为 26 公里。']);
    const r35mKmEqPath = r35FixWriteDoc('复修里程等值', ['复盘表摘录，青泉站本轮巡查里程为 14 千米。']);
    const r35mKmQ = '本轮巡查里程是多少？';
    const r35mKmQuotes = ['14 公里', '26 公里'];
    const r35mNbKm = `R3-5 匹配长度 ${Date.now().toString(36)}`;
    await r35FixNewBlankNotebook(r35mNbKm);
    await importViaUi(r35mKmAPath, '复修里程甲');
    await importViaUi(r35mKmBPath, '复修里程乙');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修里程甲', '复修里程乙'], 'R3-5 匹配：里程甲乙勾选');
    await r33Ask(r35mKmQ, 'brief', 'R3-5 匹配：问巡查里程冲突');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35wTurn,
      'R3-5 匹配公里冲突',
      '复修里程甲',
      '复修里程乙',
      '14 公里',
      '26 公里',
      1,
    );
    const r35mKmSource0 = await r35cClickConflictSource(0, 'R3-5 匹配公里冲突出处一');
    const r35mKmSource1 = await r35cClickConflictSource(1, 'R3-5 匹配公里冲突出处二');
    assert(
      [r35mKmSource0, r35mKmSource1].some((item) => item.title.includes('复修里程甲') && item.hit.includes('14 公里')) &&
        [r35mKmSource0, r35mKmSource1].some((item) => item.title.includes('复修里程乙') && item.hit.includes('26 公里')),
      `R3-5 匹配：公里冲突双方出处未定位到各自原句（${JSON.stringify({ source0: r35mKmSource0, source1: r35mKmSource1 })}）`,
    );
    const r35mKmSaved = await r35cSaveAllThree('R3-5 匹配公里冲突');
    for (const [label, text] of [
      ['笔记', r35mKmSaved.noteEntry.text],
      ['摘录', r35mKmSaved.excerpt.text],
      ['闪卡背面', r35mKmSaved.card.back],
    ]) {
      r35fAssertBothSaved(text, `R3-5 匹配公里冲突${label}`, r35mKmQuotes);
    }
    assert(
      r35mKmSaved.noteEntry.sourceRefs.length >= 2 &&
        r35mKmSaved.excerpt.sourceRefs?.length >= 2 &&
        r35mKmSaved.card.evidence?.length >= 2,
      'R3-5 匹配：公里冲突三种保存未保留双来源',
    );
    const r35mKmMd = await r35fDownloadMd('R3-5 匹配公里冲突');
    r35fAssertBothSaved(r35mKmMd, 'R3-5 匹配公里冲突 Markdown 正文', r35mKmQuotes);
    const r35mKmCsvBack = await r35fDownloadCsvBack('R3-5 匹配公里冲突 CSV', '14 公里');
    r35fAssertBothSaved(r35mKmCsvBack, 'R3-5 匹配公里冲突 CSV 背面', r35mKmQuotes);
    await r35fReloadNotebook(r35mNbKm, 'R3-5 匹配：刷新长度本');
    const r35mKmWs = await r35cReadWs();
    assert(
      r35mKmWs.qaTurns.some(
        (turn) =>
          turn.question === r35mKmQ &&
          !turn.verification && turn.localAnswer?.lines.length >= 2 &&
          turn.localAnswer?.note.includes('不一定直接回答问题'),
      ) &&
        r35cGeneratedEntries(r35mKmWs).some(
          (entry) => entry.text.includes('14 公里') && entry.text.includes('26 公里') && entry.text.includes('不一定直接回答问题'),
        ) &&
        r35mKmWs.excerpts.some((excerpt) => excerpt.text.includes('14 公里') && excerpt.text.includes('26 公里')) &&
        r35mKmWs.cards.some((card) => card.back.includes('14 公里') && card.back.includes('26 公里')),
      'R3-5 匹配：长度本刷新后原单位、出处或检索说明丢失',
    );
    await switchToNotebook(r35mNbRole);
    await switchToNotebook(r35mNbKm);
    await clickTab('问答');
    await r33Ask(r35mKmQ, 'brief', 'R3-5 匹配：切本后重问公里冲突');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertBothQuotes(
      r35wTurn,
      'R3-5 匹配切本重问公里冲突',
      '复修里程甲',
      '复修里程乙',
      '14 公里',
      '26 公里',
      1,
    );
    await r33ToggleDoc('复修里程乙', 'R3-5 匹配：取消勾选 26 公里');
    await r33Ask(r35mKmQ, 'brief', 'R3-5 匹配：单选 14 公里');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配单选 14 公里', ['14 公里']);
    assert(!r35wTurn.summaryText.includes('26 公里'), 'R3-5 匹配：单选 14 公里仍误取 26 公里');
    await importViaUi(r35mKmEqPath, '复修里程等值');
    await clickTab('问答');
    await r35wWaitDocsChecked(['复修里程甲', '复修里程等值'], 'R3-5 匹配：14 公里与 14 千米勾选');
    await r33Ask(r35mKmQ, 'brief', 'R3-5 匹配：14 公里对 14 千米');
    r35wTurn = await r35FixReadLastTurn();
    r35FixAssertCleanTurn(r35wTurn, 'R3-5 匹配等值长度', ['14']);
    assert(
      (r35wTurn.summaryText.includes('14 公里') || r35wTurn.summaryText.includes('14 千米')) &&
        !r35wTurn.summaryText.includes('26 公里'),
      `R3-5 匹配：等值长度未保留原单位或误取冲突值（${r35wTurn.summaryText}）`,
    );
    assert(
      r33Mock.chatRequests.length === r35mChatBefore + 1,
      `R3-5 匹配：本地长度复测不应新增生成请求（前 ${r35mChatBefore} 后 ${r33Mock.chatRequests.length}）`,
    );
    console.log(
      'W2-B / R3-5 方向、单位与自然问法按原句回看，模拟联网流式标注与本地摘录相互独立',
    );

    // R4-2：算法与条件对照（新学习本隔离，真实导入、顺序步进图与证据维度对照表）
    const r42Nb = `R4-2 验证本 ${Date.now().toString(36)}`;
    await createNotebookViaUi(r42Nb);
    await waitFor(
      'R4-2 新学习本为空',
      async () => await evaluate(`document.querySelectorAll('.doc-row').length === 0`),
      10000,
    );
    const r42AlgTitle = 'R4-2算法验证';
    const r42TableATitle = 'R4-2分时段复盘';
    const r42TableBTitle = 'R4-2复盘摘录';
    const r42AlgPath = path.join(profileDir, `${r42AlgTitle}.md`);
    const r42TableAPath = path.join(profileDir, `${r42TableATitle}.md`);
    const r42TableBPath = path.join(profileDir, `${r42TableBTitle}.md`);
    fs.writeFileSync(
      r42AlgPath,
      [
        '# 窗口去重覆盖率算法',
        '',
        '## 输入与输出',
        '',
        '- 输入：按时间升序排列的观测记录数组。',
        '- 输出：每个窗口的去重命中数、有效记录数、覆盖率。',
        '',
        '## 算法步骤',
        '',
        '1. 初始化左指针 left = 0 与空集合 seen。',
        '2. 依次向右扩展 right，把当前记录编号加入 seen，并累加有效记录数。',
        '3. 当窗口跨度超过 w 时，从 seen 中移除 left 对应编号并右移 left。',
        '4. 在每个完整窗口上统计 seen 中命中的去重编号数量。',
        '5. 若有效记录数为 0，覆盖率记为“条件未定义”；否则输出 去重命中数 / 有效记录数。',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      r42TableAPath,
      [
        '# 分时段复盘',
        '',
        '## 分时段核对',
        '',
        '| 指标 | 2024 年 | 2025 年 |',
        '| --- | --- | --- |',
        '| 命中数 | 17 条 | — |',
        '| 误报数 | 0 条 | — |',
        '| 命中率 | 44.7% | — |',
        '',
        '## 指标说明',
        '',
        '**抽检约定**以记录为单位。',
        '召回率：命中数除以真实问题总数。',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      r42TableBPath,
      ['# 复盘摘录', '', '## 指标摘录', '', '命中率：44.8%', '命中数：0 条', '**抽检约定**以数据为单位。', ''].join('\n'),
    );
    await importViaUi(r42AlgPath, r42AlgTitle);
    await importViaUi(r42TableAPath, r42TableATitle);
    await importViaUi(r42TableBPath, r42TableBTitle);
    const r42ThirdPath = path.join(profileDir, '次年复盘.md');
    fs.writeFileSync(r42ThirdPath, '# 复盘\n\n命中数：缺失\n误报数：0 条');
    await importViaUi(r42ThirdPath, '次年复盘');
    await waitFor(
      'R4-2 四份资料导入并全部勾选',
      async () => {
        const state = await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('.doc-row'));
          return {
            count: rows.length,
            unchecked: rows.filter((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') !== 'true').length,
          };
        })()`);
        if (state.count !== 4) return false;
        if (state.unchecked > 0) {
          await evaluate(`(() => {
            const rows = Array.from(document.querySelectorAll('.doc-row'));
            const target = rows.find((row) => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') !== 'true');
            target?.querySelector('.checkbox-hit')?.click();
            return true;
          })()`);
          return false;
        }
        return true;
      },
      20000,
      100,
    );
    await openTool('对照表');
    await waitFor(
      'R4-2 对照表标签激活',
      async () => (await readTabLabels()).some((tab) => tab.label === '对照表'),
      8000,
      50,
    );
    await evaluate(`(() => {
      const d = document.querySelector('.compare-page .compare-step-details');
      if (d && !d.open) d.querySelector('summary')?.click();
      return true;
    })()`);
    await waitFor(
      'R4-2 顺序步进图出现',
      async () => await evaluate(`Boolean(document.querySelector('.compare-page .step-diagram'))`),
      12000,
      80,
    );
    const r42Step0 = await evaluate(`(() => {
      const sd = document.querySelector('.compare-page .step-diagram');
      return {
        total: sd?.getAttribute('data-step-total') ?? '',
        index: sd?.getAttribute('data-step-index') ?? '',
        quote: sd?.querySelector('.sd-quote')?.textContent?.trim() ?? '',
        vars: Array.from(sd?.querySelectorAll('.sd-var') ?? []).map((el) => el.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
        evidence: sd?.querySelectorAll('.sd-evidence .cite').length ?? 0,
        hasFreq: Boolean(sd?.querySelector('.fd-grid, .freq-deduce')),
      };
    })()`);
    assert(r42Step0.total === '5', `R4-2：算法资料应抽成 5 步（实际 ${JSON.stringify(r42Step0)}）`);
    assert(r42Step0.quote.includes('初始化左指针 left = 0'), `R4-2：首步不是原句（${r42Step0.quote}）`);
    assert(r42Step0.vars.some((v) => v.includes('left') && v.includes('0')), 'R4-2：首步未显示中间变量 left = 0');
    assert(r42Step0.evidence >= 1, 'R4-2：步进步骤缺少原文证据');
    assert(!r42Step0.hasFreq, 'R4-2：非概率算法步进图不应嵌入百格');

    const r42ClickBtn = async (scopeSelector, text) => {
      const clicked = await evaluate(`(() => {
        const scope = document.querySelector(${JSON.stringify(scopeSelector)});
        const btn = Array.from(scope?.querySelectorAll('button') ?? []).find(
          (el) => el.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)},
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(clicked, `R4-2：未找到按钮「${text}」`);
    };
    await r42ClickBtn('.sd-nav', '下一步');
    await waitFor('R4-2 步进到第 2 步', async () =>
      await evaluate(`document.querySelector('.compare-page .step-diagram')?.getAttribute('data-step-index') === '2'`),
    );
    const r42Step1 = await evaluate(`document.querySelector('.compare-page .sd-quote')?.textContent?.trim() ?? ''`);
    assert(r42Step1.includes('向右扩展 right'), `R4-2：第 2 步原句顺序错误（${r42Step1}）`);
    await r42ClickBtn('.sd-nav', '下一步');
    await waitFor('R4-2 步进到第 3 步', async () =>
      await evaluate(`document.querySelector('.compare-page .step-diagram')?.getAttribute('data-step-index') === '3'`),
    );
    await r42ClickBtn('.sd-actions', '退回');
    await waitFor('R4-2 退回上一步', async () =>
      await evaluate(`document.querySelector('.compare-page .step-diagram')?.getAttribute('data-step-index') === '2'`),
    );
    await r42ClickBtn('.sd-actions', '回到开头');
    await waitFor('R4-2 回到第 1 步', async () =>
      await evaluate(`document.querySelector('.compare-page .step-diagram')?.getAttribute('data-step-index') === '1'`),
    );

    const r42HasGenerated = await evaluate(`Boolean(document.querySelector('.compare-dim-table'))`);
    if (!r42HasGenerated) {
      await r42ClickBtn('.compare-page', '用已勾选资料生成对照表');
    }
    await waitFor(
      'R4-2 证据维度对照表出现',
      async () =>
        await evaluate(`Boolean(document.querySelector('.compare-dim-table') && document.querySelectorAll('.compare-dim-table tbody tr').length >= 3)`),
      10000,
      80,
    );
    const r42ReadDimCell = async (rowPart, colName) =>
      await evaluate(`(() => {
        const dim = document.querySelector('.compare-dimensions');
        const headers = Array.from(dim.querySelectorAll('thead th')).map((th) => th.innerText.replace(/\\s+/g, ' ').trim());
        const colIdx = headers.findIndex((h) => h === ${JSON.stringify(colName)});
        const rows = Array.from(dim.querySelectorAll('tbody tr'));
        const row = rows.find((tr) => (tr.querySelector('th')?.innerText ?? '').includes(${JSON.stringify(rowPart)}));
        if (!row || colIdx < 0) return null;
        const td = row.children[colIdx];
        const cell = td?.querySelector('[data-cell-status]');
        return {
          status: cell?.getAttribute('data-cell-status') ?? '',
          text: td?.innerText.replace(/\\s+/g, ' ').trim() ?? '',
          cites: td?.querySelectorAll('.cite').length ?? 0,
          fallback: td?.querySelectorAll('.compare-evidence-btn').length ?? 0,
        };
      })()`);
    const r42Missing = await r42ReadDimCell('次年复盘', '命中数');
    assert(r42Missing?.status === 'missing', `R4-2：跨时段缺字段应为缺失（${JSON.stringify(r42Missing)}）`);
    assert(r42Missing.text.includes('缺失 · 不补零'), `R4-2：缺失格未标明不补零（${r42Missing.text}）`);
    assert(!/17 条|0 条/.test(r42Missing.text), `R4-2：缺失格不应补零或填值（${r42Missing.text}）`);
    const r42Zero = await r42ReadDimCell(r42TableATitle, '误报数');
    assert(r42Zero?.status === 'zero' && r42Zero.text.includes('零'), `R4-2：显式零未单独标记（${JSON.stringify(r42Zero)}）`);
    const r42ConflictA = await r42ReadDimCell(r42TableATitle, '命中率');
    const r42ConflictB = await r42ReadDimCell(r42TableBTitle, '命中率');
    assert(r42ConflictA?.status === 'conflict' && r42ConflictB?.status === 'conflict', `R4-2：同维度不同取值未标冲突（${JSON.stringify([r42ConflictA, r42ConflictB])}）`);
    assert(r42ConflictA.text.includes('44.7%') && r42ConflictB.text.includes('44.8%'), 'R4-2：冲突双方未保留各自原值');
    assert(r42ConflictA.cites >= 1 && r42ConflictB.cites >= 1, 'R4-2：冲突格缺少原文证据');
    assert(r42Missing.cites + r42Missing.fallback >= 1, 'R4-2：缺失格缺少回原文证据入口');
    const r42Legacy = await evaluate(`(() => {
      const kw = document.querySelector('.compare-keywords');
      return {
        has: Boolean(kw),
        keywordHeader: kw?.querySelector('thead th')?.textContent?.trim() ?? '',
        rows: kw?.querySelectorAll('tbody tr').length ?? 0,
      };
    })()`);
    assert(r42Legacy.has && r42Legacy.keywordHeader === '关键词' && r42Legacy.rows > 0, `R4-2：既有词频/关键词对照未保留（${JSON.stringify(r42Legacy)}）`);

    // 每格能回证据：点击冲突格引用角标打开原文阅读器，再关闭返回
    await evaluate(`(() => {
      const dim = document.querySelector('.compare-dimensions');
      const headers = Array.from(dim.querySelectorAll('thead th')).map((th) => th.innerText.trim());
      const idx = headers.findIndex((h) => h === '命中率');
      const rows = Array.from(dim.querySelectorAll('tbody tr'));
      const row = rows.find((tr) => (tr.querySelector('th')?.innerText ?? '').includes(${JSON.stringify(r42TableATitle)}));
      row?.children[idx]?.querySelector('.cite')?.click();
      return true;
    })()`);
    await waitFor('R4-2 引用打开原文证据', async () =>
      await evaluate(`Boolean(document.querySelector('.reader-title'))`),
    );
    await evaluate(`document.querySelector('.reader-head .btn-ghost')?.click()`);
    await waitFor('R4-2 关闭原文阅读器', async () =>
      await evaluate(`!document.querySelector('.reader-title')`),
    );

    // 自定义列：添加、填 0/缺失/冲突值、删除
    const r42FillCustomForm = async (value) => {
      const filled = await evaluate(`(() => {
        const el = document.querySelector('.compare-custom-form .compare-custom-input');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(filled, 'R4-2：未找到自定义列输入框');
    };
    await r42FillCustomForm('复核备注');
    await evaluate(`document.querySelector('.compare-custom-form button[type="submit"]')?.click()`);
    await waitFor(
      'R4-2 自定义列已添加',
      async () => await evaluate(`Array.from(document.querySelectorAll('.compare-dim-table thead th')).some((th) => th.innerText.includes('复核备注'))`),
    );
    const r42SetCustomCell = async (rowIndex, value) => {
      const ok = await evaluate(`(() => {
        const dim = document.querySelector('.compare-dimensions');
        const headers = Array.from(dim.querySelectorAll('thead th')).map((th) => th.innerText.trim());
        const idx = headers.findIndex((h) => h.includes('复核备注'));
        const rows = Array.from(dim.querySelectorAll('tbody tr'));
        const input = rows[${rowIndex}]?.children[idx]?.querySelector('input');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(ok, `R4-2：无法填写自定义列第 ${rowIndex + 1} 行`);
    };
    await r42SetCustomCell(0, '0');
    await waitFor('R4-2 自定义列零值生效', async () => await evaluate(`(() => {
      const dim = document.querySelector('.compare-dimensions');
      const headers = Array.from(dim.querySelectorAll('thead th')).map((th) => th.innerText.trim());
      const idx = headers.findIndex((h) => h.includes('复核备注'));
      const row = document.querySelectorAll('.compare-dim-table tbody tr')[0];
      return row?.children[idx]?.querySelector('[data-cell-status]')?.getAttribute('data-cell-status') === 'zero';
    })()`));
    await r42SetCustomCell(1, '缺失');
    await r42SetCustomCell(2, '3 条');
    await sleep(300);
    const r42CustomDebug = await evaluate(`(() => {
      const dim = document.querySelector('.compare-dimensions');
      const headers = Array.from(dim.querySelectorAll('thead th')).map((th) => th.innerText.trim());
      const idx = headers.findIndex((h) => h.includes('复核备注'));
      const rows = Array.from(document.querySelectorAll('.compare-dim-table tbody tr'));
      return {
        idx,
        statuses: rows.map((row) => row.children[idx]?.querySelector('[data-cell-status]')?.getAttribute('data-cell-status') ?? ''),
        inputs: rows.map((row) => row.children[idx]?.querySelector('input')?.value ?? ''),
        texts: rows.map((row) => row.children[idx]?.innerText.replace(/\\s+/g, ' ').trim() ?? ''),
      };
    })()`);
    assert(
      r42CustomDebug.statuses.slice(0, 3).join(',') === 'conflict,missing,conflict' &&
        r42CustomDebug.inputs.slice(0, 3).join('|') === '0|缺失|3 条',
      `R4-2：自定义列零/缺失/冲突状态异常（${JSON.stringify(r42CustomDebug)}）`,
    );

    // 折起转闭卷：隐藏格内容，逐格揭示，再展开恢复
    await r42ClickBtn('.doc-toolbar-actions', '折起转闭卷');
    await waitFor(
      'R4-2 折起转闭卷生效',
      async () =>
        await evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('.doc-toolbar-actions button')).find((el) => el.textContent.trim() === '展开对照');
          const dim = document.querySelector('.compare-dimensions');
          return Boolean(btn && btn.getAttribute('aria-pressed') === 'true' && dim && dim.querySelectorAll('.compare-reveal').length > 0);
        })()`),
    );
    const r42ClosedText = await evaluate(`document.querySelector('.compare-dimensions')?.innerText ?? ''`);
    assert(!r42ClosedText.includes('44.7%'), 'R4-2：闭卷时仍直接露出对照格数值');
    await evaluate(`document.querySelector('.compare-dimensions .compare-reveal')?.click()`);
    await waitFor('R4-2 闭卷逐格揭示', async () =>
      await evaluate(`document.querySelectorAll('.compare-dimensions [data-cell-status]').length >= 1`),
    );
    await r42ClickBtn('.doc-toolbar-actions', '展开对照');
    await waitFor(
      'R4-2 展开对照恢复',
      async () =>
        await evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('.doc-toolbar-actions button')).find((el) => el.textContent.trim() === '折起转闭卷');
          const dim = document.querySelector('.compare-dimensions');
          return Boolean(btn && dim && dim.innerText.includes('44.7%'));
        })()`),
    );
    await evaluate(`(() => {
      const btn = document.querySelector('button[aria-label="删除自定义列 复核备注"]');
      if (btn) btn.click();
      return true;
    })()`);
    await waitFor('R4-2 删除自定义列', async () =>
      await evaluate(`!Array.from(document.querySelectorAll('.compare-dim-table thead th')).some((th) => th.innerText.includes('复核备注'))`),
    );
    const r42Overflow = await evaluate(`({
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bodyOverflow: document.body.scrollWidth - window.innerWidth,
    })`);
    assert(r42Overflow.docOverflow <= 1 && r42Overflow.bodyOverflow <= 1, `R4-2：对照表页出现整页水平溢出（${JSON.stringify(r42Overflow)}）`);
    console.log(
      'R4-2 通过：算法资料按原句 5 步顺序步进（上一步/下一步/退回/回开头、中间变量与证据锚点，不嵌百格）；证据维度对照按独立资料与共同概念对齐，缺失不补零、显式零、冲突分开标注，自定义列可增改删，每格可回原文，折起闭卷可逐格揭示，既有词频关键词对照保留',
    );

    assert(
      guard.violations.length === 0,
      `检测到非本机请求或无效地址：${JSON.stringify(guard.violations)}`,
    );
    assert(pageErrors.length === 0, `页面出现未捕获异常：${pageErrors.join(' | ')}`);

    console.log('冒烟通过：仅本机回环访问，生成上游未启用，未出现非本机请求。');
    console.log(`手写笔记刷新后保留并追加摘录：${noteTitle}`);
    console.log(`摘录置顶并写入笔记：${excerptB}（《${sourceB}》第 ${excerptBInfo.paragraphNo} 段）`);
    console.log(`次条摘录未写入笔记：${excerptA}（《${sourceA}》第 ${excerptAInfo.paragraphNo} 段）`);
    console.log('刷新回读：笔记正文、出处、段落位置与右栏摘录顺序均一致。');
    console.log(`阶段 1 通过：PDF 导入阅读（《${pdfTitle}》显示合成正文 ${pdfLine1} / ${pdfLine2}）`);
    console.log(
      `阶段 2 通过：检索定位（检索“${searchTerm}”命中《${retrievalTitle}》，点击后高亮对应段落）`,
    );
    console.log(
      `阶段 3 通过：百格图推演（初始 ${gridInitial.metrics.join(' / ')}，阈值 4 推演 ${gridChanged.metrics.join(' / ')}，复原与初始基线一致）`,
    );
    console.log(
      `R1-1 通过：顶栏无衬线本名、切换、新建空本、内联改名、当前位置、删除影响确认与默认本不可删除（默认本《${defaultName}》，临时本《${renameA}》《${nameB}》）`,
    );
    console.log(
      `R1-1 通过：切本恢复标签/活动项/草稿/选区/滚动/左右宽度/勾选（草稿 ${defaultDraft}，选区 ${selectedSeedText}，宽度 ${defaultBaseline.left}/${defaultBaseline.right}）`,
    );
    console.log(
      `R1-1 通过：空本零串入与无勾选禁发（空本发送禁用并提示到左侧勾选）`,
    );
    console.log(
      `R1-1 通过：同名不同数字临时资料《${sameDocName}》来回切换、刷新与删除临时本后隔离（数字 ${digitsA} / ${digitsB}）`,
    );
    console.log(
      `R1-2 通过：五标签共存与固定、解固定、左右移、关闭、恢复、固定禁关（${fiveLabels.join(' / ')}）`,
    );
    console.log(
      `R1-2 通过：切回问答恢复草稿、输入光标焦点、范围选区“${qaSelInfo.text}”与滚动锚点 ${qaBack2.scrollTop}`,
    );
    console.log(
      `R1-2 通过：长文提问区可用且左右两侧静止；分隔条方向键 12px、拖拽、双击恢复，1150 宽度极限下中栏 ${r1150Extreme.center}px`,
    );
    console.log(
      `R1-2 通过：1150/1149 与 870/869 两侧断点、右抽屉与互斥双抽屉、窄屏长标签滚动可视（滚动 ${Math.round(narrowActive.scrollLeft)}px）`,
    );
    console.log(
      `R1-3 通过：Ctrl+K 搜本内资料/笔记《${r13NoteTitle}》/命令/最近项与面板方向键、Esc 归焦；Alt+1/2/3 面板专注、Alt+Q/M/E 切换、Alt+N 新问题、/ 聚焦、Enter 发送与 Shift+Enter 换行、中文组词回车保护`,
    );
    console.log(
      `R1-3 通过：Esc 逐层退出标签菜单、原文阅读器、右抽屉叠层并归焦；Alt+T 闭卷内隔离快捷键与 Tab 焦点锁，退出后草稿保留`,
    );
    console.log(
      `R1-3 通过：10 次连切标签与 10 次 Alt+J 主题切换，刷新后记忆主题 ${r13AfterReload.theme}、标签 ${r13AfterReload.tab}、左栏隐藏状态`,
    );
    console.log(
      `R1-4 通过：双主题正文/占位/禁用/命令面板/笔记/闭卷/抽屉/学习本弹层对比度均 ≥4.5:1，本地黑体已加载（字体文件 ${r14Fonts.fontFiles} 个，无外部资源），键盘焦点 2px 强调环，减弱动态瞬时完成，禁用主按钮不用实底强调色、单层实底主按钮最多 1 个`,
    );
    console.log(
      `R1-4 通过：11 个指定视口与 200% 缩放等效视口无整页横向溢出、顶栏产品名不被裁切/不重叠、核心操作不出界；390 触控热区 ≥44×44，320 学习本移入左抽屉且可关闭，844×390 横屏输入区收紧且长草稿不挤占正文`,
    );
    console.log(
      `R2-5 通过：统一 openSourceAnchor 按学习本/来源/修订/原字符区间定位（同段相似数字样本第二句 ${r25SecondSentence} 高亮不偏），表格落到第 3 行第 2 列，PDF 落到第 1 页页框 612×792；文件/版本/页段号、原文内搜索、字号、按屏宽调整阅读宽度与手调保留、17px 无衬线 1.85 行高居中、墨字荧光标记无竖线、900ms 回落与减弱动态直达、Esc 返回保持列表/中栏滚动、勾选与焦点`,
    );
    console.log(
      `R2-6 通过：初始演示资料 ${initialDemoCount} 份（${EXPECTED_DEMO_TITLES.join(' / ')}）独立断言目标 ${EXPECTED_DEMO_DOCS} 份；合成 PDF 后默认本 ${defaultBaseline.docCount} 份（= 初始 + 1 = 目标 + 1）；手动导入勘误后 ${errataAfterImport.docCount} 份、移除后 ${errataAfterRemove.docCount} 份（增减均按实际初始数验证）`,
    );
    console.log(
      `R2-1 通过：CDP 拖放 TXT/MD/带单位 CSV 到空态与已有资料左栏，份数 0→1→2→3、字数递增且默认打开被阻止；检索命中独有短语与单位、刷新保留、取消勾选与切本后不命中；不支持文件仅提示不支持，原导入按钮 3→4 份正常`,
    );
    console.log(
      `R3-1 通过：发送瞬间冻结范围（学习本/勾选来源/修订/已读范围），发送时取消勾选只影响下一问；从原文查找、最多三句原文与文件位置、零命中建议、已读范围收缩与追问“它的单位是什么？”消解为“压力的单位是什么？”后命中原文`,
    );
    console.log(
      `R3-2 通过：问答角标接带版本原句接口，同数字 73 跨 MD/TXT 对照文件名与命中句（版本 ${r32MdRev} / ${r32TxtRev}），CSV 落到${r32CsvLocator}；鼠标约 80ms、键盘即时预览（实测 ${r32MdHover.delay}/${r32TxtHover.delay}/${r32CsvDelay}/${r32KbDelay}ms），单击/回车/手指一次跳证据、Esc 原路退回且中栏草稿与滚动（${r32KbCenterBefore.scrollTop}）不变；删源后同名替代导入仅显示旧答快照（${r32SnapAfter.toast}），手指在 390 宽打开并关闭抽屉；旧版无版本引用与虚构编号 99 均拒绝跳转`,
    );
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
      await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch (err) {
      console.warn(`[清理警告] 临时目录删除失败：${profileDir}（${err?.message || err}）`);
    }
  }
}

// 共用同一套回环浏览器驱动，不引入第三方测试依赖。
export { CdpConnection, findChrome, getFreePort, waitForDebugger, waitFor };

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() ===
    import.meta.url.toLowerCase();

if (isMain) {
  runSmoke()
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err) => {
      console.error(`冒烟失败：${err?.stack || err}`);
      process.exitCode = 1;
    });
}
