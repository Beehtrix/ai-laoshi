// R2 资料修订复修本机回环冒烟：真实界面文件选择与拖入两条路径，
// 覆盖原样重导、改名同内容、同名改数差异确认/取消/确认、旧答/旧笔记按原修订回读、
// 新问只读最新版、刷新、切本与跨本隔离。仅访问 127.0.0.1，仅使用自创临时文件。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard, withReloadWait } from './smoke-test.mjs';
import {
  inspectReadonlyPackHtml,
  reopenReadonlyPack,
  verifyReadonlyPack,
} from '../src/lib/readonlyPack.ts';
import { revisionIdForText } from '../src/lib/sourceAnchor.ts';
import { archiveKey } from '../src/lib/noteProvenance.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    XUNYE_RATE_LIMIT_PER_MIN: '100',
  });
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => (logs += chunk));
  proc.stderr.on('data', (chunk) => (stderr += chunk));
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const status = await res.json();
        if (status.connected !== false || status.textAvailable !== false || status.audioAvailable !== false) {
          throw new Error('本机服务未处于无凭据降级状态，拒绝继续');
        }
        return { baseUrl, logs: () => logs, stop: () => proc.kill() };
      }
    } catch (err) {
      if (String(err).includes('拒绝继续')) throw err;
    }
    await sleep(60);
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

const READ_STATE = `(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('xunye-db');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const getAll = (store) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  const activeKv = await new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get('xunye.meta.activeNotebook');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  const notebooks = await getAll('notebooks');
  const docs = (await getAll('nb_docs')).map((d) => ({
    notebookId: d.notebookId,
    id: d.id,
    title: d.title,
    type: d.type,
    source: d.source || '',
    originSource: d.originSource || '',
    previousRevision: d.previousRevision
      ? {
          source: d.previousRevision.source || '',
          revisionId: d.previousRevision.revisionId || '',
          revisionNo: d.previousRevision.revisionNo || 1,
        }
      : null,
    publicShare: d.publicShare
      ? {
          authorized: Boolean(d.publicShare.authorized),
          basis: d.publicShare.basis || '',
          revisionId: d.publicShare.revisionId || '',
        }
      : null,
    revisionId: d.revisionId || '',
    revisionNo: d.revisionNo || 1,
    readerText: d.readerText || '',
  }));
  const chunks = (await getAll('nb_chunks')).map((c) => ({
    notebookId: c.notebookId,
    id: c.id,
    docId: c.docId,
    order: c.order,
    text: c.text || '',
  }));
  const workspaces = (await getAll('nb_workspaces')).map((w) => {
    const ws = w.workspace || {};
    return {
      notebookId: w.notebookId,
      checkedDocIds: ws.checkedDocIds || [],
      sourceArchive: (ws.sourceArchive || []).map((a) => ({
        key: a.key || '',
        sourceId: a.sourceId,
        docTitle: a.docTitle,
        revisionId: a.revisionId,
        revisionNo: a.revisionNo || 1,
        reason: a.reason,
        sourceKind: a.sourceKind || '',
        originSource: a.originSource || '',
        archivedAt: a.archivedAt || 0,
        readerText: a.readerText || '',
      })),
      qaTurns: (ws.qaTurns || []).map((t) => ({
        id: t.id,
        question: t.question || '',
        hits: (t.hits || []).map((h) => ({
          text: h.text || '',
          revisionNo: h.revisionNo || 1,
          anchorRevisionId: (h.anchor && h.anchor.revisionId) || '',
        })),
      })),
      notes: (ws.notes || []).map((n) => ({
        id: n.id,
        title: n.title || '',
        entries: (n.entries || []).map((e) => ({
          kind: e.kind,
          text: e.text || '',
          sourceRefs: (e.sourceRefs || []).map((r) => ({
            sourceId: r.sourceId,
            revisionId: r.revisionId,
            revisionNo: r.revisionNo || 1,
          })),
        })),
        draft: n.draft || '',
      })),
      excerpts: (ws.excerpts || []).map((e) => ({
        id: e.id,
        docId: e.docId || '',
        docTitle: e.docTitle || '',
        text: e.text || '',
        revisionId: e.revisionId || '',
        revisionNo: e.revisionNo || 1,
        sourceRefRevisionId: (e.sourceRef && e.sourceRef.revisionId) || '',
        sourceRefRevisionNo: (e.sourceRef && e.sourceRef.revisionNo) || null,
      })),
    };
  });
  db.close();
  return {
    activeId: activeKv && activeKv.value,
    notebooks: notebooks.map((n) => ({ id: n.id, name: n.name, isDefault: Boolean(n.isDefault) })),
    docs,
    chunks,
    workspaces,
  };
})()`;

