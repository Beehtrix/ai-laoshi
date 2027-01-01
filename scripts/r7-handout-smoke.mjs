// 循页 R7-2 逐页讲义与单页信息图本机回环冒烟：仅访问 127.0.0.1，仅用自创演示资料，不联网、不读仓外材料。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard, withReloadWait } from './smoke-test.mjs';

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

async function waitFor(description, check, timeout = 15000, interval = 70) {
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
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-handout-'));
  const profileDir = path.join(tmpDir, 'profile');
  const downloadDir = path.join(tmpDir, 'downloads');
  await fsp.mkdir(profileDir, { recursive: true });
  await fsp.mkdir(downloadDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const steps = [];
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R7-2 冒烟] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };
  const downloaded = () =>
    fs.readdirSync(downloadDir).filter((name) => name.endsWith('.html') || name.endsWith('.md')).sort();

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
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: false });
    } catch {
      // 旧版本浏览器会回退到 Page.setDownloadBehavior
    }
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = withReloadWait((method, params) => cdp.send(method, params, sessionId));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    try {
      await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    } catch {
      // 已在浏览器级设置
    }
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
          // 已记录
        }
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
        const description = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '未知页面异常';
        throw new Error(`页面求值失败：${description}`);
      }
      return res.result?.value;
    };
    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(20);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const clickSelector = async (selector, label = selector, settle = 150) => {
      const hit = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'missing' };
        if (el.disabled) return { error: 'disabled' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || el.contains(target) || target.contains(el))), cls: target && typeof target.className === 'string' ? target.className.slice(0, 80) : '' };
      })()`);
      if (!hit || hit.error) throw new Error(`目标不可点击：${label} ${JSON.stringify(hit)}`);
      if (!hit.hit) throw new Error(`目标被遮挡：${label} ${JSON.stringify(hit)}`);
      await mouseClick(hit.x, hit.y);
      await sleep(settle);
    };
    const key = async (type, keyName, code, vk, modifiers = 0) => {
      await send('Input.dispatchKeyEvent', { type, key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    };
    const pressEsc = async () => {
      await key('keyDown', 'Escape', 'Escape', 27);
      await key('keyUp', 'Escape', 'Escape', 27);
      await sleep(140);

    };
    const typeInto = async (selector, text, replace = true) => {
      const focused = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.focus();
        if (${replace} && typeof el.select === 'function') el.select();
        return document.activeElement === el;
      })()`);
      if (!focused) throw new Error(`无法聚焦输入框：${selector}`);
      if (replace) {
        await key('keyDown', 'a', 'KeyA', 65, 2);
        await key('keyUp', 'a', 'KeyA', 65, 2);
      }
      await send('Input.insertText', { text });
      await sleep(160);
    };
    const waitApp = async () => {
      await waitFor(
        '应用加载完成',
        async () =>
          await evaluate(`(() => {
            if (document.readyState !== 'complete') return false;
            if (!document.querySelector('.app') || document.querySelector('.app-loading')) return false;
            return Boolean(document.querySelector('.topbar') && document.querySelector('.left-panel'));
          })()`),
      );
    };
    const openExperiments = async () => {
      if (!await evaluate(`document.querySelector('[data-experiments]').open`)) {
        await clickSelector('[data-experiments] > summary', '更多 · 实验', 120);
      }
      await waitFor('实验区展开', async () => await evaluate(`Boolean(document.querySelector('[data-experiments][open]'))`));
    };
    const startHandoutFromMenu = async () => {
      await openExperiments();
      await clickSelector('[data-create-handout="true"]', '新建逐页讲义', 20);
    };
    const cancelRunningHandout = async () => {
      await waitFor(
        '任务进入真实阶段',
        async () =>
          await evaluate(`(() => {
            const card = document.querySelector('[data-handout-job]');
            return Boolean(card) && ['running', 'queued'].includes(card.getAttribute('data-job-status')) && Boolean(card.querySelector('[data-handout-job-cancel]'));
          })()`),
        8000,
        30,
      );
      await evaluate(`document.querySelector('[data-handout-job-cancel]')?.click()`);
      await sleep(40);
      await waitFor(
        '取消后保留临时副本',
        async () =>
          await evaluate(`(() => {
            const card = document.querySelector('[data-handout-job]');
            return Boolean(card) && card.getAttribute('data-job-status') === 'cancelled' &&
              Boolean(card.querySelector('[data-handout-job-resume]')) &&
              Boolean(card.querySelector('[data-handout-job-delete-temp]'));
          })()`),
        5000,
        30,
      );
    };

    await send('Page.navigate', { url: server.baseUrl });
    await waitApp();
    await waitFor(
      '自创演示资料加载',
      async () => await evaluate(`document.querySelectorAll('.left-panel .doc-row').length > 0`),
      10000,
    );
    let initial = await evaluate(`(() => ({
      checked: document.querySelectorAll('.left-panel [role="checkbox"][aria-checked="true"]').length,
      docs: document.querySelectorAll('.left-panel .doc-row').length,
      sixCells: document.querySelectorAll('.six-grid > .six-cell').length,
      sixText: document.querySelector('.six-grid')?.textContent || '',
    }))()`);
    if (initial.checked < 1) {
      await clickSelector('.left-panel .scope-toggle', '全选自创演示资料', 180);
      initial = await evaluate(`(() => ({
        checked: document.querySelectorAll('.left-panel [role="checkbox"][aria-checked="true"]').length,
        docs: document.querySelectorAll('.left-panel .doc-row').length,
        sixCells: document.querySelectorAll('.six-grid > .six-cell').length,
        sixText: document.querySelector('.six-grid')?.textContent || '',
      }))()`);
    }
    if (initial.checked < 1) throw new Error('自创演示资料未能勾选，无法测试');
    if (initial.sixCells !== 4 || initial.sixText.includes('逐页讲义') || initial.sixText.includes('单页信息图')) {
      throw new Error(`右栏四格被挤占：${JSON.stringify(initial)}`);
    }
    ok('右栏四格研学室保持 4 格未被挤占', `checked=${initial.checked}/${initial.docs}`);

    // 实验区 → 取消 → 删除临时副本
    await startHandoutFromMenu();
    await cancelRunningHandout();
    const cancelInfo = await evaluate(`(() => {
      const card = document.querySelector('[data-handout-job]');
      return {
        kind: card?.getAttribute('data-job-kind'),
        stages: card?.querySelectorAll('[data-stage]').length,
        done: card?.querySelectorAll('[data-stage-status="done"]').length,
        text: card?.textContent.includes('临时副本已保留'),
      };
    })()`);
    if (cancelInfo.kind !== 'handout' || cancelInfo.stages !== 4 || !cancelInfo.text) {
      throw new Error(`阶段任务初始状态异常：${JSON.stringify(cancelInfo)}`);
    }
    await clickSelector('[data-handout-job-delete-temp]', '删除临时副本', 120);
    await waitFor(
      '临时副本删除后任务消失且仅剩预制示例讲义',
      async () =>
        await evaluate(`!document.querySelector('[data-handout-job]') && document.querySelector('[data-handout-page-root]')?.getAttribute('data-handout-provenance') === 'preset'`),
    );
    ok('实验区启动逐页讲义，4 个真实阶段可见；取消保留临时副本，可删除且不产生成果', `已完成阶段=${cancelInfo.done}`);

    // 再次新建 → 取消 → 续做至完成
    await startHandoutFromMenu();
    await cancelRunningHandout();
    await sleep(260);
    await clickSelector('[data-handout-job-resume]', '续做任务', 40);
    await waitFor(
      '续做完成并生成逐页讲义',
      async () =>
        await evaluate(`!document.querySelector('[data-handout-job]') && document.querySelectorAll('[data-handout-page]').length === 4`),
      12000,
    );
    const handoutInfo = await evaluate(`(() => {
      const pages = Array.from(document.querySelectorAll('[data-handout-page]'));
      const checks = Array.from(document.querySelectorAll('[data-handout-check]')).map((el) => [el.getAttribute('data-handout-check'), el.getAttribute('data-check-ok')]);
      return {
        pages: pages.length,
        editableFields: document.querySelectorAll('[data-handout-edit]').length,
        evidenceRows: document.querySelectorAll('[data-handout-evidence-index] .handout-index-row').length,
        checks,
        hasLayouts: document.querySelectorAll('[data-handout-layout]').length === 2,
      };
    })()`);
    if (handoutInfo.pages !== 4 || handoutInfo.evidenceRows < 1 || !handoutInfo.hasLayouts || !handoutInfo.editableFields) {
      throw new Error(`讲义界面不完整：${JSON.stringify(handoutInfo)}`);
    }
    if (handoutInfo.checks.length !== 5 || handoutInfo.checks.some(([, ok]) => ok !== 'true')) {
      throw new Error(`讲义自检未全部通过：${JSON.stringify(handoutInfo.checks)}`);
    }
    ok('续做后生成 4 页可编辑讲义与证据索引，5 项回读自检通过', `证据=${handoutInfo.evidenceRows}`);

    // 编辑、单页重做、两种版式
    await typeInto('[data-handout-page="2"] [data-handout-edit="page-title"]', '第二页手改标题');
    await typeInto('[data-handout-page="1"] [data-handout-edit="page-title"]', '第一页手改标题');
    const beforeRedo = await evaluate(`(() => ({
      p1: document.querySelector('[data-handout-page="1"] [data-handout-edit="page-title"]')?.value,
      p2: document.querySelector('[data-handout-page="2"] [data-handout-edit="page-title"]')?.value,
    }))()`);
    if (beforeRedo.p1 !== '第一页手改标题' || beforeRedo.p2 !== '第二页手改标题') {
      throw new Error(`页面标题编辑未生效：${JSON.stringify(beforeRedo)}`);
    }
    await clickSelector('[data-handout-redo-page="1"]', '单页重做第 1 页', 220);
    const afterRedo = await evaluate(`(() => ({
      p1: document.querySelector('[data-handout-page="1"] [data-handout-edit="page-title"]')?.value,
      p2: document.querySelector('[data-handout-page="2"] [data-handout-edit="page-title"]')?.value,
    }))()`);
    if (afterRedo.p1 === '第一页手改标题' || afterRedo.p2 !== '第二页手改标题') {
      throw new Error(`单页重做影响范围不正确：${JSON.stringify(afterRedo)}`);
    }
    await clickSelector('[data-handout-layout="paper-margin"]', '切换边注工作纸版', 160);
    const layoutInfo = await evaluate(`(() => ({
      marginApplied: document.querySelector('[data-handout-page="1"]')?.classList.contains('layout-paper-margin') === true,
      pressed: document.querySelector('[data-handout-layout="paper-margin"]')?.getAttribute('aria-pressed') === 'true',
    }))()`);
    if (!layoutInfo.marginApplied || !layoutInfo.pressed) throw new Error(`版式切换失败：${JSON.stringify(layoutInfo)}`);
    ok('可编辑页标题/正文与证据索引保留；单页重做仅重置第 1 页；两种纸本版式可切换');

    // 导出离线 HTML 并真实下载回读
    const beforeDownloads = downloaded();
    await clickSelector('[data-handout-export-html="true"]', '导出讲义离线 HTML', 200);
    await waitFor('讲义离线 HTML 下载完成', async () => downloaded().length > beforeDownloads.length, 8000);
    const handoutHtmlFile = downloaded().find((name) => !beforeDownloads.includes(name));
    const handoutHtml = fs.readFileSync(path.join(downloadDir, handoutHtmlFile), 'utf8');
    const handoutChecks = {
      chinese: handoutHtml.includes('第二页手改标题') && !handoutHtml.includes('\uFFFD'),
      sources: handoutHtml.includes('《') && handoutHtml.includes('证据索引') && /v\d/.test(handoutHtml) && /revisionId/.test(handoutHtml),
      units: /\d+(?:\.\d+)?\s*(?:%|条|件|分钟|kPa|MPa|°C)/.test(handoutHtml) && handoutHtml.includes('0%'),
      provenance: handoutHtml.includes('未调用在线模型') && handoutHtml.includes('生成标识') && handoutHtml.includes('来源标识') && !/https?:\/\//i.test(handoutHtml),
      clipping: handoutHtml.includes('@page') && !/overflow\s*:\s*hidden/i.test(handoutHtml) && handoutHtml.includes('layout-paper-margin'),
    };
    if (Object.values(handoutChecks).some((value) => !value)) {
      throw new Error(`讲义离线导出回读失败：${JSON.stringify(handoutChecks)}`);
    }
    ok('讲义离线 HTML 真实下载回读：中文、来源版本、单位、生成标识与裁切样式通过', handoutHtmlFile);

    // 负例：超长正文触发裁切风险并阻止导出
    const longBody = '超长正文'.repeat(180);
    await typeInto('[data-handout-page="1"] [data-handout-edit="block-body"]', longBody);
    await waitFor(
      '裁切风险自检变为待修正',
      async () => await evaluate(`document.querySelector('[data-handout-check="clipping"]')?.getAttribute('data-check-ok') === 'false'`),
    );
    const beforeBlockedDownload = downloaded().length;
    await clickSelector('[data-handout-export-html="true"]', '裁切风险下尝试导出', 300);
    if (downloaded().length !== beforeBlockedDownload) {
      throw new Error('裁切风险下仍导出了文件');
    }
    await clickSelector('[data-handout-redo-page="1"]', '重做恢复第 1 页', 240);
    await waitFor(
      '重做后裁切自检恢复',
      async () => await evaluate(`document.querySelector('[data-handout-check="clipping"]')?.getAttribute('data-check-ok') === 'true'`),
    );
    await clickSelector('[data-handout-layout="paper-classic"]', '切回双栏讲义版', 160);
    const classicBack = await evaluate(`document.querySelector('[data-handout-page="1"]')?.classList.contains('layout-paper-classic') === true`);
    if (!classicBack) throw new Error('未能切回双栏讲义版');
    ok('超长编辑被裁切自检拦下并阻止导出；单页重做后恢复通过');

    // 命令面板入口
    await key('keyDown', 'k', 'KeyK', 75, 2);
    await key('keyUp', 'k', 'KeyK', 75, 2);
    await waitFor('命令面板打开', async () => await evaluate(`Boolean(document.querySelector('.palette, [role="dialog"]'))`));
    await send('Input.insertText', { text: '单页信息图' });
    await waitFor(
      '命令面板出现信息图入口',
      async () =>
        await evaluate(`Array.from(document.querySelectorAll('.palette-row')).some((el) => el.textContent.includes('新建单页信息图'))`),
    );
    await pressEsc();
    ok('命令面板可检索到「新建单页信息图」入口');

    // 单页信息图
    await openExperiments();
    await clickSelector('[data-create-infographic="true"]', '新建单页信息图', 40);
    await waitFor(
      '单页信息图生成完成',
      async () => await evaluate(`!document.querySelector('[data-handout-job]') && Boolean(document.querySelector('[data-infographic-sheet]'))`),
      12000,
    );
    const info = await evaluate(`(() => {
      const sheet = document.querySelector('[data-infographic-sheet]');
      const metrics = Array.from(sheet.querySelectorAll('[data-infographic-metric]')).map((el) => ({
        value: el.getAttribute('data-metric-value'),
        unit: el.getAttribute('data-metric-unit'),
      }));
      const checks = Array.from(document.querySelectorAll('[data-infographic-check]')).map((el) => el.getAttribute('data-check-ok'));
      return {
        metrics,
        checks,
        hasPrint: Boolean(document.querySelector('[data-infographic-print="true"]')),
        evidence: sheet.querySelectorAll('.info-evidence li').length,
        text: sheet.textContent || '',
      };
    })()`);
    if (info.metrics.length < 2 || !info.metrics.some((m) => m.unit === '%' || m.unit === '条')) {
      throw new Error(`单页信息图指标异常：${JSON.stringify(info.metrics)}`);
    }
    if (info.checks.length !== 5 || info.checks.some((v) => v !== 'true') || !info.hasPrint || info.evidence < 1) {
      throw new Error(`单页信息图自检/打印入口异常：${JSON.stringify(info)}`);
    }
    const beforeInfoDownload = downloaded();
    await clickSelector('[data-infographic-export-html="true"]', '导出信息图离线 HTML', 200);
    await waitFor('信息图离线 HTML 下载完成', async () => downloaded().length > beforeInfoDownload.length, 8000);
    const infoFile = downloaded().find((name) => !beforeInfoDownload.includes(name));
    const infoHtml = fs.readFileSync(path.join(downloadDir, infoFile), 'utf8');
    const infoChecks = {
      chinese: infoHtml.includes('单页信息图') && !infoHtml.includes('\uFFFD'),
      sources: infoHtml.includes('证据索引') && /revisionId/.test(infoHtml) && infoHtml.includes('《'),
      units: /\d+(?:\.\d+)?\s*(?:%|条)/.test(infoHtml) && infoHtml.includes('0%'),
      provenance: infoHtml.includes('未调用在线模型') && infoHtml.includes('生成标识') && !/https?:\/\//i.test(infoHtml),
      clipping: infoHtml.includes('@page') && infoHtml.includes('info-sheet') && !/overflow\s*:\s*hidden/i.test(infoHtml),
    };
    if (Object.values(infoChecks).some((value) => !value)) {
      throw new Error(`信息图离线导出回读失败：${JSON.stringify(infoChecks)}`);
    }
    ok('独立单页信息图展示真实指标/单位与证据索引，可打印按钮存在，离线 HTML 下载回读通过', `${info.metrics.length} 个指标`);

    // 刷新回读
    await send('Page.reload');
    await waitApp();
    await waitFor(
      '刷新后保留讲义与信息图标签及成果',
      async () =>
        await evaluate(`(() => {
          const tabs = Array.from(document.querySelectorAll('.tab')).map((el) => el.textContent || '').join(' ');
          return tabs.includes('逐页讲义') && tabs.includes('单页信息图') &&
            document.querySelectorAll('.six-grid > .six-cell').length === 4;
        })()`),
    );
    const persisted = await evaluate(`Boolean(document.querySelector('[data-infographic-sheet]')) || Array.from(document.querySelectorAll('.tab')).some((el) => (el.textContent || '').includes('单页信息图'))`);
    if (!persisted) throw new Error('刷新后未保留信息图');
    ok('刷新后逐页讲义与单页信息图标签和成果保留，四格未变');

    if (guard.violations.length > 0) throw new Error(`出现非本机或违规请求：${JSON.stringify(guard.violations)}`);
    if (pageErrors.length > 0) throw new Error(`页面异常：${JSON.stringify(pageErrors)}`);
    console.log(`[R7-2 冒烟] 全部通过：${steps.length} 组真实界面操作；违规外联 0；页面异常 0`);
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
  console.error(`[R7-2 冒烟] 失败：${err?.message || err}`);
  process.exitCode = 1;
});
