// R7-6 首次打开本机回环冒烟：无凭据降级、干净示例入口、预制身份/日期/出处、
// 问答/音频缺口、预制与陌生资料分离、单会话预算与启动时间。
// 仅访问 127.0.0.1，仅用项目原创演示资料，不联网、不读仓外材料、不调用付费接口。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard } from './smoke-test.mjs';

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
  const startedAt = Date.now();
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
        if (typeof status.sessionBudgetRemaining !== 'number' || typeof status.sessionBudget !== 'number') {
          throw new Error('本机服务缺少单会话预算字段，拒绝继续');
        }
        return { baseUrl, readyMs: Date.now() - startedAt, logs: () => logs, stop: () => proc.kill() };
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

const READ_DB = `(async () => {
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
  const kv = await new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get('xunye.meta.activeNotebook');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  const workspaces = await getAll('nb_workspaces');
  const notebooks = await getAll('notebooks');
  const docs = await getAll('nb_docs');
  const caches = await getAll('nb_cache');
  db.close();
  return {
    activeId: kv && kv.value,
    notebooks: notebooks.map((n) => ({ id: n.id, name: n.name, isDefault: Boolean(n.isDefault), allowDemoSeed: Boolean(n.allowDemoSeed) })),
    workspaces: workspaces.map((w) => ({
      notebookId: w.notebookId,
      seededAt: w.workspace && w.workspace.seededAt,
      preset: w.workspace && w.workspace.preset,
      checkedDocIds: (w.workspace && w.workspace.checkedDocIds) || [],
      qaTurns: (w.workspace && w.workspace.qaTurns && w.workspace.qaTurns.length) || 0,
      artifacts: (w.workspace && w.workspace.artifacts) || [],
      outlineProvenance: w.workspace && w.workspace.outline && w.workspace.outline.provenance,
      lectureProvenance: w.workspace && w.workspace.lecture && w.workspace.lecture.provenance,
      cards: (w.workspace && w.workspace.cards) || [],
      handouts: (w.workspace && w.workspace.handouts) || [],
      infographics: (w.workspace && w.workspace.infographics) || [],
      videoOverviews: (w.workspace && w.workspace.videoOverviews) || [],
      controlledExercises: (w.workspace && w.workspace.controlledExercises) || [],
      reports: (w.workspace && w.workspace.reports) || [],
      compare: (w.workspace && w.workspace.compare) || null,
    })),
    docs: docs.map((d) => ({ id: d.id, notebookId: d.notebookId, source: d.source, title: d.title })),
    caches: caches.map((c) => ({ notebookId: c.notebookId, key: c.key || c.id || '' })),
  };
})()`;