async function run() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('缺少 dist/index.html，请先执行 npm run build');
  }
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r2-rev-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
  const fixtureDir = path.join(tmpDir, 'fixtures');
  await fsp.mkdir(fixtureDir, { recursive: true });
  const downloadDir = path.join(tmpDir, 'downloads');
  await fsp.mkdir(downloadDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const apiRequests = [];
  const steps = [];
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R2 修订复修本机回环] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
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
    try {
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: downloadDir,
        eventsEnabled: false,
      });
    } catch {
      // 旧版本浏览器回退到 Page.setDownloadBehavior
    }
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = withReloadWait((method, params) => cdp.send(method, params, sessionId));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('DOM.enable');
    try {
      await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    } catch {
      // 已在浏览器级设置
    }
    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知页面异常');
    });
    let fileChooserParams = null;
    cdp.on('Page.fileChooserOpened', (params, sid) => {
      if (sid === sessionId) fileChooserParams = params;
    });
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
      if (pathname.startsWith('/api/')) {
        apiRequests.push({ path: pathname, method: params.request.method || 'GET' });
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
    const moveMouse = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    };
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(20);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const pointOf = async (selector, label = selector) => {
      const hit = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'missing' };
        if (el.disabled) return { error: 'disabled' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || el.contains(target) || target.closest('button') === el)) };
      })()`);
      if (!hit || hit.error) throw new Error(`目标不可点击：${label} ${JSON.stringify(hit)}`);
      if (!hit.hit) throw new Error(`目标被遮挡：${label} ${JSON.stringify(hit)}`);
      return hit;
    };
    const clickSelector = async (selector, label = selector, settle = 220) => {
      const hit = await pointOf(selector, label);
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };
    const pointWithinTurn = async (turnIndex, selector, label) => {
      const scrolled = await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const turn = turns[${turnIndex}];
        const el = turn ? turn.querySelector(${JSON.stringify(selector)}) : null;
        const evidence = el?.closest("details[data-qa-hit-evidence]");
        if (evidence && !evidence.open) evidence.querySelector("summary").click();
        if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        return true;
      })()`);
      if (!scrolled) throw new Error(`回合内目标缺失：${label}`);
      await sleep(140);
      const hit = await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const turn = turns[${turnIndex}];
        const el = turn ? turn.querySelector(${JSON.stringify(selector)}) : null;
        if (!el) return { error: 'missing' };
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || el.contains(target) || target.closest('button') === el)) };
      })()`);
      if (!hit || hit.error) throw new Error(`回合内目标不可点击：${label} ${JSON.stringify(hit)}`);
      if (!hit.hit) throw new Error(`回合内目标被遮挡：${label} ${JSON.stringify(hit)}`);
      return hit;
    };
    const clickWithinTurn = async (turnIndex, selector, label, settle = 250) => {
      if (selector.startsWith('[data-qa-save-')) {
        await clickWithinTurn(turnIndex, '[data-qa-save]', '展开保存菜单', 120);
      }
      const hit = await pointWithinTurn(turnIndex, selector, label);
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };
    const clickImportButton = async () => {
      const p = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.left-panel [data-import]')).find(
          (el) => el.textContent.trim() === '添加资料',
        );
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, disabled: btn.disabled, hit: Boolean(target && (target === btn || btn.contains(target))) };
      })()`);
      assert(p && !p.disabled && p.hit, `未找到可点击的导入按钮：${JSON.stringify(p)}`);
      await mouseClick(p.x, p.y);
    };
    const importViaChooser = async (filePath) => {
      await send('Page.setInterceptFileChooserDialog', { enabled: true });
      fileChooserParams = null;
      await clickImportButton();
      const chooser = await waitFor('文件选择器', async () => fileChooserParams, 8000);
      assert(chooser && typeof chooser.backendNodeId === 'number', '文件选择器未返回输入节点');
      await send('DOM.setFileInputFiles', {
        files: [path.resolve(filePath)],
        backendNodeId: chooser.backendNodeId,
      });
      await send('Page.setInterceptFileChooserDialog', { enabled: false });
      await sleep(140);
    };
    const dragViaUi = async (filePath) => {
      const point = await evaluate(`(() => {
        const el = document.querySelector('.left-panel .doc-list') || document.querySelector('.left-panel');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + Math.min(r.height / 2, 180)),
        };
      })()`);
      assert(point, '未找到左栏拖入目标');
      const data = {
        items: [],
        files: [path.resolve(filePath)],
        dragOperationsMask: 1,
      };
      await send('Input.dispatchDragEvent', { type: 'dragEnter', x: point.x, y: point.y, data });
      await send('Input.dispatchDragEvent', { type: 'dragOver', x: point.x, y: point.y, data });
      await send('Input.dispatchDragEvent', { type: 'drop', x: point.x, y: point.y, data });
      await sleep(180);
    };
    const clearToast = async () => {
      await waitFor('提示消失', async () => !(await evaluate(`Boolean(document.querySelector('.toast'))`)), 4500, 100);
    };
    const clickTab = async (label) => {
      const okTab = await evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('.tabbar .tab')).find(
          (el) => (el.querySelector('.tab-main')?.textContent ?? '').trim() === ${JSON.stringify(label)},
        );
        if (!tab) return false;
        const btn = tab.querySelector('.tab-main');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(okTab, `未找到标签「${label}」`);
      await sleep(220);
    };
    const createBlankNotebook = async (name) => {
      const menuOpen = await evaluate(`Boolean(document.querySelector('.nb-pop'))`);
      if (!menuOpen) await clickSelector('.nb-trigger', '学习本切换');
      await waitFor('学习本弹层', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-pop'))`)), 5000, 80);
      await clickSelector('.nb-create-toggle', '新建空本');
      await waitFor('新建空本输入框', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-create-input'))`)), 4000, 80);
      const filled = await evaluate(`(() => {
        const el = document.querySelector('.nb-create-input');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(name)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(filled, '无法填写新学习本名称');
      await waitFor(
        '新建按钮可用',
        async () => await evaluate(`Boolean(document.querySelector('.nb-create-submit') && !document.querySelector('.nb-create-submit').disabled)`),
        4000,
        80,
      );
      await clickSelector('.nb-create-submit', '创建空本', 350);
      await waitFor(
        `切换到空本《${name}》`,
        async () =>
          (await evaluate(`(document.querySelector('.nb-current-name')?.textContent ?? '').trim()`)) === name,
        20000,
        120,
      );
      await waitFor(
        '空本无资料',
        async () =>
          (await evaluate(`document.querySelectorAll('.doc-row').length === 0 && (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').includes('已勾选 0 / 0 份')`)),
        10000,
        100,
      );
    };
    const switchNotebook = async (name) => {
      await clickSelector('.nb-trigger', '切换学习本');
      await waitFor('学习本弹层', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-pop .nb-row'))`)), 5000, 80);
      const rowId = await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.nb-pop .nb-row')).find(
          (el) => (el.querySelector('.nb-row-name')?.textContent ?? '').trim() === ${JSON.stringify(name)},
        );
        return row ? row.getAttribute('data-notebook-id') : null;
      })()`);
      assert(rowId, `学习本菜单缺少《${name}》`);
      await clickSelector(`.nb-row[data-notebook-id="${rowId}"] .nb-row-main`, `切换到《${name}》`, 400);
      await waitFor(
        `当前学习本为《${name}》`,
        async () =>
          (await evaluate(`(document.querySelector('.nb-current-name')?.textContent ?? '').trim()`)) === name,
        20000,
        120,
      );
      await sleep(250);
    };
    const readLeft = async () =>
      await evaluate(`(() => {
        const scope = (document.querySelector('.doc-scope')?.getAttribute('aria-label') ?? '').replace(/\\s+/g, ' ').trim();
        const match = scope.match(/已勾选\\s*(\\d+)\\s*\\/\\s*(\\d+)\\s*份\\s*·\\s*(\\d+)\\s*字/);
        return {
          scope,
          checked: match ? Number(match[1]) : -1,
          total: match ? Number(match[2]) : -1,
          chars: match ? Number(match[3]) : -1,
          docs: Array.from(document.querySelectorAll('.doc-row')).map((row) => ({
            id: row.querySelector('.doc-title')?.getAttribute('data-doc-id') || '',
            title: (row.querySelector('.doc-title')?.textContent ?? '').trim(),
            meta: (row.querySelector('.doc-meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            version: row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') || '',
            localRevision: row.getAttribute('data-doc-local-revision') === 'true',
            originSource: row.getAttribute('data-doc-origin-source') || '',
            checked: row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true',
          })),
        };
      })()`);
    const waitLeftDoc = async (expected, label) => {
      let last = null;
      try {
        await waitFor(
          label,
          async () => {
            last = await readLeft();
            return last.total === expected.total &&
              last.checked === expected.checked &&
              last.chars > 0 &&
              (await activeState(false)).chunks.length === expected.chunks &&
              last.docs.length === expected.total &&
              last.docs.every((d) => d.title === expected.title && d.version === String(expected.version) && d.checked === (expected.checked === expected.total && expected.total > 0));
          },
          15000,
          100,
        );
      } catch (err) {
        throw new Error(`${err.message}；期望=${JSON.stringify(expected)} 实际=${JSON.stringify(last)}`);
      }
      return await readLeft();
    };
    const activeState = async (wait = true) => {
      if (wait) await sleep(320);
      const state = await evaluate(READ_STATE);
      const nbId = state.activeId;
      return {
        notebookId: nbId,
        notebooks: state.notebooks,
        docs: state.docs.filter((d) => d.notebookId === nbId),
        chunks: state.chunks.filter((c) => c.notebookId === nbId),
        ws: state.workspaces.find((w) => w.notebookId === nbId) || null,
        all: state,
      };
    };
    const fillQa = async (value) => {
      const filled = await evaluate(`(() => {
        const el = document.querySelector('.qa-textarea');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      assert(filled, '未能填写提问输入框');
      await waitFor(
        '提问输入框同步',
        async () => (await evaluate(`document.querySelector('.qa-textarea')?.value`)) === value,
        4000,
        50,
      );
    };
    const askViaUi = async (question) => {
      await clickTab('问答');
      const before = await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`);
      await fillQa(question);
      await waitFor('提问按钮可用', async () => await evaluate(`Boolean(document.querySelector('.qa-send') && !document.querySelector('.qa-send').disabled)`), 4000, 50);
      await clickSelector('.qa-send', '提交问题', 160);
      await waitFor(
        `问答完成：${question}`,
        async () =>
          await evaluate(`(() => {
            const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
            return turns.length > ${before} && !document.querySelector('.qa-turn-pending');
          })()`),
        15000,
        100,
      );
      return await evaluate(`(() => {
        const turns = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)');
        const last = turns[turns.length - 1];
        return {
          count: turns.length,
          text: (last?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          hits: Array.from(last?.querySelectorAll('.hit-item') ?? []).map((item) => ({
            text: (item.querySelector('.hit-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            loc: (item.querySelector('.hit-loc')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
            stale: Boolean(item.querySelector('[data-hit-stale="true"]')),
          })),
        };
      })()`);
    };
    const turnSummary = async () =>
      await evaluate(`Array.from(document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')).map((turn) => ({
        text: (turn.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        stale: Array.from(turn.querySelectorAll('[data-hit-stale="true"]')).map((el) => el.textContent.trim()),
        hits: Array.from(turn.querySelectorAll('.hit-item')).map((item) => ({
          text: (item.querySelector('.hit-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          loc: (item.querySelector('.hit-loc')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          stale: Boolean(item.querySelector('[data-hit-stale="true"]')),
        })),
      }))`);
    const saveAnswerToNote = async (turnIndex) => {
      await clickWithinTurn(turnIndex, '[data-qa-save-note]', '存笔记', 260);
      await waitFor('笔记保存落盘', async () => {
        const st = await activeState(false);
        return Boolean(st.ws && st.ws.notes.some((n) => n.entries.some((e) => e.kind === 'generated')));
      }, 8000, 100);
    };
    const readNotes = async () =>
      await evaluate(`(() => ({
        panelText: (document.querySelector('.notes-tab, .tab-body')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        noteTexts: Array.from(document.querySelectorAll('.note-entry-text')).map((el) => (el.textContent ?? '').replace(/\\s+/g, ' ').trim()),
        sourceLinks: Array.from(document.querySelectorAll('.note-source-link')).map((el) => ({
          text: (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          title: el.getAttribute('title') || '',
        })),
      }))()`);
    const unfoldSources = async () => {
      if (await evaluate("!!document.querySelector('[data-note-sources][aria-expanded=false]')")) {
        await clickSelector('[data-note-sources]', '展开笔记出处', 140);
      }
      await waitFor('笔记出处可见',async()=>evaluate("!!document.querySelector('.note-source-link')?.getClientRects().length"));
    };
    const clickNoteSource = async () => {
      await unfoldSources();
      await clickSelector('.note-source-link', '笔记原出处', 300);
    };
    const readArchive = async () =>
      await evaluate(`(() => {
        const root = document.querySelector('.archive-reader');
        if (!root) return null;
        return {
          text: (root.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          prev: root.querySelector('[data-archive-prev="true"]')?.textContent?.trim() || '',
          message: root.querySelector('.archive-reader-message')?.textContent?.trim() || '',
          quote: root.querySelector('.archive-reader-quote')?.textContent?.trim() || '',
          marked: root.querySelector('.archive-reader-mark')?.textContent?.trim() || '',
          full: (root.querySelector('.archive-reader-text')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        };
      })()`);
    const readReader = async () =>
      await evaluate(`(() => {
        const root = document.querySelector('.reader');
        if (!root) return null;
        return {
          text: (root.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          revisionNo: root.getAttribute('data-revision-no') || '',
          revisionId: root.getAttribute('data-revision-id') || '',
          title: (root.querySelector('.reader-title')?.textContent ?? '').trim(),
          version: (root.querySelector('.reader-version')?.textContent ?? '').trim(),
        };
      })()`);
    const backToList = async () => {
      await clickSelector('.reader-head .btn', '返回资料列表', 260);
      await waitFor('回到资料列表', async () => await evaluate(`!document.querySelector('.archive-reader') && !document.querySelector('.reader') && Boolean(document.querySelector('.left-panel .doc-list'))`), 5000, 80);
    };
    const hoverOldCitation = async (turnIndex) => {
      await moveMouse(4, 4);
      await sleep(60);
      const pt = await pointWithinTurn(turnIndex, '.hit-item .cite', `第 ${turnIndex + 1} 条回答角标`);
      await moveMouse(pt.x, pt.y);
      await waitFor('引用角标预览出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.cite-preview'))`)), 3000, 40);
      const preview = await evaluate(`(() => {
        const el = document.querySelector('.cite-preview');
        if (!el) return null;
        return {
          mode: el.getAttribute('data-cite-mode') || '',
          canJump: el.getAttribute('data-cite-can-jump') || '',
          text: (el.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          hint: (el.querySelector('.cite-preview-hint')?.textContent ?? '').trim(),
          status: (el.querySelector('.cite-preview-status')?.textContent ?? '').trim(),
        };
      })()`);
      return { pt, preview };
    };
    const waitArchivePrev = async (expectedNumber, oldNumber, label) => {
      await waitFor(label, async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
      const archive = await readArchive();
      assert(archive, `${label}：未找到旧版阅读器`);
      assert(archive.text.includes('青帆容量'), `${label}：旧版阅读器来源标题不对（${archive.text.slice(0, 120)}）`);
      assert(archive.text.includes(`v${expectedNumber}`), `${label}：未明示原出处版本 v${expectedNumber}（${archive.text.slice(0, 160)}）`);
      assert(archive.prev.includes(`上一版本 v${expectedNumber}`), `${label}：缺少上一版本标识（${archive.prev}）`);
      assert(archive.full.includes(oldNumber), `${label}：旧版正文未读到原值 ${oldNumber}（${archive.full}）`);
      assert(!archive.full.includes(String(oldNumber) === '731' ? '842' : '254'), `${label}：旧版正文误串入新版数值（${archive.full}）`);
      return archive;
    };
    const waitLiveReaderV2 = async (newNumber, label) => {
      await waitFor(label, async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
      const reader = await readReader();
      assert(reader, `${label}：未找到新版原文阅读器`);
      assert(reader.revisionNo === '2' && reader.version.includes('v2'), `${label}：阅读器未显示 v2（${JSON.stringify(reader)}）`);
      assert(reader.text.includes(newNumber), `${label}：新版阅读器未读到新值 ${newNumber}`);
      assert(!reader.text.includes(newNumber === '842' ? '731' : '918'), `${label}：新版阅读器仍残留旧值`);
      return reader;
    };
    const createDemoNotebook = async (label) => {
      const before = await activeState(false);
      const beforeIds = new Set(before.notebooks.map((item) => item.id));
      const menuOpen = await evaluate(`Boolean(document.querySelector('.nb-pop'))`);
      if (!menuOpen) await clickSelector('.nb-trigger', '学习本切换');
      await waitFor('学习本弹层', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-pop'))`)), 5000, 80);
      await clickSelector('[data-create-demo-notebook="true"]', `新建干净示例本（${label}）`, 380);
      const newBook = await waitFor(
        `示例本《${label}》创建并切换`,
        async () => {
          const state = await activeState(false);
          const created = state.notebooks.find((item) => !beforeIds.has(item.id));
          return created && state.notebookId === created.id ? created : null;
        },
        30000,
        150,
      );
      await waitFor('示例本 4 份演示资料加载', async () => (await evaluate(`document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length`)) === 4, 20000, 100);
      return newBook;
    };
    const openReadonlyTab = async () => {
      const already = await evaluate(`Boolean(document.querySelector('[data-readonly-page-root]'))`);
      if (already) return;
      await clickSelector('[data-top-more]', '打开更多选项', 160);
      await clickSelector('.top-menu [data-open-backup]', '从更多选项打开备份', 180);
      await waitFor('备份页只读入口', async () => Boolean(await evaluate(`Boolean(document.querySelector('[data-open-readonly="true"]'))`)), 4000, 80);
      await clickSelector('[data-open-readonly="true"]', '打开受控只读副本', 280);
      await waitFor('只读副本页打开', async () => Boolean(await evaluate(`Boolean(document.querySelector('[data-readonly-page-root]'))`)), 8000, 100);
    };
    const readReadonlyState = async () =>
      await evaluate(`(() => {
        const rows = (selector, attr) => Array.from(document.querySelectorAll(selector)).map((el) => {
          const input = el.querySelector('input[type="checkbox"]');
          return {
            key: el.getAttribute(attr) || '',
            checked: Boolean(input && input.checked),
            disabled: Boolean(input && input.disabled),
            text: (el.textContent || '').replace(/\\s+/g, ' ').trim(),
          };
        });
        const previewEl = document.querySelector('[data-readonly-preview]');
        const root = document.querySelector('[data-readonly-page-root]');
        return {
          hasPage: Boolean(root),
          sources: rows('[data-readonly-source]', 'data-readonly-source'),
          artifacts: rows('[data-readonly-artifact]', 'data-readonly-artifact'),
          hasPreview: Boolean(previewEl),
          canBuild: previewEl ? previewEl.getAttribute('data-readonly-can-build') || '' : '',
          hasGenerate: Boolean(document.querySelector('[data-readonly-generate]')),
          previewText: previewEl ? (previewEl.textContent || '').replace(/\\s+/g, ' ').trim() : '',
          warnings: (document.querySelector('[data-readonly-warnings]')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          excludedText: (document.querySelector('[data-readonly-excluded]')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          stale: (document.querySelector('[data-readonly-stale="true"]')?.textContent || '').trim(),
          error: (document.querySelector('[data-readonly-error="true"]')?.textContent || '').trim(),
          resultText: (document.querySelector('[data-readonly-result]')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          pageText: root ? (root.textContent || '').replace(/\\s+/g, ' ').trim() : '',
        };
      })()`);
    const waitNewDownload = async (beforeSet, predicate, label, timeout = 12000) =>
      waitFor(
        label,
        async () => {
          const names = fs
            .readdirSync(downloadDir)
            .filter((name) => !name.endsWith('.crdownload') && !beforeSet.has(name) && predicate(name));
          if (names.length === 0) return null;
          const full = path.join(downloadDir, names[0]);
          return fs.statSync(full).size > 0 ? { name: names[0], full } : null;
        },
        timeout,
        120,
      );
    const readOfflineHtml = async (html, label) => {
      const b64 = Buffer.from(html, 'utf8').toString('base64');
      const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const offSession = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
      const sendOff = (method, params) => cdp.send(method, params, offSession);
      try {
        await sendOff('Page.enable');
        await sendOff('Runtime.enable');
        await sendOff('Network.enable');
        await sendOff('Network.emulateNetworkConditions', {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        });
        await sendOff('Page.navigate', { url: `data:text/html;base64,${b64}` });
        const evaluateOff = async (expression) => {
          const res = await sendOff('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (res.exceptionDetails) throw new Error(`${label} 离线页求值失败：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
          return res.result?.value;
        };
        await waitFor(`${label} 离线 HTML 渲染`, async () => await evaluateOff(`Boolean(document.querySelector('[data-readonly-pack]'))`), 8000, 100);
        return await evaluateOff(`(() => ({
          title: document.title,
          scripts: document.scripts.length,
          links: document.querySelectorAll('link').length,
          resources: performance.getEntriesByType('resource').length,
          text: document.body.innerText || '',
          hasPack: Boolean(document.querySelector('[data-readonly-pack]')),
        }))()`);
      } finally {
        await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
        await evaluate('window.focus()').catch(() => {});
      }
    };
    const waitRevisionDialog = async (mustInclude, label) => {
      await waitFor(`${label}差异确认层出现`, async () => Boolean(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 10000, 80);
      const dialog = await evaluate(`(() => {
        const root = document.querySelector('.import-revision');
        if (!root) return null;
        return {
          text: (root.textContent || '').replace(/\\s+/g, ' ').trim(),
          oldText: Array.from(root.querySelectorAll('[data-import-diff="true"] [data-diff-side="old"]')).map((el) => (el.textContent || '').trim()).join(' ').replace(/\\s+/g, ' '),
          newText: Array.from(root.querySelectorAll('[data-import-diff="true"] [data-diff-side="new"]')).map((el) => (el.textContent || '').trim()).join(' ').replace(/\\s+/g, ' '),
          confirmDisabled: Boolean(root.querySelector('.import-conflict-confirm')?.disabled),
        };
      })()`);
      assert(dialog, `${label} 差异确认层内容为空`);
      for (const marker of mustInclude) {
        assert(dialog.text.includes(marker), `${label} 差异确认层缺少 ${marker}：${dialog.text.slice(0, 240)}`);
      }
      assert(dialog.oldText && dialog.newText, `${label} 差异预览旧/新侧为空`);
      assert(!dialog.confirmDisabled, `${label} 差异确认按钮不可用`);
      return dialog;
    };
    const confirmRevisionUpdate = async (expectedVersion, label, expectedTitle = '') => {
      await clickSelector('.import-conflict-confirm', `${label} 确认更新`, 320);
      await waitFor(`${label} 差异确认层关闭`, async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 6000, 80);
      await waitFor(
        `${label} 更新提示`,
        async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`))).includes('已更新'),
        8000,
        80,
      );
      await waitFor(
        `${label} 版本号到 v${expectedVersion}`,
        async () =>
          await evaluate(`(() => {
            const matchTitle = ${JSON.stringify(expectedTitle)};
            return Array.from(document.querySelectorAll('.doc-row')).some((row) => {
              const title = (row.querySelector('.doc-title')?.textContent ?? '').trim();
              return (!matchTitle || title === matchTitle) &&
                row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === ${JSON.stringify(String(expectedVersion))};
            });
          })()`),
        8000,
        100,
      );
      return await activeState();
    };
    const waitArchiveFor = async (label, { title, version, includes, excludes = [] }) => {
      await waitFor(`${label} 归档阅读器出现`, async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 8000, 80);
      const archive = await readArchive();
      assert(archive, `${label}：未找到旧版阅读器`);
      assert(archive.text.includes(title), `${label}：旧版阅读器标题不对（${archive.text.slice(0, 140)}）`);
      assert(archive.prev.includes(`上一版本 v${version}`), `${label}：未明示上一版本 v${version}（${archive.prev}）`);
      for (const text of includes) {
        assert(archive.full.includes(text), `${label}：旧版正文缺少 ${text}（${archive.full.slice(0, 200)}）`);
      }
      for (const text of excludes) {
        assert(!archive.full.includes(text), `${label}：旧版正文误串入 ${text}（${archive.full.slice(0, 200)}）`);
      }
      return archive;
    };
    const clickFreqTrace = async (turnIndex, label) => {
      const key = await evaluate(`(() => {
        const turn = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')[${turnIndex}];
        const btn = Array.from(turn?.querySelectorAll('[data-fd-trace]') ?? []).find((item) => !item.classList.contains('is-zero'));
        return btn ? btn.getAttribute('data-fd-trace') : null;
      })()`);
      assert(key, `${label}：未找到非零频数追溯按钮`);
      await evaluate(`(() => {
        const turn = document.querySelectorAll('.qa-turn:not(.qa-turn-pending)')[${turnIndex}];
        const details = turn?.querySelector('.freq-deduce details[data-fd-details]');
        if (details) details.open = true;
        return true;
      })()`);
      await sleep(80);
      await clickWithinTurn(turnIndex, `[data-fd-trace="${key}"]`, label, 300);
    };
    const clickNoteSourceVersion = async (version, label) => {
      await unfoldSources();
      const needle = ` v${version}`;
      const result = await evaluate(`(() => {
        const links = Array.from(document.querySelectorAll('.note-source-link'));
        const target = links.find((el) => ((el.textContent ?? '').replace(/\\s+/g, ' ')).includes(${JSON.stringify(needle)}));
        if (!target) return { ok: false, links: links.map((el) => (el.textContent ?? '').trim()) };
        target.click();
        return { ok: true };
      })()`);
      assert(result.ok, `${label}：未找到指向 v${version} 的笔记原出处链接 ${JSON.stringify(result.links)}`);
      await sleep(300);
    };
    const readLegacyRaw = async (notebookId, docId) =>
      await evaluate(`(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('xunye-db');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const getOne = (store, key) => new Promise((resolve, reject) => {
          const tx = db.transaction(store, 'readonly');
          const r = tx.objectStore(store).get(key);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const doc = await getOne('nb_docs', [${JSON.stringify(notebookId)}, ${JSON.stringify(docId)}]);
        const wsRec = await getOne('nb_workspaces', ${JSON.stringify(notebookId)});
        db.close();
        return { doc: doc || null, ws: wsRec ? wsRec.workspace : null };
      })()`);
    const writeLegacyRaw = async (notebookId, doc, workspace) =>
      await evaluate(`(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open('xunye-db');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['nb_docs', 'nb_workspaces'], 'readwrite');
          tx.objectStore('nb_docs').put(${JSON.stringify(doc)});
          tx.objectStore('nb_workspaces').put({
            notebookId: ${JSON.stringify(notebookId)},
            workspace: ${JSON.stringify(workspace)},
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
        db.close();
        return true;
      })()`);
    const waitDialogDiff = async (oldNumber, newNumber) => {
      await waitFor('同名改数差异确认层出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 10000, 80);
      const dialog = await evaluate(`(() => {
        const root = document.querySelector('.import-revision');
        if (!root) return null;
        return {
          text: (root.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          oldSegs: Array.from(root.querySelectorAll('[data-import-diff="true"] [data-diff-side="old"] [data-diff-seg]')).map((el) => (el.textContent ?? '').trim()),
          newSegs: Array.from(root.querySelectorAll('[data-import-diff="true"] [data-diff-side="new"] [data-diff-seg]')).map((el) => (el.textContent ?? '').trim()),
          summary: (root.querySelector('[data-import-diff-summary]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          oldRow: (root.querySelector('[data-import-diff="true"] [data-diff-side="old"] [data-diff-seg="removed"]')?.closest('.import-diff-row')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          newRow: (root.querySelector('[data-import-diff="true"] [data-diff-side="new"] [data-diff-seg="added"]')?.closest('.import-diff-row')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          confirmDisabled: Boolean(root.querySelector('.import-conflict-confirm')?.disabled),
        };
      })()`);
      assert(dialog, '差异确认层内容为空');
      assert(dialog.oldSegs.join('|').includes(oldNumber), `差异预览未标出原值 ${oldNumber}：${JSON.stringify(dialog)}`);
      assert(dialog.newSegs.join('|').includes(newNumber), `差异预览未标出新值 ${newNumber}：${JSON.stringify(dialog)}`);
      assert(dialog.oldRow.includes(oldNumber) && dialog.newRow.includes(newNumber), `差异预览旧/新行不完整：${JSON.stringify(dialog)}`);
      assert(!dialog.confirmDisabled, '差异确认层确认按钮不可用');
      return dialog;
    };

    // 自创临时文件：第一组 731 → 842（原题样例）；第二组 918 → 254（换数字并交换大小次序）
    const fixtures = {};
    const writeFixture = async (key, relPath, content) => {
      const full = path.join(fixtureDir, relPath);
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, content, 'utf8');
      fixtures[key] = full;
    };
    const aV1Text = '青帆容量记录中，七号瓶的净装量是 731 毫升。这个记录使用甲组的蓝色瓶签。';
    const aV2Text = '青帆容量记录中，七号瓶的净装量是 842 毫升。这个记录使用甲组的蓝色瓶签。';
    const bV1Text = '青帆容量记录中，七号瓶的净装量是 918 毫升。这个记录使用丙组的绿色瓶签。';
    const bV2Text = '青帆容量记录中，七号瓶的净装量是 254 毫升。这个记录使用丙组的绿色瓶签。';
    await writeFixture('aV1', path.join('a-v1', '青帆容量.txt'), aV1Text);
    await writeFixture('aV2', path.join('a-v2', '青帆容量.txt'), aV2Text);
    await writeFixture('aRenamed', path.join('a-renamed', '青帆容量-副本.txt'), aV1Text);
    await writeFixture('bV1', path.join('b-v1', '青帆容量.txt'), bV1Text);
    await writeFixture('bV2', path.join('b-v2', '青帆容量.txt'), bV2Text);
    await writeFixture('bRenamed', path.join('b-renamed', '青帆容量-副本.txt'), bV1Text);
    const question = '青帆容量记录中，七号瓶的净装量是多少毫升？';

    // 归属复修夹具：同名更新演示资料、取消更新、发现区候选、四次改数文本与 CSV
    const attrMarker = '本地覆写标记·赤岚柒号·不许公开';
    const attrText = `# 筛查规则复盘笔记\n\n${attrMarker}。这是自创隔离更新正文，只用于修订归属复验。`;
    const cancelMarker = '取消标记·白塔叁号·不得落库';
    const cancelText = `错题复盘三步法\n\n${cancelMarker}。若取消更新，本段文字不得写入本册。`;
    const discoveryMarker = '发现区本地覆写标记·青岚玖号·不许公开';
    const discoveryTitle = '工艺复核记录：抽检阈值与召回口径';
    const discoveryText = `${discoveryTitle}\n\n${discoveryMarker}。这是自创本地候选同名更新正文。`;
    const legacyMarker = '旧版同名更新遗留正文·可疑标记·霜砾肆号·不得当选';
    const gText = (n) => `青岚校准记录中，七号瓶的净装量是 ${n} 毫升。这个记录使用甲组的蓝色瓶签。`;
    const gQuestion = '青岚校准记录中，七号瓶的净装量是多少毫升？';
    const g2Text = (n) => `白榆复核记录中，五号罐的余量是 ${n} 克。这个记录使用乙组的黄色标签。`;
    const g2Question = '白榆复核记录中，五号罐的余量是多少克？';
    const csvText = (n) =>
      ['编号,批次,风险分,真实问题,规则提醒', `${n},甲,3,是,是`, '2,甲,1,否,否', '3,乙,4,是,是', '4,乙,2,否,否'].join('\n');
    const csvQuestion = '抽检校准表中，风险分阈值设为 3 时命中多少条？';
    await writeFixture('attrUpdate', path.join('attr-update', '筛查规则复盘笔记.md'), attrText);
    await writeFixture('cancelUpdate', path.join('cancel-update', '错题复盘三步法.txt'), cancelText);
    await writeFixture('discoveryUpdate', path.join('disc-update', `${discoveryTitle}.md`), discoveryText);
    for (const n of [406, 781, 652]) {
      await writeFixture(`g${n}`, path.join(`g-${n}`, '青岚校准.txt'), gText(n));
    }
    for (const n of [310, 880, 415, 597]) {
      await writeFixture(`g2${n}`, path.join(`g2-${n}`, '白榆复核.txt'), g2Text(n));
    }
    for (const n of [406, 781, 652]) {
      await writeFixture(`h${n}`, path.join(`h-${n}`, '抽检校准表.csv'), csvText(n));
    }
    const legacyTxtText = (n) =>
      `青岚旧档记录中，七号瓶的净装量是 ${n} 毫升。这个记录使用甲组的蓝色瓶签。`;
    const legacyTxtQuestion = '青岚旧档记录中，七号瓶的净装量是多少毫升？';
    const legacyCsvText = (n) =>
      ['编号,批次,风险分,真实问题,规则提醒', `${n},甲,3,是,是`, '2,甲,1,否,否', '3,乙,4,是,是', '4,乙,2,否,否'].join('\n');
    const legacyCsvQuestion = '抽检旧档表中，风险分阈值设为 3 时命中多少条？';
    await writeFixture('legacyTxt406', path.join('legacy-txt-406', '青岚旧档.txt'), legacyTxtText(406));
    await writeFixture('legacyTxt652', path.join('legacy-txt-652', '青岚旧档.txt'), legacyTxtText(652));
    await writeFixture('legacyCsv406', path.join('legacy-csv-406', '抽检旧档表.csv'), legacyCsvText(406));
    await writeFixture('legacyCsv652', path.join('legacy-csv-652', '抽检旧档表.csv'), legacyCsvText(652));

    await send('Page.navigate', { url: `${server.baseUrl}/` });
    await waitFor(
      '首次打开加载演示资料',
      async () => (await evaluate(`document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length`)) === 4,
      20000,
      100,
    );

    // ===== 学习本 A：文件选择路径 =====
    const notebookA = 'R2修订本A-文件选择';
    const notebookB = 'R2修订本B-拖入';
    await createBlankNotebook(notebookA);
    ok('新建空白测试本 A 就绪');

    await importViaChooser(fixtures.aV1);
    const leftA1 = await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 1 }, 'A 首次导入 v1 完成');
    const aState1 = await activeState();
    assert(aState1.docs.length === 1 && aState1.docs[0].revisionNo === 1, 'A 首次导入版本号不为 v1');
    assert(aState1.docs[0].readerText.includes('731') && !aState1.docs[0].readerText.includes('842'), 'A v1 正文不对');
    assert(aState1.chunks.length === 1 && aState1.chunks[0].text.includes('731'), 'A v1 检索块不对');
    const aDocId = aState1.docs[0].id;
    const aRev1 = aState1.docs[0].revisionId;
    assert(aRev1 && aState1.ws && aState1.ws.checkedDocIds.length === 1 && aState1.ws.checkedDocIds[0] === aDocId, 'A v1 勾选或修订号异常');
    assert(leftA1.scope.includes('已勾选 1 / 1 份'), `A 导入后范围提示异常：${leftA1.scope}`);
    ok('A 文件选择首次导入《青帆容量》为 v1，正文 731 且自动勾选', `docId=${aDocId}`);

    // 原样重导（同文件同内容）：本册去重，不新增来源/索引
    await importViaChooser(fixtures.aV1);
    await waitFor('原样重导提示未重复导入', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('未重复导入')), 6000, 80);
    await sleep(200);
    const leftA2 = await readLeft();
    const aState2 = await activeState();
    assert(leftA2.total === 1 && leftA2.checked === 1 && leftA2.docs[0].version === '1', `原样重导后列表异常：${JSON.stringify(leftA2)}`);
    assert(aState2.docs.length === 1 && aState2.chunks.length === 1 && aState2.docs[0].id === aDocId, '原样重导不应新增来源或索引块');
    assert(!(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), '原样重导不应弹差异确认');
    ok('A 文件选择原样重导按本册内容去重，来源与检索条目均未增加');
    await clearToast();

    // 改名同内容：仍去重
    await importViaChooser(fixtures.aRenamed);
    await waitFor('改名同内容提示未重复导入', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('未重复导入')), 6000, 80);
    await sleep(200);
    const leftA3 = await readLeft();
    const aState3 = await activeState();
    assert(leftA3.total === 1 && leftA3.docs[0].title === '青帆容量' && leftA3.chars === leftA1.chars && aState3.chunks.length === 1, `改名同内容后列表异常：${JSON.stringify(leftA3)}`);
    assert(aState3.docs.length === 1 && aState3.chunks.length === 1, '改名同内容不应建立第二条来源或检索条目');
    ok('A 文件选择改名同内容按内容去重，未把副本建成新来源');
    await clearToast();

    // 提问并保存原答笔记
    const aTurn1 = await askViaUi(question);
    assert(aTurn1.count === 1 && aTurn1.text.includes('731') && aTurn1.text.includes('AI 暂时没连上，先看原文里最相关的几句'), 'A 首问未返回 731 本地原文结果');
    assert(aTurn1.hits.length >= 1 && aTurn1.hits[0].text.includes('731') && !aTurn1.text.includes('842'), `A 首问命中不对：${JSON.stringify(aTurn1.hits)}`);
    await saveAnswerToNote(0);
    await clickTab('笔记');
    const aNotes1 = await readNotes();
    assert(aNotes1.noteTexts.some((t) => t.includes('731') && !t.includes('842')), `A 原笔记未保留 731：${JSON.stringify(aNotes1.noteTexts)}`);
    assert(aNotes1.sourceLinks.length >= 1 && aNotes1.sourceLinks.every((l) => l.text.includes('v1')), `A 原笔记出处未记录 v1：${JSON.stringify(aNotes1.sourceLinks)}`);
    // 更新前先回读原笔记出处，确认指向当前 v1 原文 731
    await clickNoteSource();
    await waitFor('原笔记出处打开原文', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const aNotesReader1 = await readReader();
    assert(aNotesReader1 && aNotesReader1.revisionNo === '1' && aNotesReader1.text.includes('731'), 'A 更新前笔记出处未读到 v1 原文 731');
    await backToList();
    await clickTab('问答');
    ok('A 首问只答 731（本地原文），原答笔记与出处已保存为 v1');

    // 同名改数 731→842：先显示差异，取消不改记录
    await importViaChooser(fixtures.aV2);
    const aDiff = await waitDialogDiff('731', '842');
    assert(aDiff.text.includes('青帆容量') && aDiff.text.includes('v1') && aDiff.text.includes('v2'), 'A 差异确认层缺少来源/版本说明');
    const aStateDuringDialog = await activeState();
    assert(aStateDuringDialog.docs.length === 1 && aStateDuringDialog.docs[0].readerText.includes('731'), '弹出差异确认时不应预写新内容');
    assert(!aStateDuringDialog.ws.sourceArchive.some((a) => a.reason === 'source_revision_update'), '弹出差异确认时不应预写修订归档');
    await clickSelector('.import-conflict-cancel', '取消更新', 320);
    await waitFor('取消后确认层关闭', async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 4000, 80);
    await waitFor('取消更新提示', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('已取消更新')), 4000, 80);
    const leftACancel = await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 1 }, '取消后仍为 v1');
    const aStateCancel = await activeState();
    assert(aStateCancel.docs.length === 1 && aStateCancel.docs[0].id === aDocId && aStateCancel.docs[0].revisionNo === 1, '取消更新改动了来源记录');
    assert(aStateCancel.docs[0].readerText.includes('731') && aStateCancel.chunks.length === 1 && aStateCancel.chunks[0].text.includes('731'), '取消更新改动了正文或检索块');
    assert(aStateCancel.ws.sourceArchive.length === aStateDuringDialog.ws.sourceArchive.length && !aStateCancel.ws.sourceArchive.some((a) => a.reason === 'source_revision_update'), '取消更新不应产生修订归档或改动既有归档');
    assert(aStateCancel.ws.qaTurns.length === 1 && aStateCancel.ws.qaTurns[0].hits.some((h) => h.text.includes('731')), '取消更新改动了旧答');
    assert(aStateCancel.ws.notes.some((n) => n.entries.some((e) => e.text.includes('731'))), '取消更新改动了旧笔记');
    ok('A 同名改数先弹差异（731→842），取消后来源、索引、旧答与笔记均未改动');
    await clearToast();

    // 再次导入同文件并确认更新为 v2
    await importViaChooser(fixtures.aV2);
    await waitDialogDiff('731', '842');
    await clickSelector('.import-conflict-confirm', '确认更新为 v2', 420);
    await waitFor('确认后确认层关闭', async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 6000, 80);
    await waitFor('确认更新提示', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('已更新')), 5000, 80);
    const leftAUpdated = await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 2 }, '更新后列表为同一来源 v2');
    const aStateUpdated = await activeState();
    assert(aStateUpdated.docs.length === 1 && aStateUpdated.docs[0].id === aDocId, '确认更新后未保持同一来源 id');
    assert(aStateUpdated.docs[0].revisionNo === 2 && aStateUpdated.docs[0].revisionId !== aRev1, '确认更新后未追加 v2 修订');
    assert(aStateUpdated.docs[0].readerText.includes('842') && !aStateUpdated.docs[0].readerText.includes('731'), '确认更新后当前正文未替换为 842');
    assert(aStateUpdated.chunks.length === 1 && aStateUpdated.chunks[0].docId === aDocId && aStateUpdated.chunks[0].text.includes('842') && !aStateUpdated.chunks[0].text.includes('731'), '确认更新后检索块未切到最新版');
    const aRevArchives = aStateUpdated.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update');
    assert(aRevArchives.length === 1, `确认更新后应保留 1 条 v1 修订历史：${JSON.stringify(aStateUpdated.ws.sourceArchive)}`);
    const aArchive1 = aRevArchives[0];
    assert(aArchive1.sourceId === aDocId && aArchive1.revisionNo === 1 && aArchive1.readerText.includes('731') && !aArchive1.readerText.includes('842') && aArchive1.reason === 'source_revision_update', 'v1 历史归档内容或原因不对');
    assert(aStateUpdated.ws.checkedDocIds.length === 1 && aStateUpdated.ws.checkedDocIds[0] === aDocId, '更新后勾选状态被意外改动');
    assert(leftAUpdated.docs[0].meta.includes('v2'), '左侧列表未显示 v2');
    ok('A 确认更新后同一来源保留 v1 历史并追加 v2，检索块只留最新版 842');

    // 新问只读最新版
    const aTurn2 = await askViaUi(question);
    assert(aTurn2.count === 2, 'A 第二问回合数不对');
    assert(aTurn2.text.includes('842') && !aTurn2.text.includes('731'), `A 新问不应再取旧值 731：${aTurn2.text.slice(0, 300)}`);
    assert(aTurn2.hits.length >= 1 && aTurn2.hits[0].text.includes('842') && aTurn2.hits[0].stale === false, 'A 新问命中未指向最新版');
    const aTurns = await turnSummary();
    assert(aTurns.length === 2, 'A 旧答应保留，不能只剩新答');
    assert(aTurns[0].text.includes('731') && !aTurns[0].text.includes('842'), 'A 旧答内容被改写');
    assert(aTurns[0].hits.every((h) => h.stale) && aTurns[0].text.includes('这份资料更新过，这里是旧版原文'), 'A 旧答未明示来自上一版本');
    assert(aTurns[1].text.includes('842') && !aTurns[1].text.includes('731') && aTurns[1].hits.every((h) => !h.stale), 'A 新答状态异常');
    ok('A 新问只读当前勾选来源最新版 842；旧答原文 731 保留并明示来自上一版本');

    // 旧答角标预览与回跳上一版本；旧答“在原文中查看”也回原修订
    const aOldHover = await hoverOldCitation(0);
    assert(aOldHover.preview && aOldHover.preview.mode === 'archived' && aOldHover.preview.canJump === 'true', `A 旧答角标未识别为上一版本归档：${JSON.stringify(aOldHover.preview)}`);
    assert(aOldHover.preview.text.includes('731') && aOldHover.preview.text.includes('v1'), 'A 旧答角标预览未显示 v1 与 731');
    assert(aOldHover.preview.text.includes('上一版本') && aOldHover.preview.hint.includes('上一版本'), `A 旧答角标未明示上一版本：${aOldHover.preview.text}`);
    await mouseClick(aOldHover.pt.x, aOldHover.pt.y);
    await sleep(320);
    await waitArchivePrev(1, '731', '旧答角标点击回读上一版本');
    await backToList();
    await clickWithinTurn(0, '.hit-item .btn-link', '旧答在原文中查看', 320);
    await waitArchivePrev(1, '731', '旧答在原文中查看回读上一版本');
    await backToList();
    // 新答“在原文中查看”打开当前 v2 原文
    await clickWithinTurn(1, '.hit-item .btn-link', '新答在原文中查看', 320);
    await waitLiveReaderV2('842', '新答在原文中查看打开 v2 原文');
    await backToList();
    ok('A 旧答角标与“在原文中查看”均回读保留的上一版本 v1（731），新答跳当前 v2（842）');

    // 旧笔记按原修订回读上一版本
    await clickTab('笔记');
    const aNotes2 = await readNotes();
    assert(aNotes2.noteTexts.some((t) => t.includes('731') && !t.includes('842')), 'A 更新后旧笔记正文被改写');
    assert(aNotes2.sourceLinks.length >= 1 && aNotes2.sourceLinks.every((l) => l.text.includes('v1')), 'A 更新后旧笔记出处版本被改写');
    await clickNoteSource();
    await waitArchivePrev(1, '731', '旧笔记原出处回读上一版本');
    await backToList();
    await clickTab('问答');
    ok('A 旧笔记仍读原值 731，点原出处按 v1 原修订回读并明示上一版本');

    // 刷新后持久化：旧答/旧笔记/旧版归档/新问结果均保留
    await sleep(450);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'A 刷新后恢复到同一学习本与 v2 资料',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const row = document.querySelector('.doc-row');
          return name === ${JSON.stringify(notebookA)} && Boolean(row) &&
            (row.querySelector('.doc-title')?.textContent ?? '').trim() === '青帆容量' &&
            row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === '2' &&
            row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true';
        })()`),
      20000,
      120,
    );
    await waitFor('刷新后问答回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 2, 12000, 100);
    const aAfterReloadTurns = await turnSummary();
    assert(aAfterReloadTurns[0].text.includes('731') && aAfterReloadTurns[1].text.includes('842') && !aAfterReloadTurns[1].text.includes('731'), 'A 刷新后旧答/新答内容异常');
    await clickTab('笔记');
    const aNotesAfterReload = await readNotes();
    assert(aNotesAfterReload.noteTexts.some((t) => t.includes('731') && !t.includes('842')), 'A 刷新后旧笔记未保留 731');
    await clickNoteSource();
    await waitArchivePrev(1, '731', '刷新后旧笔记仍回读上一版本 v1');
    await backToList();
    await clickTab('问答');
    const aHoverReload = await hoverOldCitation(0);
    assert(aHoverReload.preview && aHoverReload.preview.mode === 'archived' && aHoverReload.preview.text.includes('v1') && aHoverReload.preview.text.includes('731'), 'A 刷新后旧答角标未保留上一版本归档回读');
    await moveMouse(4, 4);
    const aStateReload = await activeState();
    assert(aStateReload.docs.length === 1 && aStateReload.docs[0].revisionNo === 2 && aStateReload.chunks.length === 1 && aStateReload.chunks[0].text.includes('842'), 'A 刷新后持久化数据异常');
    assert(aStateReload.ws.sourceArchive.some((a) => a.reason === 'source_revision_update' && a.readerText.includes('731')), 'A 刷新后 v1 修订归档丢失');
    ok('A 刷新后同一来源 v2、旧答 731、旧笔记与 v1 归档回读全部保留');

    // ===== 学习本 B：拖入路径 + 跨本隔离 + 换数字/交换大小次序 918 → 254 =====
    await createBlankNotebook(notebookB);
    ok('新建空白测试本 B 就绪（与 A 同名文件跨本独立）');

    await dragViaUi(fixtures.bV1);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 1 }, 'B 拖入首次导入 v1 完成');
    const bState1 = await activeState();
    assert(bState1.docs.length === 1 && bState1.docs[0].revisionNo === 1 && bState1.docs[0].readerText.includes('918'), 'B 拖入 v1 正文不对');
    assert(bState1.docs[0].id !== aDocId, '跨本导入不应复用 A 的来源 id');
    assert(bState1.chunks.length === 1 && bState1.chunks[0].text.includes('918'), 'B v1 检索块不对');
    // 跨本隔离：A 的本仍只有 v2 842，未被 B 的同名导入影响
    const aStateStill = await evaluate(READ_STATE);
    const aWsStill = aStateStill.workspaces.find((w) => w.notebookId === aStateReload.notebookId);
    const aDocsReload = aStateStill.docs.filter((d) => d.notebookId === aStateReload.notebookId);
    assert(aWsStill && aDocsReload.length === 1 && aDocsReload[0].revisionNo === 2 && aDocsReload[0].readerText.includes('842'), 'B 同名导入串改或影响了 A 本');
    ok('B 拖入同名文件在本册新建 v1（918），A 本同名 v2（842）保持隔离不受影响');

    // 拖入原样重导 + 改名同内容：去重
    await dragViaUi(fixtures.bV1);
    await waitFor('B 拖入原样重导提示未重复导入', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('未重复导入')), 6000, 80);
    await sleep(200);
    let leftB = await readLeft();
    let bState = await activeState();
    assert(leftB.total === 1 && leftB.checked === 1 && bState.docs.length === 1 && bState.chunks.length === 1, 'B 拖入原样重导不应新增来源/索引');
    await clearToast();
    await dragViaUi(fixtures.bRenamed);
    await waitFor('B 拖入改名同内容提示未重复导入', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('未重复导入')), 6000, 80);
    await sleep(200);
    leftB = await readLeft();
    bState = await activeState();
    assert(leftB.total === 1 && leftB.docs[0].title === '青帆容量' && bState.docs.length === 1 && bState.chunks.length === 1, 'B 拖入改名同内容不应新建来源/索引');
    const bDocId = bState.docs[0].id;
    const bRev1 = bState.docs[0].revisionId;
    ok('B 拖入原样重导与改名同内容均按本册内容去重，未增加来源与检索条目');
    await clearToast();

    // B 提问并保存旧笔记
    const bTurn1 = await askViaUi(question);
    assert(bTurn1.count === 1 && bTurn1.text.includes('918') && bTurn1.text.includes('AI 暂时没连上，先看原文里最相关的几句'), 'B 首问未返回 918 本地原文结果');
    await saveAnswerToNote(0);
    await clickTab('笔记');
    const bNotes1 = await readNotes();
    assert(bNotes1.noteTexts.some((t) => t.includes('918') && !t.includes('254')), 'B 原笔记未保留 918');
    assert(bNotes1.sourceLinks.length >= 1 && bNotes1.sourceLinks.every((l) => l.text.includes('v1')), 'B 原笔记出处未记录 v1');
    await clickTab('问答');
    ok('B 首问答 918，原答笔记与出处已保存为 v1');

    // 拖入同名改数 918→254：取消不改记录
    await dragViaUi(fixtures.bV2);
    const bDiff = await waitDialogDiff('918', '254');
    assert(bDiff.text.includes('v1') && bDiff.text.includes('v2'), 'B 拖入差异确认层缺少版本说明');
    await clickSelector('.import-conflict-cancel', 'B 拖动取消更新', 320);
    await waitFor('B 取消后确认层关闭', async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 4000, 80);
    await waitFor('B 取消更新提示', async () => ((await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('已取消更新')), 4000, 80);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 1 }, 'B 拖入取消后仍为 v1');
    const bStateCancel = await activeState();
    assert(bStateCancel.docs.length === 1 && bStateCancel.docs[0].readerText.includes('918') && !bStateCancel.docs[0].readerText.includes('254'), 'B 拖入取消改动了正文');
    assert(bStateCancel.chunks.length === 1 && bStateCancel.chunks[0].text.includes('918'), 'B 拖入取消改动了检索块');
    assert(!bStateCancel.ws.sourceArchive.some((a) => a.reason === 'source_revision_update') && bStateCancel.ws.notes.some((n) => n.entries.some((e) => e.text.includes('918'))), 'B 拖入取消改动了修订归档或笔记');
    ok('B 拖入同名改数 918→254 先弹差异，取消后来源、索引与旧笔记均未改动');
    await clearToast();

    // 再次拖入并确认更新为 v2
    await dragViaUi(fixtures.bV2);
    await waitDialogDiff('918', '254');
    await clickSelector('.import-conflict-confirm', 'B 确认更新为 v2', 420);
    await waitFor('B 确认后确认层关闭', async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 6000, 80);
    const bStateUpdated = await waitFor('B 更新落盘', async () => {
      const st = await activeState(false);
      return st.docs.length === 1 && st.docs[0].revisionNo === 2 && st.chunks.length === 1 && st.chunks[0].text.includes('254') ? st : null;
    }, 8000, 100);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 2 }, 'B 拖入更新后为 v2');
    assert(bStateUpdated.docs[0].id === bDocId && bStateUpdated.docs[0].revisionId !== bRev1, 'B 更新未保持同一来源或修订号');
    assert(bStateUpdated.docs[0].readerText.includes('254') && !bStateUpdated.docs[0].readerText.includes('918'), 'B 更新后正文不对');
    assert(bStateUpdated.chunks[0].docId === bDocId && bStateUpdated.chunks[0].text.includes('254') && !bStateUpdated.chunks[0].text.includes('918'), 'B 更新后索引块不对');
    const bRevArchives = bStateUpdated.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update');
    assert(bRevArchives.length === 1 && bRevArchives[0].revisionNo === 1 && bRevArchives[0].readerText.includes('918'), 'B 未保留 v1 历史 918');
    assert(bStateUpdated.ws.checkedDocIds.length === 1 && bStateUpdated.ws.checkedDocIds[0] === bDocId, 'B 更新后勾选异常');
    ok('B 拖入确认更新后同一来源保留 v1 历史（918）并追加 v2（254），索引只留最新版');

    // B 新问只读 254，旧问与旧笔记仍读 918
    const bTurn2 = await askViaUi(question);
    assert(bTurn2.count === 2 && bTurn2.text.includes('254') && !bTurn2.text.includes('918'), `B 新问未只读新值 254：${bTurn2.text.slice(0, 260)}`);
    const bTurns = await turnSummary();
    assert(bTurns[0].text.includes('918') && !bTurns[0].text.includes('254') && bTurns[0].hits.every((h) => h.stale), 'B 旧答被改写或未标上一版本');
    assert(bTurns[1].text.includes('254') && !bTurns[1].text.includes('918') && bTurns[1].hits.every((h) => !h.stale), 'B 新答状态异常');
    await clickTab('笔记');
    const bNotes2 = await readNotes();
    assert(bNotes2.noteTexts.some((t) => t.includes('918') && !t.includes('254')), 'B 更新后旧笔记未保留 918');
    assert(bNotes2.sourceLinks.length >= 1 && bNotes2.sourceLinks.every((l) => l.text.includes('v1')), 'B 更新后旧笔记出处版本被改写');
    await clickNoteSource();
    await waitFor('B 旧笔记回读旧版阅读器', async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
    const bArchive = await readArchive();
    assert(bArchive && bArchive.text.includes('v1') && bArchive.prev.includes('上一版本 v1') && bArchive.full.includes('918') && !bArchive.full.includes('254'), `B 旧笔记未按原修订回读 918：${JSON.stringify(bArchive)}`);
    await backToList();
    await clickTab('问答');
    await clickWithinTurn(0, '.hit-item .btn-link', 'B 旧答在原文中查看', 320);
    await waitFor('B 旧答回读旧版阅读器', async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
    const bOldArchive = await readArchive();
    assert(bOldArchive && bOldArchive.prev.includes('上一版本 v1') && bOldArchive.full.includes('918') && !bOldArchive.full.includes('254'), 'B 旧答原文回跳未回原修订 918');
    await backToList();
    await clickWithinTurn(1, '.hit-item .btn-link', 'B 新答在原文中查看', 320);
    await waitFor('B 新答打开新版阅读器', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const bReaderNew = await readReader();
    assert(bReaderNew && bReaderNew.revisionNo === '2' && bReaderNew.text.includes('254') && !bReaderNew.text.includes('918'), 'B 新答未读新版 254');
    await backToList();
    ok('B 新问只读新值 254；旧答/旧笔记/旧答原文回跳仍按 v1 回读 918 并明示上一版本');

    // B 刷新 + 切回 A 再切回 B，验证持久化与跨本隔离
    await sleep(450);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'B 刷新后恢复同一学习本与 v2',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const row = document.querySelector('.doc-row');
          return name === ${JSON.stringify(notebookB)} && Boolean(row) &&
            (row.querySelector('.doc-title')?.textContent ?? '').trim() === '青帆容量' &&
            row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === '2';
        })()`),
      20000,
      120,
    );
    await waitFor('B 刷新后问答恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 2, 12000, 100);
    await clickTab('笔记');
    const bNotesReload = await readNotes();
    assert(bNotesReload.noteTexts.some((t) => t.includes('918') && !t.includes('254')), 'B 刷新后旧笔记丢失 918');
    await clickNoteSource();
    await waitFor('B 刷新后旧笔记回读 v1', async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
    const bArchiveReload = await readArchive();
    assert(bArchiveReload && bArchiveReload.prev.includes('上一版本 v1') && bArchiveReload.full.includes('918'), 'B 刷新后 v1 归档丢失');
    await backToList();
    await clickTab('问答');
    ok('B 刷新后同一来源 v2（254）、旧答/旧笔记 918 与 v1 归档仍保留');

    await switchNotebook(notebookA);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 2 }, '切回 A 仍为 v2');
    await waitFor('切回 A 后问答恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 2, 12000, 100);
    const aBackTurns = await turnSummary();
    assert(aBackTurns[0].text.includes('731') && aBackTurns[1].text.includes('842') && !aBackTurns[1].text.includes('254'), '切回 A 后旧答/新答被 B 本串改');
    const aBackState = await activeState();
    assert(aBackState.docs.length === 1 && aBackState.docs[0].readerText.includes('842') && aBackState.docs[0].id === aDocId, '切回 A 后来源与正文不对');
    assert(aBackState.ws.sourceArchive.some((a) => a.reason === 'source_revision_update' && a.readerText.includes('731')), '切回 A 后 v1 归档不对');
    ok('切回学习本 A：仍为 v2 842，旧答 731、新答 842、v1 归档均与 B 隔离');

    await switchNotebook(notebookB);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青帆容量', version: 2 }, '切回 B 仍为 v2');
    const bBackState = await activeState();
    assert(bBackState.docs.length === 1 && bBackState.docs[0].readerText.includes('254') && bBackState.docs[0].id === bDocId, '切回 B 后来源与正文不对');
    assert(bBackState.ws.sourceArchive.some((a) => a.reason === 'source_revision_update' && a.readerText.includes('918')), '切回 B 后 v1 归档不对');
    ok('切回学习本 B：仍为 v2 254、v1 归档 918，与 A 完全隔离');

    // ===== 学习本 C：同名更新演示资料后的来源归属、旧预览失效与只读副本导出 =====
    const notebookCBook = await createDemoNotebook('R2归属本C');
    const notebookC = notebookCBook.name;
    const cState0 = await activeState();
    const cNoteInit = cState0.docs.find((d) => d.title === '筛查规则复盘笔记');
    assert(cNoteInit && cNoteInit.source === 'demo' && cNoteInit.publicShare?.authorized === true, `C 示例本缺少原始演示资料：${JSON.stringify(cState0.docs.map((d) => [d.title, d.source, d.publicShare]))}`);
    assert(cState0.docs.length === 4, 'C 干净示例本应只有 4 份演示资料');
    await openReadonlyTab();
    const roCInit = await readReadonlyState();
    const cInitRow = roCInit.sources.find((row) => row.key === cNoteInit.id);
    assert(roCInit.sources.length === 4 && cInitRow && !cInitRow.disabled && cInitRow.checked, `C 未改动演示资料应可公开并默认选中：${JSON.stringify(roCInit.sources)}`);
    await clickSelector('[data-readonly-preview-btn="true"]', 'C 更新前预览 v1', 240);
    await waitFor('C 更新前预览可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'true' && s.hasGenerate; }, 8000, 100);
    ok('C 未改动演示资料可作为公开来源预览，准备验证同名更新后旧预览失效');

    // 更新前先预览 v1；随后左栏同名更新为 v2（本地自创新正文）
    await importViaChooser(fixtures.attrUpdate);
    const cDialog = await waitRevisionDialog(['筛查规则复盘笔记', attrMarker, 'v1', 'v2'], 'C 同名更新');
    assert(cDialog.oldText.includes('演示') || cDialog.oldText.includes('筛查规则复盘笔记'), 'C 差异确认层旧侧缺少原演示资料信息');
    const cUpdatedState = await confirmRevisionUpdate(2, 'C 同名更新', '筛查规则复盘笔记');
    const cDoc = cUpdatedState.docs.find((d) => d.id === cNoteInit.id);
    assert(cDoc && cDoc.source === 'user' && cDoc.originSource === 'demo', `C 更新后来源未按本地导入重新判定：${JSON.stringify(cDoc)}`);
    assert(cDoc.previousRevision && cDoc.previousRevision.source === 'demo' && cDoc.previousRevision.revisionId === cNoteInit.revisionId, 'C 未保留原来源与旧修订关联');
    assert(cDoc.publicShare === null, 'C 同名更新后不得继承旧公开授权标记');
    assert(cDoc.revisionNo === 2 && cDoc.revisionId !== cNoteInit.revisionId && cDoc.readerText.includes(attrMarker), 'C 更新后修订身份或正文异常');
    // 旧预览自动失效，不能直接生成新正文
    await waitFor(
      'C 旧预览在资料修订后自动失效',
      async () => {
        const s = await readReadonlyState();
        return !s.hasPreview && !s.hasGenerate && s.stale.includes('旧预览已失效');
      },
      8000,
      100,
    );
    ok('C 先预览 v1 再同名更新为 v2：旧预览立即失效且不再提供生成按钮');

    const cLeftUpdated = await readLeft();
    const cLeftRow = cLeftUpdated.docs.find((d) => d.id === cNoteInit.id);
    assert(cLeftRow && cLeftRow.version === '2' && cLeftRow.localRevision && cLeftRow.originSource === 'demo', `C 左栏未明示本地修订与原来源：${JSON.stringify(cLeftRow)}`);
    const roCUpdated = await readReadonlyState();
    const cUpdatedRow = roCUpdated.sources.find((row) => row.key === cNoteInit.id);
    assert(cUpdatedRow && cUpdatedRow.disabled && !cUpdatedRow.checked, `C 更新后来源不得默认可公开选中：${JSON.stringify(cUpdatedRow)}`);
    assert(cUpdatedRow.text.includes('用户导入资料') && cUpdatedRow.text.includes('同名本地更新后的新正文按用户导入资料处理') && cUpdatedRow.text.includes('未经单独公开授权'), `C 更新后来源未明示按用户导入处理：${cUpdatedRow.text}`);
    const cOtherRows = roCUpdated.sources.filter((row) => row.key !== cNoteInit.id);
    assert(cOtherRows.length === 3 && cOtherRows.every((row) => !row.disabled && row.checked), `C 其余正常公开材料应仍默认可导出：${JSON.stringify(cOtherRows)}`);
    await clickSelector('[data-readonly-preview-btn="true"]', 'C 更新后重新预览', 240);
    await waitFor('C 更新后重新预览可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'true' && s.hasGenerate; }, 8000, 100);
    const roCPreview = await readReadonlyState();
    assert(roCPreview.sources.filter((row) => row.checked).length === 3 && roCPreview.artifacts.every((row) => !row.checked), 'C 重新预览默认只选 3 份公开来源、不选任何产物');
    ok('C 更新后来源标为用户导入资料并默认剔除，原来源关联保留，另 3 份公开演示资料仍可导出');

    const beforeCFiles = new Set(fs.readdirSync(downloadDir));
    await clickSelector('[data-readonly-generate="true"]', 'C 生成并下载只读副本', 260);
    await waitFor('C 只读副本结果出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('[data-readonly-result]'))`)), 10000, 100);
    const cJsonFile = await waitNewDownload(beforeCFiles, (name) => name.endsWith('_只读副本.json'), 'C 只读副本 JSON 下载');
    const cHtmlFile = await waitNewDownload(beforeCFiles, (name) => name.endsWith('_只读副本.html'), 'C 离线只读 HTML 下载');
    const cPackRaw = fs.readFileSync(cJsonFile.full, 'utf8');
    const cPackHtml = fs.readFileSync(cHtmlFile.full, 'utf8');
    const cPackVerified = verifyReadonlyPack(cPackRaw);
    assert(cPackVerified.ok && cPackVerified.pack, `C 下载 JSON 未通过校验：${cPackVerified.issues.join('；')}`);
    const cPack = cPackVerified.pack;
    assert(cPack.sources.length === 3, `C 只读包应只含 3 份公开演示资料，实际 ${cPack.sources.length}`);
    assert(cPack.sources.every((src) => src.id !== cNoteInit.id && (src.source === 'demo' || src.source === 'discovery')), 'C 只读包不应包含更新后的本地新正文来源');
    assert(!cPackRaw.includes(attrMarker) && !cPackHtml.includes(attrMarker), 'C 不选产物下载的 JSON/HTML 仍带出了同名更新新正文标记');
    assert(cPackRaw.includes('错题复盘三步法') || cPackRaw.includes('复盘记录样张'), 'C 正常公开材料未进入只读包');
    const cHtmlCheck = inspectReadonlyPackHtml(cPack, cPackHtml);
    assert(cHtmlCheck.ok, `C 离线 HTML 自检失败：${cHtmlCheck.issues.join('；')}`);
    const cNodeReopen = reopenReadonlyPack(cPackRaw);
    assert(cNodeReopen.verify.ok && cNodeReopen.pack?.sources.length === 3, 'C Node 侧离线重开下载 JSON 失败');
    const cOffline = await readOfflineHtml(cPackHtml, 'C 离线只读 HTML');
    assert(cOffline.hasPack && cOffline.scripts === 0 && cOffline.links === 0 && cOffline.resources === 0, `C 离线 HTML 自包含异常：${JSON.stringify({ ...cOffline, text: cOffline.text.slice(0, 80) })}`);
    assert(!cOffline.text.includes(attrMarker), 'C 断网回读离线 HTML 仍带出新正文标记');
    assert(cOffline.text.includes('不上线、不分享') && cOffline.text.includes('错题复盘三步法'), 'C 离线 HTML 缺少公开演示资料或诚实声明');
    ok('C 真实下载 JSON 与离线 HTML 并在断网标签页回读：新正文标记未带出，3 份正常公开材料完整导出', `${cJsonFile.name} / ${cHtmlFile.name}`);

    const cAfterExport = await activeState();
    const cArchives = cAfterExport.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === cNoteInit.id);
    assert(cArchives.length === 1 && cArchives[0].revisionNo === 1 && cArchives[0].revisionId === cNoteInit.revisionId, 'C 旧修订归档条目不完整');
    assert(cArchives[0].sourceKind === 'demo' && cArchives[0].originSource === 'demo' && !cArchives[0].readerText.includes(attrMarker), 'C 旧修订归档未保留原演示来源或误写入新正文');
    assert(cAfterExport.docs.filter((d) => d.id !== cNoteInit.id).every((d) => d.source === 'demo' && d.revisionNo === 1 && d.publicShare?.authorized === true), 'C 其余演示资料被误改');
    await clearToast();
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'C 刷新后恢复同本 v2 本地修订',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const row = Array.from(document.querySelectorAll('.doc-row')).find((el) => (el.querySelector('.doc-title')?.textContent ?? '').trim() === '筛查规则复盘笔记');
          return name === ${JSON.stringify(notebookC)} && Boolean(row) &&
            row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === '2' &&
            row.getAttribute('data-doc-local-revision') === 'true' &&
            row.getAttribute('data-doc-origin-source') === 'demo';
        })()`),
      20000,
      120,
    );
    await waitFor('C 刷新后 4 份资料加载', async () => (await evaluate(`document.querySelectorAll('.doc-row').length`)) === 4, 12000, 100);
    await openReadonlyTab();
    const roCReload = await readReadonlyState();
    const cReloadRow = roCReload.sources.find((row) => row.key === cNoteInit.id);
    assert(cReloadRow && cReloadRow.disabled && !cReloadRow.checked && cReloadRow.text.includes('同名本地更新后的新正文按用户导入资料处理'), `C 刷新后更新来源被恢复为可公开：${JSON.stringify(cReloadRow)}`);
    assert(roCReload.sources.filter((row) => !row.disabled && row.checked).length === 3, 'C 刷新后公开来源默认选择异常');
    await clickSelector('[data-readonly-preview-btn="true"]', 'C 刷新后重新预览', 240);
    await waitFor('C 刷新后预览可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'true'; }, 8000, 100);
    const cReloadState = await activeState();
    const cDocReload = cReloadState.docs.find((d) => d.id === cNoteInit.id);
    assert(cDocReload && cDocReload.source === 'user' && cDocReload.publicShare === null && cDocReload.revisionNo === 2 && cDocReload.revisionId === cDoc.revisionId, 'C 刷新后修订归属未持久化');
    ok('C 刷新后仍为本地修订 v2、默认剔除且不再公开，3 份公开演示资料仍可选');

    // ===== 学习本 D：取消更新不改记录；旧可疑记录排除并明示、不清库不改写原文 =====
    const notebookDBook = await createDemoNotebook('R2归属本D');
    const notebookD = notebookDBook.name;
    const dState0 = await activeState();
    const dCancelTarget = dState0.docs.find((d) => d.title === '错题复盘三步法');
    assert(dCancelTarget && dCancelTarget.source === 'demo', 'D 缺少演示资料《错题复盘三步法》');
    await openReadonlyTab();
    const roD0 = await readReadonlyState();
    const dTargetRow0 = roD0.sources.find((row) => row.key === dCancelTarget.id);
    assert(dTargetRow0 && !dTargetRow0.disabled && dTargetRow0.checked, 'D 初始演示资料未默认可导出');
    await clickSelector('[data-readonly-preview-btn="true"]', 'D 取消前预览', 240);
    await waitFor('D 取消前预览可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'true'; }, 8000, 100);
    await importViaChooser(fixtures.cancelUpdate);
    await waitRevisionDialog(['错题复盘三步法', cancelMarker, 'v1', 'v2'], 'D 取消更新');
    const dDuringDialog = await activeState();
    assert(dDuringDialog.docs.find((d) => d.id === dCancelTarget.id).readerText === dCancelTarget.readerText, 'D 差异确认期间不应预写新内容');
    assert(!dDuringDialog.ws.sourceArchive.some((a) => a.reason === 'source_revision_update'), 'D 差异确认期间不应预写归档');
    await clickSelector('.import-conflict-cancel', 'D 取消更新', 320);
    await waitFor('D 取消后确认层关闭', async () => !(await evaluate(`Boolean(document.querySelector('.import-revision'))`)), 4000, 80);
    await waitFor('D 取消更新提示', async () => (await evaluate(`document.querySelector('.toast')?.textContent || ''`)).includes('已取消更新'), 4000, 80);
    const dStateCancel = await activeState();
    const dAfterCancel = dStateCancel.docs.find((d) => d.id === dCancelTarget.id);
    assert(dAfterCancel.source === 'demo' && dAfterCancel.revisionNo === 1 && dAfterCancel.readerText === dCancelTarget.readerText && dAfterCancel.publicShare?.authorized === true, 'D 取消更新改动了原演示记录');
    assert(!dStateCancel.docs.some((d) => d.readerText.includes(cancelMarker)), 'D 取消更新把标记正文写入了任何资料');
    assert(!dStateCancel.ws.sourceArchive.some((a) => a.reason === 'source_revision_update'), 'D 取消更新写入了修订归档');
    const roDCancel = await readReadonlyState();
    const dRowCancel = roDCancel.sources.find((row) => row.key === dCancelTarget.id);
    assert(roDCancel.hasPreview && roDCancel.canBuild === 'true' && dRowCancel && !dRowCancel.disabled && dRowCancel.checked, 'D 取消更新后原预览/公开选择应保持不变');
    ok('D 取消同名更新：演示资料、检索、归档与旧预览均未改动，公开状态不变');
    await clearToast();

    // 注入旧版 bug 形态的可疑旧记录（只读验证排除并明示，不清库、不改写原文）
    const legacyText = `${legacyMarker}。这份旧记录无法确认当前修订的公开授权。`;
    const legacyDoc = {
      notebookId: dStateCancel.notebookId,
      id: 'doc-legacy-suspicious',
      title: '旧版可疑记录',
      type: 'md',
      size: legacyText.length * 2,
      addedAt: Date.now(),
      source: 'demo',
      readerText: legacyText,
      blocks: [{ type: 'p', text: legacyText, start: 0, end: legacyText.length }],
      chunkCount: 1,
      charCount: legacyText.length,
      revisionId: 'rev-0123456789abcdef',
      revisionNo: 2,
    };
    const legacyInjected = await evaluate(`(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('xunye-db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('nb_docs', 'readwrite');
        tx.objectStore('nb_docs').put(${JSON.stringify(legacyDoc)});
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return true;
    })()`);
    assert(legacyInjected === true, 'D 注入旧版可疑记录夹具失败');
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'D 刷新后加载 5 份资料（含旧版可疑记录）',
      async () => (await evaluate(`document.querySelectorAll('.doc-row').length`)) === 5,
      20000,
      120,
    );
    await openReadonlyTab();
    await waitFor('D 只读来源加载 5 项', async () => (await readReadonlyState()).sources.length === 5, 8000, 100);
    const roDLegacy = await readReadonlyState();
    const dLegacyRow = roDLegacy.sources.find((row) => row.key === legacyDoc.id);
    assert(dLegacyRow && dLegacyRow.disabled && !dLegacyRow.checked, `D 旧版可疑记录未被排除：${JSON.stringify(dLegacyRow)}`);
    assert(dLegacyRow.text.includes('旧记录经同名更新') && dLegacyRow.text.includes('无法确认当前版本的公开授权') && dLegacyRow.text.includes('未清库'), `D 旧版可疑记录未明示原因：${dLegacyRow.text}`);
    await clickSelector('[data-readonly-preview-btn="true"]', 'D 含旧可疑记录预览', 240);
    await waitFor('D 含旧可疑记录预览可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'true'; }, 8000, 100);
    const roDLegacyPreview = await readReadonlyState();
    assert(roDLegacyPreview.sources.filter((row) => !row.disabled && row.checked).length === 4, 'D 旧可疑记录不得进入默认公开选择');
    assert(roDLegacyPreview.warnings.includes('无法确认当前版本公开授权的旧记录 1 份已排除') && roDLegacyPreview.warnings.includes('未清库、未覆盖、未改写原文'), `D 警告未明示旧记录排除边界：${roDLegacyPreview.warnings}`);
    assert(roDLegacyPreview.excludedText.includes('旧版可疑记录') && roDLegacyPreview.excludedText.includes('旧记录经同名更新'), `D 剔除清单未明示旧记录：${roDLegacyPreview.excludedText}`);
    assert(roDLegacyPreview.previewText.includes('无法确认授权旧记录 1 份'), `D 剔除统计未列出无法确认授权旧记录：${roDLegacyPreview.previewText.slice(0, 300)}`);
    assert(!roDLegacyPreview.pageText.includes(legacyMarker), 'D 只读页面不应展示旧可疑记录正文');
    const beforeDLegacyFiles = new Set(fs.readdirSync(downloadDir));
    await clickSelector('[data-readonly-generate="true"]', 'D 生成只读副本（排除旧可疑记录）', 260);
    await waitFor('D 只读副本结果出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('[data-readonly-result]'))`)), 10000, 100);
    const dLegacyJson = await waitNewDownload(beforeDLegacyFiles, (name) => name.endsWith('_只读副本.json'), 'D 只读副本 JSON 下载');
    const dLegacyHtml = await waitNewDownload(beforeDLegacyFiles, (name) => name.endsWith('_只读副本.html'), 'D 离线只读 HTML 下载');
    const dLegacyRaw = fs.readFileSync(dLegacyJson.full, 'utf8');
    const dLegacyHtmlRaw = fs.readFileSync(dLegacyHtml.full, 'utf8');
    const dLegacyPackCheck = verifyReadonlyPack(dLegacyRaw);
    assert(dLegacyPackCheck.ok && dLegacyPackCheck.pack?.sources.length === 4, 'D 只读包应只含 4 份正常公开资料');
    assert(!dLegacyRaw.includes(legacyMarker) && !dLegacyHtmlRaw.includes(legacyMarker), 'D 只读包仍带出旧版可疑记录正文');
    assert(dLegacyRaw.includes('无法确认当前修订公开授权的旧记录'), 'D 下载只读包未明示旧记录排除说明');
    const dLegacyState = await activeState();
    const dLegacyAfter = dLegacyState.docs.find((d) => d.id === legacyDoc.id);
    assert(dLegacyState.docs.length === 5 && dLegacyAfter && dLegacyAfter.readerText === legacyText && dLegacyAfter.source === 'demo' && dLegacyAfter.revisionNo === 2 && dLegacyAfter.revisionId === 'rev-0123456789abcdef', 'D 旧版可疑记录被清库、覆盖或改写了原文');
    ok('D 旧版无法确认授权的可疑记录被排除并明示：下载 JSON/HTML 不含正文，库内 5 份记录与原文字段未被改动');
    await clearToast();

    // ===== 学习本 E：发现区读完并勾选纳入的本地候选，同名更新后不再按已授权快照公开 =====
    await createBlankNotebook('R2归属本E-发现区');
    if (!await evaluate("document.querySelector('[data-experiments]').open")) await clickSelector('[data-experiments] > summary', '展开实验区', 180);
    await clickSelector('[data-open-discovery="true"]', 'E 打开发现与研究区', 260);
    const discoverySel = '[data-candidate-id="disc-web-snapshot"]';
    await waitFor('E 发现区候选加载', async () => Boolean(await evaluate(`Boolean(document.querySelector(${JSON.stringify(discoverySel)}))`)), 10000, 100);
    await clickSelector(`${discoverySel} [data-discovery-read="true"]`, 'E 读完候选全文', 220);
    await waitFor('E 候选已读全文', async () => await evaluate(`document.querySelector(${JSON.stringify(discoverySel)})?.querySelector('[data-discovery-read-state="read"]') !== null`), 6000, 80);
    await clickSelector(`${discoverySel} [data-discovery-check="true"]`, 'E 勾选纳入候选', 180);
    await waitFor('E 候选纳入按钮可用', async () => await evaluate(`Boolean(document.querySelector(${JSON.stringify(discoverySel)})?.querySelector('[data-discovery-admit="true"]') && !document.querySelector(${JSON.stringify(discoverySel)})?.querySelector('[data-discovery-admit="true"]').disabled)`), 6000, 80);
    await clickSelector(`${discoverySel} [data-discovery-admit="true"]`, 'E 纳入学习本', 320);
    await waitFor('E 发现区候选纳入本册', async () => (await evaluate(`Array.from(document.querySelectorAll('.left-panel .doc-title')).some((el) => (el.textContent || '').includes('工艺复核记录'))`)), 10000, 100);
    const eState0 = await activeState();
    const eDiscDoc = eState0.docs.find((d) => d.title === discoveryTitle);
    assert(eDiscDoc && eDiscDoc.source === 'discovery' && eDiscDoc.publicShare?.authorized === true && eDiscDoc.publicShare?.basis === 'discovery_snapshot', `E 纳入候选未标为已授权公开快照：${JSON.stringify(eDiscDoc)}`);
    await importViaChooser(fixtures.discoveryUpdate);
    await waitRevisionDialog([discoveryTitle, discoveryMarker, 'v1', 'v2'], 'E 候选同名更新');
    const eStateUpdated = await confirmRevisionUpdate(2, 'E 候选同名更新', discoveryTitle);
    const eUpdatedDoc = eStateUpdated.docs.find((d) => d.id === eDiscDoc.id);
    assert(eUpdatedDoc && eUpdatedDoc.source === 'user' && eUpdatedDoc.originSource === 'discovery', 'E 同名更新后未按本地导入重新判定来源');
    assert(eUpdatedDoc.previousRevision?.source === 'discovery' && eUpdatedDoc.previousRevision?.revisionId === eDiscDoc.revisionId, 'E 未保留原发现区快照与旧修订关联');
    assert(eUpdatedDoc.publicShare === null, 'E 同名更新后仍保留公开快照授权');
    const eArchive = eStateUpdated.ws.sourceArchive.find((a) => a.reason === 'source_revision_update' && a.sourceId === eDiscDoc.id);
    assert(eArchive && eArchive.sourceKind === 'discovery' && eArchive.revisionNo === 1 && !eArchive.readerText.includes(discoveryMarker), 'E 旧快照归档来源或正文异常');
    await openReadonlyTab();
    const roE = await readReadonlyState();
    const eRow = roE.sources.find((row) => row.key === eDiscDoc.id);
    assert(roE.sources.length === 1 && eRow && eRow.disabled && !eRow.checked, `E 更新后的发现区候选不得默认可公开：${JSON.stringify(roE.sources)}`);
    assert(eRow.text.includes('用户导入资料') && eRow.text.includes('同名本地更新后的新正文按用户导入资料处理') && eRow.text.includes('未经单独公开授权'), `E 更新后未明示按用户导入处理：${eRow.text}`);
    await clickSelector('[data-readonly-preview-btn="true"]', 'E 重新预览', 240);
    await waitFor('E 预览显示不可构建', async () => { const s = await readReadonlyState(); return s.hasPreview && s.canBuild === 'false'; }, 8000, 100);
    const roEPreview = await readReadonlyState();
    assert(!roEPreview.hasGenerate && !roEPreview.pageText.includes(discoveryMarker), 'E 无可公开来源时不得提供生成或展示新正文');
    ok('E 发现区读完并勾选纳入的候选被同名本地更新后：不再按已授权快照公开，保留原快照旧修订关联且无法导出');
    await clearToast();

    // ===== 学习本 G：连续四次同名导入 406→781→406→652（改回旧值）=====
    await createBlankNotebook('R2四修本G');
    await importViaChooser(fixtures.g406);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '青岚校准', version: 1 }, 'G 首次导入 406');
    const gState1 = await activeState();
    const gDocId = gState1.docs[0].id;
    const gRev1 = gState1.docs[0].revisionId;
    const gRevIds = [gRev1];
    const gTurn1 = await askViaUi(gQuestion);
    assert(gTurn1.count === 1 && gTurn1.text.includes('406') && gTurn1.text.includes('AI 暂时没连上，先看原文里最相关的几句'), 'G 首问未返回 406 本地原文结果');
    assert(gTurn1.hits[0]?.text.includes('406') && gTurn1.hits.every(h => !h.stale && gText(406).includes(h.text)), 'G 首问命中异常');
    await saveAnswerToNote(0);
    const gNotes1 = await activeState();
    assert(gNotes1.ws.notes.some((n) => n.entries.some((e) => e.sourceRefs.some((r) => r.revisionId === gRev1 && r.revisionNo === 1))), 'G 首问笔记未记录 v1 修订来源');
    await clickTab('问答');
    await clickWithinTurn(0, '[data-qa-save-excerpt]', 'G 原答保存摘录', 260);
    await waitFor('G 原答摘录落盘', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.excerpts.some((e) => e.sourceRefRevisionId === gRev1 && e.text.includes('406')));
    }, 8000, 100);
    await clearToast();
    ok('G v1 首问答 406，原答笔记与摘录均记录 v1 修订来源');

    await importViaChooser(fixtures.g781);
    await waitRevisionDialog(['青岚校准', '406', '781', 'v1', 'v2'], 'G 406→781');
    const gState2 = await confirmRevisionUpdate(2, 'G 更新 781', '青岚校准');
    const gRev2 = gState2.docs[0].revisionId;
    gRevIds.push(gRev2);
    assert(gState2.docs[0].id === gDocId && gRev2 !== gRev1 && gState2.docs[0].readerText.includes('781') && !gState2.docs[0].readerText.includes('406'), 'G v2 修订身份或正文异常');
    const gTurn2 = await askViaUi(gQuestion);
    assert(gTurn2.count === 2 && gTurn2.text.includes('781') && !gTurn2.text.includes('406'), 'G v2 新问未只答 781');
    const gTurnsV2 = await turnSummary();
    assert(gTurnsV2[0].hits.every((h) => h.stale) && gTurnsV2[1].hits.every((h) => !h.stale), 'G v2 旧答应标上一版本、新答不应过期');
    await clearToast();

    // v3 改回与 v1 相同的数值 406：必须是独立修订，不能撞回 v1
    await importViaChooser(fixtures.g406);
    await waitRevisionDialog(['青岚校准', '781', '406', 'v2', 'v3'], 'G 781→406');
    const gState3 = await confirmRevisionUpdate(3, 'G 更新 406（v3）', '青岚校准');
    const gRev3 = gState3.docs[0].revisionId;
    gRevIds.push(gRev3);
    assert(gRev3 !== gRev1 && gRev3 !== gRev2, `G v3 改回 406 时与旧修订碰撞：${JSON.stringify(gRevIds)}`);
    const gArchives3 = gState3.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === gDocId);
    assert(gArchives3.length === 2 && gArchives3.some((a) => a.revisionNo === 1 && a.revisionId === gRev1) && gArchives3.some((a) => a.revisionNo === 2 && a.revisionId === gRev2), `G v3 未分别保留 v1/v2 归档：${JSON.stringify(gArchives3.map((a) => [a.revisionNo, a.revisionId]))}`);
    const gTurn3 = await askViaUi(gQuestion);
    assert(gTurn3.count === 3 && gTurn3.text.includes('406') && gTurn3.hits.every((h) => !h.stale), 'G v3 新问未只读当前 406');
    // v3 时点第一问：必须回读 v1（406），不能因为同数值误认成当前 v3
    await clickWithinTurn(0, '.hit-item .btn-link', 'G v3 第一问回读', 320);
    await waitArchiveFor('G v3 第一问归档', { title: '青岚校准', version: 1, includes: ['406', '甲组的蓝色瓶签'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    ok('G v3 与 v1 同值 406 仍为独立修订：v1/v2 归档分别保留，v3 时第一问回读 v1 而非当前 v3');
    await clearToast();

    // v4：652
    await importViaChooser(fixtures.g652);
    await waitRevisionDialog(['青岚校准', '406', '652', 'v3', 'v4'], 'G 406→652');
    const gState4 = await confirmRevisionUpdate(4, 'G 更新 652（v4）', '青岚校准');
    const gRev4 = gState4.docs[0].revisionId;
    gRevIds.push(gRev4);
    assert(new Set(gRevIds).size === 4, `G 四次修订身份必须互不相同：${JSON.stringify(gRevIds)}`);
    const gArchives4 = gState4.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === gDocId);
    assert(gArchives4.length === 3, `G v4 应独立保留 v1/v2/v3 三条归档，实际 ${gArchives4.length}`);
    for (const [index, expectedRev, expectedNumber] of [[0, gRev1, 406], [1, gRev2, 781], [2, gRev3, 406]]) {
      const entry = gArchives4.find((a) => a.revisionNo === index + 1);
      assert(entry && entry.revisionId === expectedRev && entry.readerText.includes(String(expectedNumber)), `G v4 第 ${index + 1} 条归档被覆盖或串版：${JSON.stringify(entry ? [entry.revisionNo, entry.revisionId, entry.readerText.slice(0, 40)] : null)}`);
    }
    assert(gArchives4.find((a) => a.revisionNo === 1).revisionId !== gArchives4.find((a) => a.revisionNo === 3).revisionId, 'G v1 与 v3 归档标识仍相同');
    const gTurn4 = await askViaUi(gQuestion);
    assert(gTurn4.count === 4 && gTurn4.text.includes('652') && !gTurn4.text.includes('406') && !gTurn4.text.includes('781'), 'G v4 新问未只答当前值 652');
    assert(gTurn4.hits[0]?.text.includes('652') && gTurn4.hits.every(h => !h.stale && gText(652).includes(h.text)), 'G v4 新问命中不应过期');
    const gTurnsV4 = await turnSummary();
    assert(gTurnsV4.slice(0, 3).every((turn) => turn.hits.every((h) => h.stale)), 'G v4 旧三答应全部标为上一版本');

    // v4 后：第一问/旧笔记/摘录回读 v1；第二问回读 v2；第三问回读 v3；新问只开 v4
    await clickWithinTurn(0, '.hit-item .btn-link', 'G v4 第一问回读', 320);
    await waitArchiveFor('G v4 第一问', { title: '青岚校准', version: 1, includes: ['406', '甲组的蓝色瓶签'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    await clickWithinTurn(1, '.hit-item .btn-link', 'G v4 第二问回读', 320);
    await waitArchiveFor('G v4 第二问', { title: '青岚校准', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clickTab('问答');
    await clickWithinTurn(2, '.hit-item .btn-link', 'G v4 第三问回读', 320);
    await waitArchiveFor('G v4 第三问', { title: '青岚校准', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    await clickWithinTurn(3, '.hit-item .btn-link', 'G v4 新问打开当前原文', 320);
    await waitFor('G v4 当前原文阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const gReader4 = await readReader();
    assert(gReader4 && gReader4.revisionNo === '4' && gReader4.text.includes('652') && !gReader4.text.includes('406') && !gReader4.text.includes('781'), `G v4 新问未打开当前 v4：${JSON.stringify(gReader4)}`);
    await backToList();
    // 右栏摘录「看原文」回读 v1
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', 'G 旧摘录看原文', 320);
    await waitArchiveFor('G 旧摘录', { title: '青岚校准', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    const gNotesV4 = await readNotes();
    assert(gNotesV4.noteTexts.some((t) => t.includes('406') && !t.includes('781') && !t.includes('652')), `G v4 旧笔记未保留 406：${JSON.stringify(gNotesV4.noteTexts)}`);
    assert(gNotesV4.sourceLinks.length >= 1 && gNotesV4.sourceLinks.every((link) => link.text.includes('v1')), `G v4 旧笔记出处未指向 v1：${JSON.stringify(gNotesV4.sourceLinks)}`);
    await clickNoteSource();
    await waitArchiveFor('G v4 旧笔记', { title: '青岚校准', version: 1, includes: ['406', '甲组的蓝色瓶签'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    ok('G v4 终版：第一问/旧笔记/旧摘录回读 v1、第二问回读 v2、第三问回读 v3，新问只打开当前 v4 652');
    await clearToast();

    // G 刷新与跨本：v1/v2/v3 归档、四处回读与当前 v4 全部保留；切本不串用
    await send('Page.reload', { ignoreCache: true });
    await waitFor(
      'G 刷新后恢复同本 v4',
      async () =>
        await evaluate(`(() => {
          const name = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
          const row = document.querySelector('.doc-row');
          return name === 'R2四修本G' && Boolean(row) &&
            (row.querySelector('.doc-title')?.textContent ?? '').trim() === '青岚校准' &&
            row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === '4';
        })()`),
      20000,
      120,
    );
    await clickTab('问答');
    await waitFor('G 刷新后 4 个问答回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 4, 12000, 100);
    const gReloadState = await activeState();
    assert(gReloadState.docs[0].id === gDocId && gReloadState.docs[0].revisionId === gRev4 && gReloadState.docs[0].readerText.includes('652'), 'G 刷新后当前版身份或正文异常');
    const gReloadArchives = gReloadState.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === gDocId);
    assert(gReloadArchives.length === 3 && [1, 2, 3].every((no) => gReloadArchives.some((a) => a.revisionNo === no && a.revisionId === gRevIds[no - 1])), 'G 刷新后 v1/v2/v3 归档身份异常');
    await clickWithinTurn(0, '.hit-item .btn-link', 'G 刷新后第一问回读', 320);
    await waitArchiveFor('G 刷新后第一问', { title: '青岚校准', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    await clickWithinTurn(2, '.hit-item .btn-link', 'G 刷新后第三问回读', 320);
    await waitArchiveFor('G 刷新后第三问', { title: '青岚校准', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSource();
    await waitArchiveFor('G 刷新后旧笔记', { title: '青岚校准', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    ok('G 刷新后：当前 v4 652、v1/v2/v3 归档与第一问/第三问/旧笔记回读均保持独立');

    await switchNotebook(notebookC);
    await waitFor('切到 C 仅见 4 份资料', async () => (await readLeft()).total === 4, 12000, 100);
    const gWhileInC = await evaluate(READ_STATE);
    const gDocsWhileInC = gWhileInC.docs.filter((d) => d.notebookId === gState4.notebookId);
    assert(gDocsWhileInC.length === 1 && gDocsWhileInC[0].readerText.includes('652') && !gDocsWhileInC[0].readerText.includes('406'), '切换学习本期间 G 当前版数据被串改');
    await switchNotebook('R2四修本G');
    await waitFor(
      '切回 G 仍为 v4',
      async () => {
        const left = await readLeft();
        return left.total === 1 && left.docs[0].version === '4';
      },
      12000,
      100,
    );
    await clickTab('问答');
    await waitFor('切回 G 后 4 回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 4, 12000, 100);
    const gTurn5 = await askViaUi(gQuestion);
    assert(gTurn5.count === 5 && gTurn5.text.includes('652') && !gTurn5.text.includes('406') && !gTurn5.text.includes('781'), 'G 跨本切回后新问未只查当前 v4 652');
    assert(gTurn5.hits[0]?.text.includes('652') && gTurn5.hits.every(h => !h.stale && gText(652).includes(h.text)), 'G 跨本切回后新问命中异常');
    const gSwitchState = await activeState();
    assert(gSwitchState.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === gDocId).length === 3, 'G 跨本切回后旧版归档数量异常');
    ok('G 跨本切回后仍为当前 v4：再问只答 652，三条归档与旧版回读不串本');
    await clearToast();

    // ===== 学习本 G2：另测四个不同值 310→880→415→597 =====
    await createBlankNotebook('R2四值本G2');
    await importViaChooser(fixtures.g2310);
    await waitLeftDoc({ total: 1, checked: 1, chunks: 1, title: '白榆复核', version: 1 }, 'G2 首次导入 310');
    const g2State1 = await activeState();
    const g2Id = g2State1.docs[0].id;
    const g2Revs = [g2State1.docs[0].revisionId];
    const g2Steps = [
      [fixtures.g2880, '310', '880', 2],
      [fixtures.g2415, '880', '415', 3],
      [fixtures.g2597, '415', '597', 4],
    ];
    let g2State = g2State1;
    for (const [fixture, oldValue, newValue, version] of g2Steps) {
      await importViaChooser(fixture);
      await waitRevisionDialog(['白榆复核', oldValue, newValue, `v${version - 1}`, `v${version}`], `G2 ${oldValue}→${newValue}`);
      g2State = await confirmRevisionUpdate(version, `G2 更新 v${version}`, '白榆复核');
      g2Revs.push(g2State.docs[0].revisionId);
    }
    assert(g2State.docs[0].id === g2Id && new Set(g2Revs).size === 4, `G2 四个不同值修订身份未保持独立：${JSON.stringify(g2Revs)}`);
    const g2Archives = g2State.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === g2Id);
    assert(g2Archives.length === 3 && [1, 2, 3].every((no) => g2Archives.some((a) => a.revisionNo === no && a.revisionId === g2Revs[no - 1])), 'G2 四版归档未逐条保留');
    const g2Turn = await askViaUi(g2Question);
    assert(g2Turn.count === 1 && g2Turn.text.includes('597') && !g2Turn.text.includes('310') && !g2Turn.text.includes('880') && !g2Turn.text.includes('415'), 'G2 四个不同值后新问未只读当前 597');
    await clickWithinTurn(0, '.hit-item .btn-link', 'G2 当前原文打开', 300);
    await waitFor('G2 当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const g2Reader = await readReader();
    assert(g2Reader && g2Reader.revisionNo === '4' && g2Reader.text.includes('597'), 'G2 当前阅读器未显示 v4 597');
    await backToList();
    ok('G2 四个不同值 310→880→415→597：四次独立修订与三条归档完整，新问只读当前 597');
    await clearToast();

    // ===== 学习本 H：CSV 百格连续改数 406→781→406→652，旧推演/笔记/摘录回读，新问只读当前版 =====
    await createBlankNotebook('R2百格本H');
    await importViaChooser(fixtures.h406);
    await waitFor('H 首次导入 CSV v1', async () => {
      const left = await readLeft();
      return left.total === 1 && left.checked === 1 && left.docs[0].title === '抽检校准表' && left.docs[0].version === '1';
    }, 12000, 100);
    const hState1 = await activeState();
    const hDocId = hState1.docs[0].id;
    const hRev1 = hState1.docs[0].revisionId;
    const hRevIds = [hRev1];
    const hTurn1 = await askViaUi(csvQuestion);
    assert(hTurn1.count === 1 && hTurn1.text.includes('AI 暂时没连上，先看原文里最相关的几句'), 'H CSV 首问未返回本地结果');
    await waitFor('H 首问呈现可交互百格推演', async () => await evaluate(`Boolean(document.querySelector('.qa-turn [data-freq-deduce], .qa-turn .freq-deduce'))`), 10000, 100);
    await clickWithinTurn(0, '[data-fd-save-note="true"]', 'H 推演存笔记', 300);
    await waitFor('H 推演笔记落盘并记录 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.notes.some((n) => n.entries.some((e) => e.sourceRefs.some((r) => r.revisionId === hRev1 && r.revisionNo === 1))));
    }, 8000, 100);
    await clickTab('问答');
    await clickWithinTurn(0, '[data-fd-save-excerpt="true"]', 'H 推演存摘录', 300);
    await waitFor('H 推演摘录落盘并记录 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.excerpts.some((e) => e.sourceRefRevisionId === hRev1));
    }, 8000, 100);
    await clearToast();
    ok('H CSV v1 首问呈现百格推演，推演笔记与摘录均记录 v1 修订来源');

    await importViaChooser(fixtures.h781);
    await waitRevisionDialog(['抽检校准表', '406', '781', 'v1', 'v2'], 'H CSV 406→781');
    const hState2 = await confirmRevisionUpdate(2, 'H CSV 更新 781', '抽检校准表');
    const hRev2 = hState2.docs[0].revisionId;
    hRevIds.push(hRev2);
    assert(hState2.docs[0].id === hDocId && hRev2 !== hRev1, 'H CSV v2 修订身份异常');
    await importViaChooser(fixtures.h406);
    await waitRevisionDialog(['抽检校准表', '781', '406', 'v2', 'v3'], 'H CSV 781→406');
    const hState3 = await confirmRevisionUpdate(3, 'H CSV 更新 406（v3）', '抽检校准表');
    const hRev3 = hState3.docs[0].revisionId;
    hRevIds.push(hRev3);
    assert(hRev3 !== hRev1 && hRev3 !== hRev2, `H CSV v3 改回 406 与旧修订碰撞：${JSON.stringify(hRevIds)}`);
    const hArchives3 = hState3.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === hDocId);
    assert(hArchives3.length === 2 && hArchives3.some((a) => a.revisionNo === 1 && a.revisionId === hRev1) && hArchives3.some((a) => a.revisionNo === 2 && a.revisionId === hRev2), 'H CSV v3 未分别保留 v1/v2 归档');
    // v3 时旧推演不能认成当前 v3，应回读 v1 归档原表
    await clickFreqTrace(0, 'H v3 旧推演追溯');
    await waitArchiveFor('H v3 旧推演', { title: '抽检校准表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    ok('H CSV v3 与 v1 同值 406 仍独立：旧推演在 v3 时不认当前版，回读 v1 归档');

    await importViaChooser(fixtures.h652);
    await waitRevisionDialog(['抽检校准表', '406', '652', 'v3', 'v4'], 'H CSV 406→652');
    const hState4 = await confirmRevisionUpdate(4, 'H CSV 更新 652（v4）', '抽检校准表');
    const hRev4 = hState4.docs[0].revisionId;
    hRevIds.push(hRev4);
    assert(new Set(hRevIds).size === 4, `H CSV 四次修订身份必须互不相同：${JSON.stringify(hRevIds)}`);
    const hArchives4 = hState4.ws.sourceArchive.filter((a) => a.reason === 'source_revision_update' && a.sourceId === hDocId);
    assert(hArchives4.length === 3 && [1, 2, 3].every((no) => hArchives4.some((a) => a.revisionNo === no && a.revisionId === hRevIds[no - 1])), 'H CSV v4 未逐条保留 v1/v2/v3 归档');
    // v4 终版：旧推演/旧笔记/旧摘录都回读 v1 406
    await clickFreqTrace(0, 'H v4 旧推演追溯');
    await waitArchiveFor('H v4 旧推演', { title: '抽检校准表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    const hNotes = await readNotes();
    assert(hNotes.sourceLinks.length >= 1 && hNotes.sourceLinks.every((link) => link.text.includes('v1')), `H 旧推演笔记出处未指向 v1：${JSON.stringify(hNotes.sourceLinks)}`);
    await clickNoteSource();
    await waitArchiveFor('H v4 旧推演笔记', { title: '抽检校准表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', 'H 旧推演摘录看原文', 320);
    await waitArchiveFor('H v4 旧推演摘录', { title: '抽检校准表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    // v4 新问只读当前版：新回合推演追溯打开当前 v4 652
    const hTurn2 = await askViaUi(csvQuestion);
    assert(hTurn2.count === 2, 'H v4 新问回合未生成');
    await waitFor('H 新回合百格推演出现', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending) [data-fd-trace]').length > 0`)), 10000, 100);
    await clickFreqTrace(1, 'H v4 新推演追溯');
    await waitFor('H v4 当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 8000, 80);
    const hReader4 = await readReader();
    assert(hReader4 && hReader4.revisionNo === '4' && hReader4.text.includes('652') && !hReader4.text.includes('406') && !hReader4.text.includes('781'), `H CSV v4 新问未打开当前版 652：${JSON.stringify(hReader4)}`);
    await backToList();
    ok('H CSV 终版 v4：旧推演/旧笔记/旧摘录均回读 v1 原表 406，新问推演只追溯当前 v4 652');
    await clearToast();

    // ===== 旧档兼容 T：模拟上一版本留下的旧格式学习本（v1/v3 同正文同 revisionId，仅 revisionNo 不同） =====
    const buildLegacyV3Fixture = ({ notebookId, rawDoc, rawWs, v2Reader, revV2, now }) => {
      const revV1 = rawDoc.revisionId;
      const v1Reader = rawDoc.readerText;
      const makeArchive = (revisionId, revisionNo, readerText, blocks, rawText, key, archivedAt) => {
        const item = {
          key,
          notebookId,
          sourceId: rawDoc.id,
          docTitle: rawDoc.title,
          docType: rawDoc.type,
          revisionId,
          revisionNo,
          readerText,
          blocks,
          chunkCount: rawDoc.chunkCount,
          charCount: rawDoc.charCount,
          archivedAt,
          reason: 'source_revision_update',
          sourceKind: 'user',
          originSource: 'user',
        };
        if (typeof rawText === 'string') item.rawText = rawText;
        return item;
      };
      const archV1 = makeArchive(
        revV1,
        1,
        v1Reader,
        rawDoc.blocks.map((b) => ({ ...b })),
        rawDoc.rawText,
        archiveKey(notebookId, rawDoc.id, revV1),
        now - 2000,
      );
      const v2Blocks = rawDoc.blocks.map((b) => ({ ...b, text: b.text.replace('406', '781') }));
      const archV2 = makeArchive(
        revV2,
        2,
        v2Reader,
        v2Blocks,
        typeof rawDoc.rawText === 'string' ? rawDoc.rawText.replace('406', '781') : undefined,
        archiveKey(notebookId, rawDoc.id, revV2),
        now - 1000,
      );
      const legacyDoc = {
        ...rawDoc,
        source: 'user',
        revisionId: revV1,
        revisionNo: 3,
        originSource: 'user',
        previousRevision: { source: 'user', revisionId: revV2, revisionNo: 2 },
      };
      delete legacyDoc.publicShare;
      const ws = JSON.parse(JSON.stringify(rawWs));
      const note = ws.notes.find((n) => (n.entries || []).some((e) => (e.sourceRefs || []).length > 0));
      assert(note, '旧档夹具缺少可复用的旧笔记来源');
      const baseEntry = note.entries.find((e) => (e.sourceRefs || []).length > 0);
      const baseRef = baseEntry.sourceRefs[0];
      assert(
        baseRef.revisionId === revV1 && (baseRef.revisionNo ?? 1) === 1,
        `旧档笔记来源不是 v1：${JSON.stringify(baseRef)}`,
      );
      const refV2 = {
        ...baseRef,
        revisionId: revV2,
        revisionNo: 2,
        quote: v2Reader.slice(0, 80),
        snapshotText: v2Reader.slice(0, 80),
      };
      delete refV2.anchor;
      const entryV2 = {
        ...baseEntry,
        id: 'legacy-note-entry-v2',
        text: String(baseEntry.text || '').replace(/406/g, '781'),
        createdAt: (baseEntry.createdAt || now) + 1,
        updatedAt: (baseEntry.updatedAt || now) + 1,
        sourceRefs: [refV2],
      };
      note.entries = [...note.entries, entryV2];
      ws.sourceArchive = [archV1, archV2];
      ws.checkedDocIds = [rawDoc.id];
      return { legacyDoc, ws, revV1, archV1, archV2 };
    };
    const assertLegacyPremise = (state, { docId, revV1, revV2, title, v1Text, v2Text }) => {
      const doc = state.docs.find((d) => d.id === docId);
      assert(doc, '旧档前提：当前资料缺失');
      assert(doc.revisionNo === 3 && doc.revisionId === revV1, `旧档前提：当前不是旧格式 v3（${JSON.stringify({ revisionNo: doc.revisionNo, revisionId: doc.revisionId })}）`);
      assert(doc.readerText === v1Text && doc.source === 'user', '旧档前提：当前 v3 正文或来源属性异常');
      const archives = state.ws.sourceArchive.filter((a) => a.sourceId === docId);
      assert(archives.length === 2, `旧档前提：加载后归档应只有 v1/v2 两条，实际 ${archives.length}`);
      const a1 = archives.find((a) => a.revisionNo === 1);
      const a2 = archives.find((a) => a.revisionNo === 2);
      assert(a1 && a2 && a1.revisionId === revV1 && a2.revisionId === revV2, '旧档前提：v1/v2 归档修订身份不对');
      assert(a1.readerText === v1Text && a2.readerText === v2Text, '旧档前提：v1/v2 归档正文不完整');
      assert(a1.reason === 'source_revision_update' && a2.reason === 'source_revision_update', '旧档前提：归档原因异常');
      assert(!archives.some((a) => a.revisionNo === 3), '旧档前提：加载时不应伪造 v3 归档');
      const noteV1 = state.ws.notes.flatMap((n) => n.entries).find((e) => e.sourceRefs.some((r) => r.revisionId === revV1 && r.revisionNo === 1));
      assert(noteV1, '旧档前提：缺少保存于 v1 的旧笔记');
      assert(state.ws.excerpts.some((e) => e.sourceRefRevisionId === revV1 && e.sourceRefRevisionNo === 1), '旧档前提：缺少保存于 v1 的旧摘录');
      assert(state.ws.qaTurns.length === 1, `旧档前提：初始应只有第一问，实际 ${state.ws.qaTurns.length}`);
      return { doc, archives, a1, a2 };
    };
    const waitLegacyReload = async (name, title, version, label) => {
      await waitFor(label, async () => await evaluate(`(() => {
        const nb = (document.querySelector('.nb-current-name')?.textContent ?? '').trim();
        const row = document.querySelector('.doc-row');
        return nb === ${JSON.stringify(name)} && Boolean(row) &&
          (row.querySelector('.doc-title')?.textContent ?? '').trim() === ${JSON.stringify(title)} &&
          row.querySelector('[data-doc-version]')?.getAttribute('data-doc-version') === ${JSON.stringify(String(version))};
      })()`), 20000, 120);
    };

    // ----- T1 TXT 旧档：406→781→406，v1/v3 同正文同 revisionId；已有 v1/v2 完整归档，第一问/笔记/摘录保存 v1 -----
    const legacyTxtName = 'R2旧档TXT';
    await createBlankNotebook(legacyTxtName);
    await importViaChooser(fixtures.legacyTxt406);
    await waitFor('旧档 TXT 首次导入 v1', async () => {
      const left = await readLeft();
      return left.total === 1 && left.checked === 1 && left.docs[0].title === '青岚旧档' && left.docs[0].version === '1';
    }, 12000, 100);
    const legacyTxtInit = await activeState();
    const legacyTxtId = legacyTxtInit.notebookId;
    const legacyTxtDocId = legacyTxtInit.docs[0].id;
    const legacyTxtTurn1 = await askViaUi(legacyTxtQuestion);
    assert(legacyTxtTurn1.count === 1 && legacyTxtTurn1.text.includes('406'), '旧档 TXT 首问未读到 406');
    await saveAnswerToNote(0);
    await clickTab('问答');
    await clickWithinTurn(0, '[data-qa-save-excerpt]', '旧档 TXT 存摘录', 300);
    await waitFor('旧档 TXT 摘录落盘并记录 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.excerpts.some((e) => e.sourceRefRevisionId === legacyTxtInit.docs[0].revisionId && e.sourceRefRevisionNo === 1));
    }, 8000, 100);
    await clearToast();
    await sleep(350);
    const legacyTxtRaw = await readLegacyRaw(legacyTxtId, legacyTxtDocId);
    const legacyTxtV1Text = legacyTxtRaw.doc.readerText;
    const legacyTxtV2Text = legacyTxtV1Text.replace('406', '781');
    const legacyTxtRev2 = revisionIdForText(legacyTxtDocId, legacyTxtV2Text);
    assert(legacyTxtRev2 !== legacyTxtRaw.doc.revisionId, '旧档 TXT v2 内容哈希不应与 v1 相同');
    const legacyTxtFixture = buildLegacyV3Fixture({
      notebookId: legacyTxtId,
      rawDoc: legacyTxtRaw.doc,
      rawWs: legacyTxtRaw.ws,
      v2Reader: legacyTxtV2Text,
      revV2: legacyTxtRev2,
      now: Date.now(),
    });
    assert(legacyTxtFixture.revV1 === revisionIdForText(legacyTxtDocId, legacyTxtV1Text), '旧档 TXT v1 旧标识不是内容哈希');
    await writeLegacyRaw(legacyTxtId, legacyTxtFixture.legacyDoc, legacyTxtFixture.ws);
    await sleep(120);
    await send('Page.reload', { ignoreCache: true });
    await waitLegacyReload(legacyTxtName, '青岚旧档', 3, '旧档 TXT 刷新载入旧格式 v3');
    const legacyTxtState = await activeState();
    const legacyTxtPremise = assertLegacyPremise(legacyTxtState, {
      docId: legacyTxtDocId,
      revV1: legacyTxtFixture.revV1,
      revV2: legacyTxtRev2,
      title: '青岚旧档',
      v1Text: legacyTxtV1Text,
      v2Text: legacyTxtV2Text,
    });
    assert(legacyTxtPremise.a1.key === legacyTxtFixture.archV1.key && legacyTxtPremise.a2.key === legacyTxtFixture.archV2.key, '旧档 TXT 旧归档键未保持原样');
    assert(legacyTxtState.ws.notes.flatMap((n) => n.entries).some((e) => e.sourceRefs.some((r) => r.revisionId === legacyTxtRev2 && r.revisionNo === 2)), '旧档 TXT 旧 v2 笔记缺失');
    await clickTab('问答');
    const legacyTxtTurnsV3 = await turnSummary();
    assert(legacyTxtTurnsV3.length === 1 && legacyTxtTurnsV3[0].hits.length >= 1 && legacyTxtTurnsV3[0].hits.every((h) => h.stale), '旧档 TXT 第一问未标记为旧修订');
    ok('旧档 TXT 加载前提核对：当前旧格式 v3 与 v1 同正文同标识，v1/v2 两条完整归档，第一问/笔记/摘录保存 v1');

    // v3 时：角标、在原文中查看、旧笔记、旧摘录均回读 v1，不误开当前 v3
    await clickWithinTurn(0, '.hit-item .cite', '旧档 TXT 第一问角标', 320);
    await waitArchiveFor('旧档 TXT 第一问角标回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickWithinTurn(0, '.hit-item .btn-link', '旧档 TXT 在原文中查看', 320);
    await waitArchiveFor('旧档 TXT 在原文中查看回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(1, '旧档 TXT 旧笔记 v1');
    await waitArchiveFor('旧档 TXT 旧笔记回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 TXT 旧笔记 v2');
    await waitArchiveFor('旧档 TXT 旧笔记回读 v2', { title: '青岚旧档', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', '旧档 TXT 旧摘录看原文', 320);
    await waitArchiveFor('旧档 TXT 旧摘录回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clearToast();
    ok('旧档 TXT 当前 v3：第一问角标/在原文中查看/旧笔记/旧摘录均回读 v1，旧 v2 笔记回读 v2，不误开 v3');

    // 在旧格式 v3 上新建一问（用于升级 v4 后核对 v3 归档可单独打开）
    const legacyTxtV3Turn = await askViaUi(legacyTxtQuestion);
    assert(legacyTxtV3Turn.count === 2 && legacyTxtV3Turn.text.includes('406') && legacyTxtV3Turn.hits.every((h) => !h.stale), '旧档 TXT 当前 v3 新问异常');
    await clearToast();

    await importViaChooser(fixtures.legacyTxt652);
    await waitRevisionDialog(['青岚旧档', '406', '652', 'v3', 'v4'], '旧档 TXT 406→652');
    const legacyTxtState4 = await confirmRevisionUpdate(4, '旧档 TXT 更新 652（v4）', '青岚旧档');
    const legacyTxtDoc4 = legacyTxtState4.docs[0];
    assert(legacyTxtDoc4.id === legacyTxtDocId && legacyTxtDoc4.revisionNo === 4, '旧档 TXT 升级 v4 后修订号异常');
    assert(legacyTxtDoc4.revisionId !== legacyTxtFixture.revV1 && legacyTxtDoc4.revisionId !== legacyTxtRev2, '旧档 TXT 新 v4 修订标识与旧格式碰撞');
    const legacyTxtArch4 = legacyTxtState4.ws.sourceArchive.filter((a) => a.sourceId === legacyTxtDocId && a.reason === 'source_revision_update');
    const legacyTxtA1 = legacyTxtArch4.find((a) => a.revisionNo === 1);
    const legacyTxtA2 = legacyTxtArch4.find((a) => a.revisionNo === 2);
    const legacyTxtA3 = legacyTxtArch4.find((a) => a.revisionNo === 3);
    assert(legacyTxtArch4.length === 3 && legacyTxtA1 && legacyTxtA2 && legacyTxtA3, `旧档 TXT 升级 v4 未保留 v1/v2/v3 三条归档：${JSON.stringify(legacyTxtArch4.map((a) => a.revisionNo))}`);
    assert(legacyTxtA1.key === legacyTxtFixture.archV1.key && legacyTxtA2.key === legacyTxtFixture.archV2.key, '旧档 TXT 升级 v4 改写了旧归档键');
    assert(new Set(legacyTxtArch4.map((a) => a.key)).size === 3, '旧档 TXT 升级 v4 新旧归档键碰撞');
    assert(legacyTxtA1.revisionId === legacyTxtFixture.revV1 && legacyTxtA2.revisionId === legacyTxtRev2 && legacyTxtA3.revisionId === legacyTxtFixture.revV1, '旧档 TXT v1/v2/v3 修订标识未按原样保留');
    assert(legacyTxtA1.readerText === legacyTxtV1Text && legacyTxtA2.readerText === legacyTxtV2Text && legacyTxtA3.readerText === legacyTxtV1Text, '旧档 TXT v1/v2/v3 归档正文不完整');
    ok('旧档 TXT 升级 v4 652：data 端保留 v1/v2/v3 三条归档，旧键与旧格式标识原样并存');

    await clickTab('问答');
    const legacyTxtTurnsV4 = await turnSummary();
    assert(legacyTxtTurnsV4.length === 2 && legacyTxtTurnsV4[0].hits.every((h) => h.stale) && legacyTxtTurnsV4[1].hits.every((h) => h.stale), '旧档 TXT 升级 v4 后 v1/v3 旧答未标记旧修订');
    await clickWithinTurn(0, '.hit-item .cite', '旧档 TXT v4 第一问角标', 320);
    await waitArchiveFor('旧档 TXT v4 第一问角标回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickWithinTurn(0, '.hit-item .btn-link', '旧档 TXT v4 第一问在原文中查看', 320);
    await waitArchiveFor('旧档 TXT v4 第一问在原文中查看回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickWithinTurn(1, '.hit-item .cite', '旧档 TXT v4 v3 新问角标', 320);
    await waitArchiveFor('旧档 TXT v4 v3 新问角标回读 v3', { title: '青岚旧档', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(1, '旧档 TXT v4 旧笔记 v1');
    await waitArchiveFor('旧档 TXT v4 旧笔记回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 TXT v4 旧笔记 v2');
    await waitArchiveFor('旧档 TXT v4 旧笔记回读 v2', { title: '青岚旧档', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', '旧档 TXT v4 旧摘录看原文', 320);
    await waitArchiveFor('旧档 TXT v4 旧摘录回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clearToast();
    const legacyTxtTurnV4 = await askViaUi(legacyTxtQuestion);
    assert(legacyTxtTurnV4.count === 3 && legacyTxtTurnV4.text.includes('652') && !legacyTxtTurnV4.text.includes('406') && !legacyTxtTurnV4.text.includes('781') && legacyTxtTurnV4.hits.every((h) => !h.stale), `旧档 TXT v4 新问未只查当前 652：${legacyTxtTurnV4.text.slice(0, 160)}`);
    await clearToast();
    await clickWithinTurn(2, '.hit-item .btn-link', '旧档 TXT v4 新问原文', 300);
    await waitFor('旧档 TXT v4 当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const legacyTxtReader4 = await readReader();
    assert(legacyTxtReader4 && legacyTxtReader4.revisionNo === '4' && legacyTxtReader4.text.includes('652') && !legacyTxtReader4.text.includes('406') && !legacyTxtReader4.text.includes('781'), `旧档 TXT v4 新问未打开当前 v4 652：${JSON.stringify(legacyTxtReader4)}`);
    await backToList();
    await clearToast();
    ok('旧档 TXT v4：v1/v2/v3 归档逐条可打开，问答/笔记/摘录回跳各自版本，新问只查当前 652');

    // 刷新后归档与回读保持
    await sleep(350);
    await send('Page.reload', { ignoreCache: true });
    await waitLegacyReload(legacyTxtName, '青岚旧档', 4, '旧档 TXT 刷新恢复到 v4');
    await waitFor('旧档 TXT 刷新后问答回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 3, 12000, 100);
    const legacyTxtReloadState = await activeState();
    const legacyTxtReloadArch = legacyTxtReloadState.ws.sourceArchive.filter((a) => a.sourceId === legacyTxtDocId && a.reason === 'source_revision_update');
    assert(legacyTxtReloadArch.length === 3 && [1, 2, 3].every((no) => legacyTxtReloadArch.some((a) => a.revisionNo === no)), '旧档 TXT 刷新后归档丢失');
    assert(legacyTxtReloadState.docs[0].revisionNo === 4 && legacyTxtReloadState.docs[0].revisionId === legacyTxtDoc4.revisionId, '旧档 TXT 刷新后当前修订变化');
    await clickTab('问答');
    await clickWithinTurn(0, '.hit-item .cite', '旧档 TXT 刷新后旧问角标', 320);
    await waitArchiveFor('旧档 TXT 刷新后第一问回读 v1', { title: '青岚旧档', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickWithinTurn(1, '.hit-item .cite', '旧档 TXT 刷新后 v3 问角标', 300);
    await waitArchiveFor('旧档 TXT 刷新后 v3 问回读 v3', { title: '青岚旧档', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 TXT 刷新后旧笔记 v2');
    await waitArchiveFor('旧档 TXT 刷新后 v2 归档回读', { title: '青岚旧档', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clearToast();
    ok('旧档 TXT 刷新：v1/v2/v3 归档保持，旧引用继续回读各自版本');

    // 跨本切换隔离与回来后新问只查当前版
    await switchNotebook(notebookC);
    const legacyTxtCrossLeft = await readLeft();
    assert(!legacyTxtCrossLeft.docs.some((d) => d.title === '青岚旧档'), '旧档 TXT 跨本后串入他本');
    const legacyTxtCrossState = await activeState();
    assert(!legacyTxtCrossState.ws.sourceArchive.some((a) => a.sourceId === legacyTxtDocId), '旧档 TXT 归档跨本串入');
    await switchNotebook(legacyTxtName);
    await waitLegacyReload(legacyTxtName, '青岚旧档', 4, '跨本切回旧档 TXT');
    const legacyTxtBackState = await activeState();
    assert(legacyTxtBackState.ws.sourceArchive.filter((a) => a.sourceId === legacyTxtDocId && a.reason === 'source_revision_update').length === 3, '跨本切回旧档 TXT 归档缺失');
    await clickTab('问答');
    const legacyTxtCrossTurn = await askViaUi(legacyTxtQuestion);
    assert(legacyTxtCrossTurn.count === 4 && legacyTxtCrossTurn.text.includes('652') && !legacyTxtCrossTurn.text.includes('406') && !legacyTxtCrossTurn.text.includes('781'), '旧档 TXT 跨本切回后新问未只查当前 652');
    await clearToast();
    await clickWithinTurn(3, '.hit-item .btn-link', '旧档 TXT 跨本新问原文', 300);
    await waitFor('旧档 TXT 跨本当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 6000, 80);
    const legacyTxtCrossReader = await readReader();
    assert(legacyTxtCrossReader && legacyTxtCrossReader.revisionNo === '4' && legacyTxtCrossReader.text.includes('652'), '旧档 TXT 跨本新问阅读器不是当前 v4');
    await backToList();
    await clearToast();
    ok('旧档 TXT 跨本：不串资料/归档，切回后旧档保持且新问只查当前 652');

    // ----- T2 TXT 旧档缺失：只有 v2 归档，缺 v1 可靠归档时明确快照/缺口，不猜版本不误开 v3 -----
    const legacyMissName = 'R2旧档缺失本';
    await createBlankNotebook(legacyMissName);
    await importViaChooser(fixtures.legacyTxt406);
    await waitFor('旧档缺失本首次导入 v1', async () => {
      const left = await readLeft();
      return left.total === 1 && left.checked === 1 && left.docs[0].title === '青岚旧档' && left.docs[0].version === '1';
    }, 12000, 100);
    const legacyMissInit = await activeState();
    const legacyMissNbId = legacyMissInit.notebookId;
    const legacyMissDocId = legacyMissInit.docs[0].id;
    const missTurn1 = await askViaUi(legacyTxtQuestion);
    assert(missTurn1.count === 1 && missTurn1.text.includes('406'), '旧档缺失本首问异常');
    await saveAnswerToNote(0);
    await clickTab('问答');
    await clickWithinTurn(0, '[data-qa-save-excerpt]', '旧档缺失本存摘录', 300);
    await waitFor('旧档缺失本摘录落盘 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.excerpts.some((e) => e.sourceRefRevisionId === legacyMissInit.docs[0].revisionId && e.sourceRefRevisionNo === 1));
    }, 8000, 100);
    await clearToast();
    await sleep(350);
    const missRaw = await readLegacyRaw(legacyMissNbId, legacyMissDocId);
    const missV1Text = missRaw.doc.readerText;
    const missV2Text = missV1Text.replace('406', '781');
    const missRev2 = revisionIdForText(legacyMissDocId, missV2Text);
    const missFixture = buildLegacyV3Fixture({
      notebookId: legacyMissNbId,
      rawDoc: missRaw.doc,
      rawWs: missRaw.ws,
      v2Reader: missV2Text,
      revV2: missRev2,
      now: Date.now(),
    });
    // 只保留 v2 归档，删除 v1 归档，模拟旧版缺少可靠归档
    missFixture.ws.sourceArchive = [missFixture.archV2];
    await writeLegacyRaw(legacyMissNbId, missFixture.legacyDoc, missFixture.ws);
    await sleep(120);
    await send('Page.reload', { ignoreCache: true });
    await waitLegacyReload(legacyMissName, '青岚旧档', 3, '旧档缺失本载入旧格式 v3');
    const missState = await activeState();
    const missArchives = missState.ws.sourceArchive.filter((a) => a.sourceId === legacyMissDocId);
    assert(missState.docs[0].revisionNo === 3 && missState.docs[0].revisionId === missFixture.revV1, '旧档缺失本当前 v3 前提异常');
    assert(missArchives.length === 1 && missArchives[0].revisionNo === 2, `旧档缺失本应只有 v2 归档：${JSON.stringify(missArchives.map((a) => a.revisionNo))}`);
    await clickTab('问答');
    await clickWithinTurn(0, '.hit-item .cite', '旧档缺失本第一问角标', 300);
    await waitFor('旧档缺失本角标给出快照提示', async () => {
      const toast = await evaluate(`(document.querySelector('.toast')?.textContent ?? '').trim()`);
      return toast.includes('仅显示当时保存的引文') && !toast.includes('快照');
    }, 4000, 80);
    const missAfterCite = await evaluate(`({ reader: Boolean(document.querySelector('.reader')), archive: Boolean(document.querySelector('.archive-reader')) })`);
    assert(!missAfterCite.reader && !missAfterCite.archive, '旧档缺失本角标误开了阅读器');
    await clearToast();
    await clickWithinTurn(0, '.hit-item .btn-link', '旧档缺失本第一问在原文中查看', 300);
    await waitFor('旧档缺失本在原文中查看给出缺口提示', async () => {
      const toast = await evaluate(`(document.querySelector('.toast')?.textContent ?? '').trim()`);
      return toast.includes('版本不一致') || toast.includes('未定位');
    }, 4000, 80);
    const missAfterLink = await evaluate(`({ reader: Boolean(document.querySelector('.reader')), archive: Boolean(document.querySelector('.archive-reader')) })`);
    assert(!missAfterLink.reader && !missAfterLink.archive, '旧档缺失本在原文中查看误开了阅读器');
    await clearToast();
    await clickTab('笔记');
    await clickNoteSourceVersion(1, '旧档缺失本旧笔记 v1');
    await waitFor('旧档缺失本旧笔记显示快照', async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
    const missNoteArchive = await readArchive();
    assert(missNoteArchive && !missNoteArchive.full && missNoteArchive.message.includes('旧版没有保留全文') && missNoteArchive.message.includes('这里只显示当时保存的原文') && !missNoteArchive.message.includes('快照'), `旧档缺失本旧笔记未给明确快照：${JSON.stringify(missNoteArchive)}`);
    assert(!(await evaluate(`Boolean(document.querySelector('.reader'))`)), '旧档缺失本旧笔记误开了当前 v3 阅读器');
    await backToList();
    await clearToast();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', '旧档缺失本旧摘录看原文', 320);
    await waitFor('旧档缺失本旧摘录显示快照', async () => Boolean(await evaluate(`Boolean(document.querySelector('.archive-reader'))`)), 6000, 80);
    const missExcerptArchive = await readArchive();
    assert(missExcerptArchive && !missExcerptArchive.full && missExcerptArchive.message.includes('旧版没有保留全文') && missExcerptArchive.message.includes('这里只显示当时保存的原文') && !missExcerptArchive.message.includes('快照'), `旧档缺失本旧摘录未给明确快照：${JSON.stringify(missExcerptArchive)}`);
    assert(!(await evaluate(`Boolean(document.querySelector('.reader'))`)), '旧档缺失本旧摘录误开了当前 v3 阅读器');
    await backToList();
    await clearToast();
    const missAfter = await activeState();
    assert(missAfter.ws.sourceArchive.filter((a) => a.sourceId === legacyMissDocId).length === 1, '旧档缺失本回读后伪造了 v1 归档');
    await clickTab('问答');
    ok('旧档缺失 TXT：缺 v1 可靠归档时角标/在原文中查看给明确缺口，旧笔记/摘录只给快照，不猜版本不伪造恢复');

    // ----- C1 CSV 旧档：406→781→406，v1/v3 同正文同 revisionId；百格推演/笔记/摘录回读与升级 v4 -----
    const legacyCsvName = 'R2旧档CSV';
    await createBlankNotebook(legacyCsvName);
    await importViaChooser(fixtures.legacyCsv406);
    await waitFor('旧档 CSV 首次导入 v1', async () => {
      const left = await readLeft();
      return left.total === 1 && left.checked === 1 && left.docs[0].title === '抽检旧档表' && left.docs[0].version === '1';
    }, 12000, 100);
    const legacyCsvInit = await activeState();
    const legacyCsvId = legacyCsvInit.notebookId;
    const legacyCsvDocId = legacyCsvInit.docs[0].id;
    const legacyCsvTurn1 = await askViaUi(legacyCsvQuestion);
    assert(legacyCsvTurn1.count === 1 && legacyCsvTurn1.text.includes('AI 暂时没连上，先看原文里最相关的几句'), '旧档 CSV 首问未返回本地结果');
    await waitFor('旧档 CSV 首问出现百格推演', async () => await evaluate(`Boolean(document.querySelector('.qa-turn [data-freq-deduce], .qa-turn .freq-deduce'))`), 10000, 100);
    await clickWithinTurn(0, '[data-fd-save-note="true"]', '旧档 CSV 推演存笔记', 300);
    await waitFor('旧档 CSV 推演笔记记录 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.notes.some((n) => n.entries.some((e) => e.sourceRefs.some((r) => r.revisionId === legacyCsvInit.docs[0].revisionId && r.revisionNo === 1))));
    }, 8000, 100);
    await clickTab('问答');
    await clickWithinTurn(0, '[data-fd-save-excerpt="true"]', '旧档 CSV 推演存摘录', 300);
    await waitFor('旧档 CSV 推演摘录记录 v1', async () => {
      const st = await activeState(false);
      return Boolean(st.ws && st.ws.excerpts.some((e) => e.sourceRefRevisionId === legacyCsvInit.docs[0].revisionId && e.sourceRefRevisionNo === 1));
    }, 8000, 100);
    await clearToast();
    await sleep(350);
    const legacyCsvRaw = await readLegacyRaw(legacyCsvId, legacyCsvDocId);
    const legacyCsvV1Text = legacyCsvRaw.doc.readerText;
    const legacyCsvV2Text = legacyCsvV1Text.replace('406', '781');
    const legacyCsvRev2 = revisionIdForText(legacyCsvDocId, legacyCsvV2Text);
    assert(legacyCsvRev2 !== legacyCsvRaw.doc.revisionId, '旧档 CSV v2 内容哈希不应与 v1 相同');
    const legacyCsvFixture = buildLegacyV3Fixture({
      notebookId: legacyCsvId,
      rawDoc: legacyCsvRaw.doc,
      rawWs: legacyCsvRaw.ws,
      v2Reader: legacyCsvV2Text,
      revV2: legacyCsvRev2,
      now: Date.now(),
    });
    await writeLegacyRaw(legacyCsvId, legacyCsvFixture.legacyDoc, legacyCsvFixture.ws);
    await sleep(120);
    await send('Page.reload', { ignoreCache: true });
    await waitLegacyReload(legacyCsvName, '抽检旧档表', 3, '旧档 CSV 刷新载入旧格式 v3');
    const legacyCsvState = await activeState();
    const legacyCsvPremise = assertLegacyPremise(legacyCsvState, {
      docId: legacyCsvDocId,
      revV1: legacyCsvFixture.revV1,
      revV2: legacyCsvRev2,
      title: '抽检旧档表',
      v1Text: legacyCsvV1Text,
      v2Text: legacyCsvV2Text,
    });
    assert(legacyCsvPremise.a1.key === legacyCsvFixture.archV1.key && legacyCsvPremise.a2.key === legacyCsvFixture.archV2.key, '旧档 CSV 旧归档键未保持原样');
    await clickTab('问答');
    await waitFor('旧档 CSV 刷新后回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 1, 10000, 100);
    await clickFreqTrace(0, '旧档 CSV 当前 v3 旧推演追溯');
    await waitArchiveFor('旧档 CSV 当前 v3 旧推演回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(1, '旧档 CSV 旧推演笔记 v1');
    await waitArchiveFor('旧档 CSV 旧推演笔记回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 CSV 旧推演笔记 v2');
    await waitArchiveFor('旧档 CSV 旧推演笔记回读 v2', { title: '抽检旧档表', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', '旧档 CSV 旧推演摘录看原文', 320);
    await waitArchiveFor('旧档 CSV 旧推演摘录回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clearToast();
    ok('旧档 CSV 当前 v3：旧推演/旧笔记/旧摘录均回读 v1，旧 v2 笔记回读 v2，不误开当前 v3');

    // v3 上新建一问，升级 v4 后核对 v3 归档可单独打开
    const legacyCsvV3Turn = await askViaUi(legacyCsvQuestion);
    assert(legacyCsvV3Turn.count === 2, '旧档 CSV 当前 v3 新问未生成');
    await waitFor('旧档 CSV v3 新问推演出现', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending) [data-fd-trace]').length`)) >= 2, 10000, 100);
    await clickFreqTrace(1, '旧档 CSV v3 新问推演追溯');
    await waitFor('旧档 CSV v3 当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 8000, 80);
    const legacyCsvReaderV3 = await readReader();
    assert(legacyCsvReaderV3 && legacyCsvReaderV3.revisionNo === '3' && legacyCsvReaderV3.text.includes('406') && !legacyCsvReaderV3.text.includes('781'), `旧档 CSV 当前 v3 新问未打开当前 v3：${JSON.stringify(legacyCsvReaderV3)}`);
    await backToList();
    await clearToast();

    await importViaChooser(fixtures.legacyCsv652);
    await waitRevisionDialog(['抽检旧档表', '406', '652', 'v3', 'v4'], '旧档 CSV 406→652');
    const legacyCsvState4 = await confirmRevisionUpdate(4, '旧档 CSV 更新 652（v4）', '抽检旧档表');
    const legacyCsvDoc4 = legacyCsvState4.docs[0];
    assert(legacyCsvDoc4.id === legacyCsvDocId && legacyCsvDoc4.revisionNo === 4, '旧档 CSV 升级 v4 后修订号异常');
    assert(legacyCsvDoc4.revisionId !== legacyCsvFixture.revV1 && legacyCsvDoc4.revisionId !== legacyCsvRev2, '旧档 CSV 新 v4 修订标识与旧格式碰撞');
    const legacyCsvArch4 = legacyCsvState4.ws.sourceArchive.filter((a) => a.sourceId === legacyCsvDocId && a.reason === 'source_revision_update');
    const legacyCsvA1 = legacyCsvArch4.find((a) => a.revisionNo === 1);
    const legacyCsvA2 = legacyCsvArch4.find((a) => a.revisionNo === 2);
    const legacyCsvA3 = legacyCsvArch4.find((a) => a.revisionNo === 3);
    assert(legacyCsvArch4.length === 3 && legacyCsvA1 && legacyCsvA2 && legacyCsvA3, `旧档 CSV 升级 v4 未保留 v1/v2/v3 三条归档：${JSON.stringify(legacyCsvArch4.map((a) => a.revisionNo))}`);
    assert(legacyCsvA1.key === legacyCsvFixture.archV1.key && legacyCsvA2.key === legacyCsvFixture.archV2.key, '旧档 CSV 升级 v4 改写了旧归档键');
    assert(new Set(legacyCsvArch4.map((a) => a.key)).size === 3, '旧档 CSV 升级 v4 新旧归档键碰撞');
    assert(legacyCsvA1.revisionId === legacyCsvFixture.revV1 && legacyCsvA2.revisionId === legacyCsvRev2 && legacyCsvA3.revisionId === legacyCsvFixture.revV1, '旧档 CSV v1/v2/v3 修订标识未按原样保留');
    assert(legacyCsvA1.readerText === legacyCsvV1Text && legacyCsvA2.readerText === legacyCsvV2Text && legacyCsvA3.readerText === legacyCsvV1Text, '旧档 CSV v1/v2/v3 归档正文不完整');

    await clickTab('问答');
    await clickFreqTrace(0, '旧档 CSV v4 旧推演追溯');
    await waitArchiveFor('旧档 CSV v4 旧推演回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    await clickFreqTrace(1, '旧档 CSV v4 v3 推演追溯');
    await waitArchiveFor('旧档 CSV v4 v3 推演回读 v3', { title: '抽检旧档表', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(1, '旧档 CSV v4 旧笔记 v1');
    await waitArchiveFor('旧档 CSV v4 旧笔记回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 CSV v4 旧笔记 v2');
    await waitArchiveFor('旧档 CSV v4 旧笔记回读 v2', { title: '抽检旧档表', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clickSelector('.excerpt-row .excerpt-actions .btn-link', '旧档 CSV v4 旧摘录看原文', 320);
    await waitArchiveFor('旧档 CSV v4 旧摘录回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clearToast();

    const legacyCsvTurnV4 = await askViaUi(legacyCsvQuestion);
    assert(legacyCsvTurnV4.count === 3 && legacyCsvTurnV4.text.includes('AI 暂时没连上，先看原文里最相关的几句'), '旧档 CSV v4 新问未返回本地结果');
    await waitFor('旧档 CSV v4 新问推演出现', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending) [data-fd-trace]').length`)) >= 3, 10000, 100);
    await clickFreqTrace(2, '旧档 CSV v4 新推演追溯');
    await waitFor('旧档 CSV v4 当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 8000, 80);
    const legacyCsvReaderV4 = await readReader();
    assert(legacyCsvReaderV4 && legacyCsvReaderV4.revisionNo === '4' && legacyCsvReaderV4.text.includes('652') && !legacyCsvReaderV4.text.includes('406') && !legacyCsvReaderV4.text.includes('781'), `旧档 CSV v4 新问推演未追溯当前 652：${JSON.stringify(legacyCsvReaderV4)}`);
    await backToList();
    await clearToast();
    ok('旧档 CSV 升级 v4 652：v1/v2/v3 归档逐条保留并可打开，旧推演/笔记/摘录回读各自版本，新问推演只追溯当前 652');

    // 刷新后 CSV 旧档保持
    await sleep(350);
    await send('Page.reload', { ignoreCache: true });
    await waitLegacyReload(legacyCsvName, '抽检旧档表', 4, '旧档 CSV 刷新恢复到 v4');
    await waitFor('旧档 CSV 刷新后回合恢复', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 3, 12000, 100);
    const legacyCsvReloadState = await activeState();
    const legacyCsvReloadArch = legacyCsvReloadState.ws.sourceArchive.filter((a) => a.sourceId === legacyCsvDocId && a.reason === 'source_revision_update');
    assert(legacyCsvReloadArch.length === 3 && [1, 2, 3].every((no) => legacyCsvReloadArch.some((a) => a.revisionNo === no)), '旧档 CSV 刷新后归档丢失');
    await clickTab('问答');
    await clickFreqTrace(0, '旧档 CSV 刷新后旧推演追溯');
    await waitArchiveFor('旧档 CSV 刷新后旧推演回读 v1', { title: '抽检旧档表', version: 1, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('问答');
    await clickFreqTrace(1, '旧档 CSV 刷新后 v3 推演追溯');
    await waitArchiveFor('旧档 CSV 刷新后 v3 推演回读 v3', { title: '抽检旧档表', version: 3, includes: ['406'], excludes: ['781', '652'] });
    await backToList();
    await clickTab('笔记');
    await clickNoteSourceVersion(2, '旧档 CSV 刷新后旧笔记 v2');
    await waitArchiveFor('旧档 CSV 刷新后 v2 归档回读', { title: '抽检旧档表', version: 2, includes: ['781'], excludes: ['406', '652'] });
    await backToList();
    await clearToast();
    ok('旧档 CSV 刷新：v1/v2/v3 归档保持，刷新后旧推演继续回读各自版本');

    // 跨本隔离与切回后只查当前版
    await switchNotebook(legacyMissName);
    const legacyCsvCrossLeft = await readLeft();
    assert(!legacyCsvCrossLeft.docs.some((d) => d.title === '抽检旧档表'), '旧档 CSV 跨本后串入他本');
    await switchNotebook(legacyCsvName);
    await waitLegacyReload(legacyCsvName, '抽检旧档表', 4, '跨本切回旧档 CSV');
    const legacyCsvBackState = await activeState();
    assert(legacyCsvBackState.ws.sourceArchive.filter((a) => a.sourceId === legacyCsvDocId && a.reason === 'source_revision_update').length === 3, '跨本切回旧档 CSV 归档缺失');
    await clickTab('问答');
    const legacyCsvCrossTurn = await askViaUi(legacyCsvQuestion);
    assert(legacyCsvCrossTurn.count === 4 && legacyCsvCrossTurn.text.includes('AI 暂时没连上，先看原文里最相关的几句'), '旧档 CSV 跨本切回后新问异常');
    await waitFor('旧档 CSV 跨本新问推演出现', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending) [data-fd-trace]').length`)) >= 4, 10000, 100);
    await clickFreqTrace(3, '旧档 CSV 跨本新问推演追溯');
    await waitFor('旧档 CSV 跨本当前阅读器出现', async () => Boolean(await evaluate(`Boolean(document.querySelector('.reader'))`)), 8000, 80);
    const legacyCsvCrossReader = await readReader();
    assert(legacyCsvCrossReader && legacyCsvCrossReader.revisionNo === '4' && legacyCsvCrossReader.text.includes('652') && !legacyCsvCrossReader.text.includes('406') && !legacyCsvCrossReader.text.includes('781'), '旧档 CSV 跨本新问推演不是当前 v4 652');
    await backToList();
    await clearToast();
    ok('旧档 CSV 跨本：不串资料/归档，切回后旧档保持且新问推演只追溯当前 652');

    assert(!apiRequests.some((item) => item.path.startsWith('/api/chat')), `不应发起生成请求：${JSON.stringify(apiRequests)}`);
    assert(!server.logs().includes('"/api/chat"'), '服务端日志不应出现生成请求');
    assert(pageErrors.length === 0, `页面异常：${pageErrors.join(' | ')}`);
    assert(guard.violations.length === 0, `出现外部请求：${JSON.stringify(guard.violations)}`);
    ok('全程无外联、无页面异常、无生成请求', `${steps.length} 项通过`);
    console.log(`[R2 修订复修本机回环] 冒烟完成：${steps.length} 项全部通过（本地无头浏览器模拟，不是实体机结果）`);
  } finally {
    if (cdp) cdp.close();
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
  console.error(`[R2 修订复修本机回环] 失败：${err?.stack || err}`);
  process.exit(1);
});