async function run() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('缺少 dist/index.html，请先执行 npm run build');
  }
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Chrome/Edge');
  const server = await startLocalServer();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-first-open-'));
  const profileDir = path.join(tmpDir, 'profile');
  await fsp.mkdir(profileDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const apiRequests = [];
  const steps = [];
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R7-6 本机回环] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  try {
    console.log(`[R7-6 本机回环] 服务启动就绪耗时 ${server.readyMs}ms`);
    assert(server.readyMs < 5000, `服务启动过慢：${server.readyMs}ms`);
    ok('本机服务无凭据降级启动并具备单会话预算字段', `启动 ${server.readyMs}ms`);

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
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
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
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(20);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const clickSelector = async (selector, label = selector, settle = 180) => {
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
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };

    const navStartedAt = Date.now();
    await send('Page.navigate', { url: `${server.baseUrl}/` });
    await waitFor(
      '首次打开加载四份原创演示资料',
      async () => (await evaluate(`document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length`)) === 4,
      20000,
      100,
    );
    const firstOpenMs = Date.now() - navStartedAt;
    console.log(`[R7-6 本机回环] 首次打开到四份演示资料就绪 ${firstOpenMs}ms`);
    assert(firstOpenMs < 12000, `首次打开过慢：${firstOpenMs}ms`);
    ok('首次打开加载四份原创演示资料并进入无凭据本地模式', `首次就绪 ${firstOpenMs}ms`);

    const dom = await evaluate(`(() => {
      const summary = document.querySelector('[data-preset-summary="true"]');
      const presetRows = Array.from(document.querySelectorAll('[data-preset-artifact]'));
      const presetTags = Array.from(document.querySelectorAll('[data-artifact-group="preset"] .tag'));
      return {
        statusText: document.querySelector('[data-qa-service="offline"]')?.textContent || '',
        presetGroup: document.querySelectorAll('[data-doc-group="preset"]').length,
        presetDocCount: document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length,
        personalDocCount: document.querySelectorAll('.doc-row[data-doc-origin="other"]').length,
        otherGroupCount: document.querySelectorAll('[data-doc-group="other"]').length,
        summaryText: summary?.textContent || '',
        hasQaGap: Boolean(document.querySelector('[data-preset-gap="qa"]')),
        hasAudioGap: Boolean(document.querySelector('[data-preset-gap="audio"]')),
        presetKinds: presetRows.map((el) => el.getAttribute('data-preset-artifact')),
        presetTitles: presetRows.map((el) => el.textContent || ''),
        presetTagTexts: presetTags.map((el) => el.textContent || ''),
        recentArtifactCount: document.querySelectorAll('.artifact-row').length,
      };
    })()`);
    assert(dom.statusText.includes('AI 暂时没连上'), `提问区未说明 AI 连接不可用：${dom.statusText}`);
    assert(dom.presetGroup === 0 && dom.presetDocCount === 4 && dom.personalDocCount === 0, '仅有四份示例资料时应省去分组标题');
    assert(dom.otherGroupCount === 0, '首次打开不应出现陌生资料分组');
    assert(dom.summaryText.includes('示例生成于') && /\d{4}-\d{2}-\d{2}/.test(dom.summaryText), `预制摘要缺少预制身份或真实日期：${dom.summaryText}`);
    for (const title of ['筛查规则复盘笔记', '错题复盘三步法', '抽检记录_100条', '复盘记录样张']) {
      assert(dom.summaryText.includes(`《${title}》`), `预制摘要缺少出处《${title}》`);
    }
    assert(dom.hasQaGap && dom.hasAudioGap, '预制摘要缺少问答/音频缺口说明');
    for (const kind of ['outline', 'lecture', 'cards', 'compare', 'handout', 'infographic', 'video', 'exercise', 'report']) {
      assert(dom.presetKinds.includes(kind), `预制产物列表缺少 ${kind}`);
    }
    assert(dom.presetTagTexts.length > 0 && dom.presetTagTexts.every((text) => text.includes('示例（') && /\d{4}-\d{2}-\d{2}/.test(text)), `预制产物标签缺少预制身份/日期：${JSON.stringify(dom.presetTagTexts)}`);
    ok('预制产物标明预制身份、真实生成日期与出处，问答/音频缺口可见', `${dom.presetKinds.length} 项预制产物`);

    const dbState = await evaluate(READ_DB);
    const activeId = dbState.activeId;
    const activeWs = dbState.workspaces.find((w) => w.notebookId === activeId);
    assert(activeWs, '未找到当前学习本工作区');
    assert(activeWs.seededAt > 0 && activeWs.preset && activeWs.preset.seededAt === activeWs.seededAt, '预制清单缺少真实 seededAt');
    assert(activeWs.qaTurns === 0, '预制问答必须保持为空缺口');
    assert(activeWs.checkedDocIds.length === 4 && activeWs.checkedDocIds.every((id) => id.startsWith('demo-')), '预制检索范围应仅含四份演示资料');
    assert(activeWs.artifacts.length >= 9 && activeWs.artifacts.every((a) => a.provenance === 'preset' && a.createdAt === activeWs.seededAt && a.sourceTitles?.length === 4), '预制产物必须全部带 preset、真实日期与出处');
    assert(activeWs.outlineProvenance === 'preset' && activeWs.lectureProvenance === 'preset' && activeWs.cards.every((c) => c.provenance === 'preset'), '文字预制产物身份不正确');
    assert(activeWs.handouts.length === 1 && activeWs.handouts[0].provenance === 'preset' && activeWs.handouts[0].createdAt === activeWs.seededAt, '预制讲义身份/日期不正确');
    assert(activeWs.infographics.length === 1 && activeWs.infographics[0].provenance === 'preset', '预制信息图身份不正确');
    assert(activeWs.compare && activeWs.compare.provenance === 'preset', '预制对照表身份不正确');
    assert(activeWs.reports.length === 4 && activeWs.reports.every((r) => r.provenance === 'preset' && r.createdAt === activeWs.seededAt), '预制报告身份/日期不正确');
    assert(activeWs.videoOverviews.length === 1 && activeWs.videoOverviews[0].provenance === 'preset' && activeWs.videoOverviews[0].status === 'storyboard_draft', '预制视频应为无音轨分镜草稿');
    assert(!activeWs.videoOverviews[0].narration && !activeWs.videoOverviews[0].video, '预制视频不得包含伪造旁白或音频字节');
    assert(activeWs.controlledExercises.length === 1 && activeWs.controlledExercises[0].provenance === 'preset', '预制受控练习身份不正确');
    const presetGaps = activeWs.preset.gaps || [];
    assert(presetGaps.some((gap) => gap.kind === 'qa') && presetGaps.some((gap) => gap.kind === 'audio'), '预制清单缺少问答/音频缺口');
    const activeDocs = dbState.docs.filter((d) => d.notebookId === activeId);
    assert(activeDocs.length === 4 && activeDocs.every((d) => d.source === 'demo'), '演示资料应仅四份且来源为 demo');
    const audioCacheHits = dbState.caches.filter((c) => /audio|mp3|wav|base64/i.test(`${c.key}`));
    assert(audioCacheHits.length === 0, `首次打开不应预置音频缓存：${JSON.stringify(audioCacheHits)}`);
    ok('工作区数据核验：预制身份/日期/出处一致，问答为空、音频无伪造字节');

    // 无凭据自由提问：诚实本地原文检索，不发送生成请求
    await clickSelector('[data-qa-empty-sample]', '先看示例', 180);
    await clickSelector('.qa-suggestion[data-qa-suggestion="2"]', '示例问题', 300);
    await waitFor('本地检索回答生成', async () => (await evaluate(`document.querySelectorAll('.qa-turn:not(.qa-turn-pending)').length`)) === 1, 12000, 100);
    const answer = await evaluate(`document.querySelector('.qa-turn:not(.qa-turn-pending)')?.textContent || ''`);
    assert(answer.includes('AI 暂时没连上，先看原文里最相关的几句'), `无凭据回答未标明本地原文检索：${answer.slice(0, 160)}`);
    assert(!apiRequests.some((item) => item.path.startsWith('/api/chat')), `无凭据时不应发起生成请求：${JSON.stringify(apiRequests)}`);
    assert(!server.logs().includes('"/api/chat"'), '服务端日志不应出现无凭据生成请求');
    ok('无凭据自由提问只返回本地原文检索，未发起任何生成请求');

    // 新建干净示例本：入口可用、内容干净、与旧本分开
    await clickSelector('.nb-trigger', '学习本切换');
    await waitFor('学习本弹层打开', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-pop [data-create-demo-notebook]'))`)), 5000, 80);
    await clickSelector('[data-create-demo-notebook="true"]', '新建干净示例本', 400);
    await waitFor(
      '切换到第二个干净示例本',
      async () => (await evaluate(`document.querySelector('.nb-current-pos')?.textContent || ''`)).includes('第 2 / 2 本'),
      20000,
      120,
    );
    await waitFor(
      '新示例本加载四份演示资料',
      async () => (await evaluate(`document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length`)) === 4,
      15000,
      100,
    );
    const afterDemo = await evaluate(READ_DB);
    const secondWs = afterDemo.workspaces.find((w) => w.notebookId === afterDemo.activeId);
    assert(afterDemo.activeId !== activeId, '新建示例本后应切换到新本');
    assert(afterDemo.notebooks.length === 2 && afterDemo.notebooks[1].allowDemoSeed === true, '新示例本标记不正确');
    assert(secondWs && secondWs.seededAt > 0 && secondWs.qaTurns === 0 && secondWs.artifacts.every((a) => a.provenance === 'preset'), '新示例本应含干净预制产物与空问答缺口');
    const secondDocs = afterDemo.docs.filter((d) => d.notebookId === afterDemo.activeId);
    assert(secondDocs.length === 4 && secondDocs.every((d) => d.source === 'demo'), '新示例本应只含四份原创演示资料');
    const firstWsAfter = afterDemo.workspaces.find((w) => w.notebookId === activeId);
    assert(firstWsAfter && firstWsAfter.seededAt === activeWs.seededAt && firstWsAfter.artifacts.length === activeWs.artifacts.length, '新建示例本不应改动旧学习本');
    // 切回默认本并确认数据仍在
    await clickSelector('.nb-trigger', '学习本切换');
    await waitFor('学习本弹层再次打开', async () => Boolean(await evaluate(`Boolean(document.querySelector('.nb-pop .nb-row-main'))`)), 5000, 80);
    await clickSelector('.nb-pop .nb-row:not(.is-active) .nb-row-main', '切回默认学习本', 400);
    await waitFor(
      '切回第一个学习本',
      async () => (await evaluate(`document.querySelector('.nb-current-pos')?.textContent || ''`)).includes('第 1 / 2 本'),
      15000,
      120,
    );
    await waitFor(
      '默认本四份演示资料仍在',
      async () => (await evaluate(`document.querySelectorAll('.doc-row[data-doc-origin="preset"]').length`)) === 4,
      10000,
      100,
    );
    ok('干净示例入口可用：新建示例本独立生成，切回后旧学习本数据与预制产物保持不变');

    assert(pageErrors.length === 0, `页面异常：${pageErrors.join(' | ')}`);
    assert(guard.violations.length === 0, `出现外部请求：${JSON.stringify(guard.violations)}`);
    ok('全程无外部请求、无页面异常', `${steps.length} 项通过`);
    console.log(`[R7-6 本机回环] 冒烟完成：${steps.length} 项全部通过（本地无头浏览器模拟，不是实体机结果）`);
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
  console.error(`[R7-6 本机回环] 失败：${err?.stack || err}`);
  process.exit(1);
});
