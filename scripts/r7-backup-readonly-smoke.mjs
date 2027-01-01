// 循页 R7-4 本地回环冒烟：本册备份校验恢复不覆盖原数据；受控只读副本预览、下载与离线重开抽查
// 仅访问 127.0.0.1，仅用项目自创演示资料，不联网、不读仓外材料、不调用付费接口。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestGuard } from './smoke-test.mjs';
import { verifyNotebookBackup } from '../src/lib/notebookBackup.ts';
import {
  READONLY_ALLOWLIST_FIELDS,
  READONLY_FORBIDDEN_FIELDS,
  inspectReadonlyPackHtml,
  reopenReadonlyPack,
  verifyReadonlyPack,
} from '../src/lib/readonlyPack.ts';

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
      // 忽略关闭异常
    }
  }
}

async function waitFor(description, check, timeout = 20000, interval = 70) {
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
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-backup-'));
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
    console.log(`[R7-4 冒烟] 通过：${label}${detail ? ` ${detail}` : ''}`);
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
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: false });
    } catch {
      // 旧版本浏览器会回退到 Page.setDownloadBehavior
    }
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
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
    const clickSelector = async (selector, label = selector, settle = 150) => {
      const hit = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'missing' };
        if (el.disabled) return { error: 'disabled' };
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, hit: Boolean(target && (target === el || target.contains(target) || target.closest('label') === el || el.contains(target))), cls: target && typeof target.className === 'string' ? target.className.slice(0, 80) : '' };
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
      await waitFor(
        '自创演示资料加载',
        async () => await evaluate(`document.querySelectorAll('.left-panel .doc-row').length > 0`),
        10000,
      );
    };
    const ensureChecked = async () => {
      let count = await evaluate(`document.querySelectorAll('.left-panel [role="checkbox"][aria-checked="true"]').length`);
      if (count < 1) {
        await clickSelector('.left-panel .scope-toggle', '全选自创演示资料', 180);
        count = await evaluate(`document.querySelectorAll('.left-panel [role="checkbox"][aria-checked="true"]').length`);
      }
      if (count < 1) throw new Error('自创演示资料未勾选');
    };
    const openExperiments = async () => {
      if (!await evaluate(`document.querySelector('[data-experiments]').open`)) {
        await clickSelector('[data-experiments] > summary', '更多 · 实验', 120);
      }
      await waitFor('实验区展开', async () => await evaluate(`Boolean(document.querySelector('[data-experiments][open]'))`));
    };
    const waitDownload = (predicate, label, timeout = 10000) =>
      waitFor(
        label,
        async () => {
          const names = fs
            .readdirSync(downloadDir)
            .filter((name) => !name.endsWith('.crdownload') && predicate(name));
          if (names.length === 0) return null;
          const full = path.join(downloadDir, names[0]);
          return fs.statSync(full).size > 0 ? { name: names[0], full } : null;
        },
        timeout,
        100,
      );

    await send('Page.navigate', { url: server.baseUrl });
    await waitApp();
    const initial = await evaluate(`(() => ({
      sixCells: document.querySelectorAll('.six-grid > .six-cell').length,
      sixText: document.querySelector('.six-grid')?.textContent || '',
      docCount: document.querySelectorAll('.left-panel .doc-row').length,
      notebookName: document.querySelector('.nb-current-name')?.textContent || '',
    }))()`);
    if (initial.sixCells !== 4 || /本册备份|只读副本|备份|只读|分享副本/.test(initial.sixText)) {
      throw new Error(`右栏四格被挤占：${JSON.stringify(initial)}`);
    }
    ok('右栏四格研学室保持 4 格未被挤占');
    await ensureChecked();
    const originalName = initial.notebookName;
    const originalDocCount = initial.docCount;
    if (!originalName) throw new Error('未读取到当前学习本名称');

    // 一、本册备份：从学习本菜单打开，生成 JSON
    await clickSelector('.nb-trigger', '打开学习本菜单', 140);
    await clickSelector('.nb-pop [data-open-backup="true"]', '打开本册备份', 220);
    await waitFor('本册备份页打开', async () => await evaluate(`Boolean(document.querySelector('[data-backup-page-root]'))`));
    const beforeBackupFiles = new Set(fs.readdirSync(downloadDir));
    await clickSelector('[data-backup-create="true"]', '生成本册备份', 180);
    const backupFile = await waitFor(
      '本册备份 JSON 下载',
      async () => {
        const names = fs
          .readdirSync(downloadDir)
          .filter((name) => !beforeBackupFiles.has(name) && name.includes('本册备份') && name.endsWith('.json') && !name.endsWith('.crdownload'));
        if (names.length === 0) return null;
        const full = path.join(downloadDir, names[0]);
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const parsed = JSON.parse(raw);
          return parsed?.format === 'xunye-notebook-backup' ? { name: names[0], raw, parsed, full } : null;
        } catch {
          return null;
        }
      },
      10000,
      120,
    );
    const verifiedBackup = verifyNotebookBackup(backupFile.raw);
    if (!verifiedBackup.ok || !verifiedBackup.backup) throw new Error(`下载的备份未通过校验：${verifiedBackup.issues.join('；')}`);
    const backupEnvelope = verifiedBackup.backup;
    if (
      backupEnvelope.version !== 1 ||
      backupEnvelope.algorithm !== 'fnv1a-x2' ||
      !/^[0-9a-f]{16}$/.test(backupEnvelope.checksum) ||
      backupEnvelope.payload.notebook.name !== originalName ||
      backupEnvelope.summary.docCount !== originalDocCount ||
      backupEnvelope.payload.docs.length !== originalDocCount
    ) {
      throw new Error(`备份版本/摘要/内容不符合预期：${JSON.stringify(backupEnvelope.summary)}`);
    }
    const originalNotebookId = backupEnvelope.payload.notebook.id;
    const createdInfo = await evaluate(`document.querySelector('[data-backup-created-summary]')?.textContent || ''`);
    if (!createdInfo.includes(`v${backupEnvelope.version}`) || !createdInfo.includes(backupEnvelope.checksum.slice(0, 8))) {
      throw new Error(`备份生成信息未展示版本或校验和：${createdInfo}`);
    }
    ok('学习本菜单打开「本册备份」标签，生成带版本、摘要与校验和的本地 JSON 备份', `${backupFile.name} ${backupEnvelope.checksum}`);

    // 二、选择备份文件：完整性 + 冲突提示 + 不覆盖明示
    const { root } = await send('DOM.getDocument', { depth: 1 });
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-backup-file="true"]' });
    if (!nodeId) throw new Error('未找到备份文件选择控件');
    await send('DOM.setFileInputFiles', { nodeId, files: [backupFile.full] });
    await waitFor('备份预览出现', async () => await evaluate(`Boolean(document.querySelector('[data-backup-preview="true"]'))`), 10000);
    const backupPreviewInfo = await evaluate(`(() => ({
      integrity: document.querySelector('[data-backup-integrity]')?.getAttribute('data-backup-integrity'),
      integrityText: document.querySelector('[data-backup-integrity]')?.textContent || '',
      conflicts: Array.from(document.querySelectorAll('[data-backup-conflict]')).map((el) => ({
        kind: el.getAttribute('data-backup-conflict'),
        text: el.textContent || '',
      })),
      text: document.querySelector('[data-backup-preview]')?.textContent || '',
      error: document.querySelector('[data-backup-error]')?.textContent || '',
    }))()`);
    const conflictKinds = backupPreviewInfo.conflicts.map((item) => item.kind);
    if (
      backupPreviewInfo.integrity !== 'ok' ||
      !backupPreviewInfo.integrityText.includes('完整性校验通过') ||
      !backupPreviewInfo.integrityText.includes('版本 v1') ||
      !conflictKinds.includes('same_notebook_id') ||
      !conflictKinds.includes('same_notebook_name') ||
      !backupPreviewInfo.text.includes('不覆盖') ||
      backupPreviewInfo.error
    ) {
      throw new Error(`备份预览校验/冲突提示异常：${JSON.stringify(backupPreviewInfo)}`);
    }
    ok('选择备份文件后展示完整性校验通过、同本号/同名冲突提示与不覆盖说明', `冲突=${conflictKinds.join('+')}`);

    // 三、恢复为新学习本：不覆盖现有学习本与真实数据，留在原学习本显示完成提示
    await clickSelector('[data-backup-restore="true"]', '恢复为新学习本', 220);
    const restoreOutcome = await waitFor(
      '恢复结果出现',
      async () =>
        await evaluate(`(() => {
          const restored = document.querySelector('[data-backup-restored]')?.textContent || '';
          const error = document.querySelector('[data-backup-error]')?.textContent || '';
          if (restored) return { kind: 'restored', text: restored };
          if (error) return { kind: 'error', text: error };
          return null;
        })()`),
      15000,
    );
    if (restoreOutcome.kind === 'error') {
      throw new Error(`恢复失败提示：${restoreOutcome.text}`);
    }
    const restoreInfo = await evaluate(`(() => ({
      text: document.querySelector('[data-backup-restored]')?.textContent || '',
      activeName: document.querySelector('.nb-current-name')?.textContent || '',
    }))()`);
    if (
      !restoreInfo.text.includes('已恢复为新学习本') ||
      !restoreInfo.text.includes('未改动') ||
      restoreInfo.activeName !== originalName
    ) {
      throw new Error(`恢复新学习本结果异常：${JSON.stringify(restoreInfo)}`);
    }
    await clickSelector('.nb-trigger', '打开学习本切换器', 160);
    const notebookRows = await evaluate(`Array.from(document.querySelectorAll('.nb-row')).map((el) => ({
      id: el.getAttribute('data-notebook-id'),
      name: el.querySelector('.nb-row-name')?.textContent || '',
      active: el.classList.contains('is-active'),
    }))`);
    const restoredRow = notebookRows.find((row) => row.id !== originalNotebookId);
    if (
      notebookRows.length !== 2 ||
      !notebookRows.some((row) => row.id === originalNotebookId && row.name === originalName && row.active) ||
      !restoredRow ||
      !restoredRow.name.includes('恢复') ||
      restoredRow.active
    ) {
      throw new Error(`学习本列表异常（应新增副本且原学习本保留）：${JSON.stringify(notebookRows)}`);
    }
    await clickSelector(`.nb-row[data-notebook-id="${restoredRow.id}"] .nb-row-main`, '打开恢复副本核查', 200);
    await waitFor(
      '恢复副本文档与内容完整',
      async () =>
        await evaluate(`(() => {
          const trigger = document.querySelector('.nb-trigger');
          return !trigger?.disabled &&
            document.querySelector('.nb-current-name')?.textContent === ${JSON.stringify(restoredRow.name)} &&
            document.querySelectorAll('.left-panel .doc-row').length === ${originalDocCount};
        })()`),
      15000,
    );
    await clickSelector('.nb-trigger', '再次打开学习本切换器', 160);
    await clickSelector(`.nb-row[data-notebook-id="${originalNotebookId}"] .nb-row-main`, '切回原学习本', 200);
    await waitFor(
      '切回原学习本且资料数未变',
      async () =>
        await evaluate(`(() => {
          const trigger = document.querySelector('.nb-trigger');
          return !trigger?.disabled &&
            document.querySelector('.nb-current-name')?.textContent === ${JSON.stringify(originalName)} &&
            document.querySelectorAll('.left-panel .doc-row').length === ${originalDocCount};
        })()`),
      15000,
    );
    ok(
      '恢复永远新建学习本副本并保留原学习本；切到副本核对资料完整后再切回，原学习本与真实数据未被覆盖',
      `原《${originalName}》→ 副本《${restoredRow.name}》`,
    );

    // 三点五、C 轮真实界面路径：闭卷答错「命中」→ 看原句 → 换一道再试 → 答对 → 待复习少一组
    await clickSelector('.right-panel .six-grid > .six-cell:nth-child(1)', '打开闭卷自测', 200);
    await waitFor('闭卷选题页出现', async () => await evaluate(`Boolean(document.querySelector('.quiz-curtain .quiz-setup'))`));
    if (!await evaluate("document.querySelector('[data-quiz-start]').innerText === '开始 5 题' && !document.querySelector('[data-quiz-settings]').open")) throw new Error('默认应开始 5 题，调整应收起');
    await clickSelector('[data-quiz-settings] summary', '调整题型', 180);
    const onlySingle = await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.quiz-curtain .quiz-check-grid label.quiz-check-row'));
      const singleRow = rows.find((row) => row.textContent.trim() === '单选');
      if (!singleRow) return { error: 'missing-single', rows: rows.map((row) => row.textContent.trim()) };
      for (const row of rows) {
        const input = row.querySelector('input[type="checkbox"]');
        if (!input) continue;
        if (row === singleRow) {
          if (!input.checked) input.click();
        } else if (input.checked) {
          input.click();
        }
      }
      return { ok: Boolean(singleRow.querySelector('input')?.checked) };
    })()`);
    if (!onlySingle.ok) throw new Error(`未能只保留单选题型：${JSON.stringify(onlySingle)}`);
    await clickSelector('.quiz-curtain .quiz-setup-actions .btn-primary', '生成命中闭卷题', 260);
    await waitFor('闭卷题目生成', async () => await evaluate(`document.querySelectorAll('.quiz-curtain .quiz-q').length > 0`), 15000);
    const count = await evaluate("Number(document.querySelector('.quiz-progress').getAttribute('aria-valuemax'))");
    if (!(count > 0 && count <= 5)) throw new Error('题量无效');
    let hitIndex = -1;
    for (let i = 0; i < count; i++) {
      const info = await evaluate(`(() => {
        const cards = document.querySelectorAll('.quiz-q');
        if (cards.length !== 1 || cards[0].querySelector('.quiz-explain,.option-tag,.quiz-wrong-review,.cite')) return null;
        const options = Array.from(cards[0].querySelectorAll('.quiz-option'));
        const hit = cards[0].querySelector('.quiz-stem').textContent.includes('关于「命中」');
        const target = hit ? options.find(option=>!option.textContent.includes('规则提醒了，复核也确认是真实问题')) : options[0];
        if (!target) return null;
        target.click();
        return { hit, at: Number(document.querySelector('.quiz-progress').getAttribute('aria-valuenow')) };
      })()`);
      if (!info || info.at !== i+1) throw new Error('每次只能显示一道没有答案的选择题');
      if (info.hit) hitIndex = i;
      if (i + 1 < count) await clickSelector('[data-quiz-next]', '下一题', 140);
    }
    if (hitIndex < 0) throw new Error('缺少命中题');
    await waitFor('闭卷已全部作答', async () => await evaluate("Boolean(document.querySelector('[data-quiz-submit]:enabled'))"));
    await clickSelector('[data-quiz-submit="true"]', '提交闭卷答案', 260);
    await waitFor('闭卷结果与错因出现', async () => await evaluate("Boolean(document.querySelector('.quiz-curtain .quiz-result'))"));
    const showHit = async () => {
      const current = await evaluate("Number(document.querySelector('.quiz-progress').getAttribute('aria-valuenow'))");
      for (let jump = 0; jump < Math.abs(current - hitIndex - 1); jump++) {
        await clickSelector(current > hitIndex + 1 ? '[data-quiz-prev]' : '[data-quiz-next]', '回看命中', 140);
      }
      if (!await evaluate("document.querySelector('.quiz-q.is-wrong .quiz-stem')?.textContent.includes('关于「命中」')")) throw new Error('未能回到命中错题');
    };
    await showHit();
    const hitWrongInfo = await evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('.quiz-curtain .quiz-q.is-wrong')).find((item) =>
        (item.querySelector('.quiz-stem')?.textContent || '').includes('关于「命中」'),
      );
      if (!card) return { error: '命中未标记为错题' };
      const variantBtn = card.querySelector('[data-wrong-action="variant"]');
      const originalBtn = card.querySelector('[data-wrong-action="original"]');
      const wrongQuoteCount = (() => {
        const q = card.querySelector('.quiz-wrong-quote')?.textContent || '';
        return q ? card.textContent.split(q).length - 1 : 0;
      })();
      return {
        ok: true,
        variantDisabled: Boolean(variantBtn?.disabled),
        variantLabel: variantBtn?.textContent?.trim() || '',
        originalDisabled: Boolean(originalBtn?.disabled),
        wrongQuoteCount,
        resultText: document.querySelector('.quiz-result')?.textContent || '',
      };
    })()`);
    if (hitWrongInfo.error) throw new Error(JSON.stringify(hitWrongInfo));
    if (hitWrongInfo.variantDisabled || hitWrongInfo.variantLabel !== '换一道再试') {
      throw new Error(`命中错题的换一道再试不可用或未改名：${JSON.stringify(hitWrongInfo)}`);
    }
    if (!hitWrongInfo.resultText.includes('错题已放进待复习。看完原句，可以换一道再试。')) {
      throw new Error(`结果区说明未压缩：${hitWrongInfo.resultText}`);
    }
    if (hitWrongInfo.wrongQuoteCount !== 1) {
      throw new Error(`命中错题原句应出现一次，实际显示 ${hitWrongInfo.wrongQuoteCount} 次`);
    }
    const reviewCountBefore = await evaluate(`Number(document.querySelector('.review-section .right-section-head .mono')?.textContent || -1)`);
    await clickSelector('[data-result-action="first-wrong"]', '先看第一处错因', 180);
    const focusInfo = await evaluate(`(() => {
      const active = document.activeElement;
      return { isWrongCard: Boolean(active && active.classList.contains('quiz-q') && active.classList.contains('is-wrong')) };
    })()`);
    if (!focusInfo.isWrongCard) throw new Error(`先看第一处错因未聚焦首个错题：${JSON.stringify(focusInfo)}`);
    await showHit();
    const openedOriginal = await evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('.quiz-curtain .quiz-q.is-wrong')).find((item) =>
        (item.querySelector('.quiz-stem')?.textContent || '').includes('关于「命中」'),
      );
      const btn = card?.querySelector('[data-wrong-action="original"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!openedOriginal) throw new Error('未能点击命中错题的看原句');
    await waitFor('看原句进入原文阅读器', async () => await evaluate(`Boolean(document.querySelector('.left-panel .reader-scroll'))`));
    await pressEsc();
    await waitFor('从原句阅读器退回', async () => await evaluate(`!document.querySelector('.left-panel .reader-scroll') && !document.querySelector('.quiz-curtain')`));
    const rightVariantInfo = await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.review-list .review-row'));
      const hitRow = rows.find((row) => row.querySelector('.review-concept')?.textContent?.trim() === '命中');
      if (!hitRow) return { error: '右栏命中待复习组缺失', concepts: rows.map((row) => row.querySelector('.review-concept')?.textContent) };
      const btn = hitRow.querySelector('[data-wrong-action="variant"]');
      if (!btn || btn.disabled) return { error: '右栏命中换一道再试禁用', text: hitRow.textContent };
      btn.click();
      return { ok: true, label: btn.textContent.trim() };
    })()`);
    if (rightVariantInfo.error) throw new Error(JSON.stringify(rightVariantInfo));
    await waitFor('命中变式题打开', async () => await evaluate(`Boolean(document.querySelector('.quiz-curtain .quiz-q'))`));
    const variantAnswerInfo = await evaluate(`(() => {
      const card = document.querySelector('.quiz-curtain .quiz-q');
      const stem = card?.querySelector('.quiz-stem')?.textContent || '';
      const m = stem.match(/规则一共提醒了\\s*(\\d+)\\s*条，其中误报\\s*(\\d+)\\s*条/);
      if (!m) return { error: '变式题干未匹配', stem };
      const value = Number(m[1]) - Number(m[2]);
      if (!(value >= 1)) return { error: '变式答案非法', stem };
      const input = card.querySelector('.quiz-input');
      if (!input) return { error: '变式题缺少输入框', stem };
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value + ' 条');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, stem, value };
    })()`);
    if (variantAnswerInfo.error) throw new Error(JSON.stringify(variantAnswerInfo));
    await waitFor('变式题已填入答案', async () => await evaluate(`!document.querySelector('[data-quiz-submit="true"]')?.disabled`));
    await clickSelector('[data-quiz-submit="true"]', '提交变式答案', 260);
    const resolvedInfo = await waitFor('变式答对提示出现', async () => await evaluate(`(() => {
      const note = document.querySelector('.quiz-variant-resolved');
      if (!note) return null;
      return { text: note.textContent || '', mode: note.getAttribute('data-variant-resolved') };
    })()`));
    if (!resolvedInfo.text.includes('这处错因已解除')) {
      throw new Error(`变式答对提示缺失：${JSON.stringify(resolvedInfo)}`);
    }
    if (!resolvedInfo.text.includes('24 小时后再复查一次')) {
      throw new Error(`隔日复查题未生成时不应显示复查半句，但当前也未生成：${JSON.stringify(resolvedInfo)}`);
    }
    const closedVariant = await evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('.quiz-result-actions .btn')).find((el) => el.textContent.trim() === '关闭');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!closedVariant) throw new Error('变式结果区未找到可用的关闭按钮');
    await waitFor('变式自测关闭', async () => await evaluate(`!document.querySelector('.quiz-curtain')`));
    const reviewCountAfter = await evaluate(`document.querySelector('.review-section') ? Number(document.querySelector('.review-section .right-section-head .mono').textContent) : 0`);
    const resolvedNoteCount = await evaluate(`Number(document.querySelector('[data-review-resolved]')?.getAttribute('data-review-resolved') || 0)`);
    if (!(reviewCountBefore > 0 && reviewCountAfter >= 0 && reviewCountAfter < reviewCountBefore) || resolvedNoteCount < 1) {
      throw new Error(`变式答对后待复习未少一组：before=${reviewCountBefore} after=${reviewCountAfter} resolved=${resolvedNoteCount}`);
    }
    ok(
      'C 轮路径：闭卷答错「命中」→ 先看第一处错因聚焦 → 看原句进阅读器并退回 → 右栏「换一道再试」可用 → 答对变式 → 显示解除与 24 小时复查 → 待复习少一组',
      `待复习 ${reviewCountBefore} → ${reviewCountAfter}，已解除 ${resolvedNoteCount} 项`,
    );

    // 四、在原学习本生成本地受控产物，打开独立的受控只读副本标签
    await ensureChecked();
    await openExperiments();
    await clickSelector('[data-create-exercise="true"]', '新建受控交互练习作为公开产物', 220);
    await waitFor('受控交互练习生成', async () => await evaluate(`Boolean(document.querySelector('[data-exercise-preview-frame]'))`), 12000);
    await clickSelector('[data-top-more]', '打开更多选项', 160);
    await clickSelector('.top-menu [data-open-backup]', '从更多选项打开备份', 240);
    await clickSelector('[data-open-readonly="true"]', '打开受控只读副本', 220);
    await waitFor('只读副本页打开', async () => await evaluate(`Boolean(document.querySelector('[data-readonly-page-root]'))`));

    const roInit = await evaluate(`(() => {
      const readRows = (selector, attr) => Array.from(document.querySelectorAll(selector)).map((el) => {
        const input = el.querySelector('input[type="checkbox"]');
        return {
          key: el.getAttribute(attr),
          checked: Boolean(input?.checked),
          disabled: Boolean(input?.disabled),
          text: el.textContent || '',
        };
      });
      return {
        sources: readRows('[data-readonly-source]', 'data-readonly-source'),
        artifacts: readRows('[data-readonly-artifact]', 'data-readonly-artifact'),
        pageText: document.querySelector('.readonly-page')?.textContent || '',
      };
    })()`);
    const eligibleSources = roInit.sources.filter((item) => !item.disabled);
    const eligibleArtifacts = roInit.artifacts.filter((item) => !item.disabled);
    if (eligibleSources.length < 1 || eligibleArtifacts.length < 1) {
      throw new Error(`只读副本候选列表异常：来源=${eligibleSources.length} 产物=${eligibleArtifacts.length}`);
    }
    for (const phrase of ['允许字段清单', '先预览', '自由对话', '错题', '薄弱标记', '登录信息', '私人路径', '未实现远端授权或撤销', '不上线', '不分享']) {
      if (!roInit.pageText.includes(phrase)) throw new Error(`只读副本页缺少明示：${phrase}`);
    }
    ok('备份页进入「受控只读副本」标签，明示允许字段清单、默认剔除项与未实现远端授权或撤销', `可公开来源=${eligibleSources.length} 候选产物=${eligibleArtifacts.length}`);

    // 五、先预览（反例：不选任何可公开来源不可构建）
    await evaluate(`(() => {
      for (const el of document.querySelectorAll('[data-readonly-source]')) {
        const input = el.querySelector('input[type="checkbox"]');
        if (input && !input.disabled && input.checked) input.click();
      }
    })()`);
    await clickSelector('[data-readonly-preview-btn="true"]', '空来源预览', 200);
    await waitFor(
      '空来源预览标为不可构建',
      async () => await evaluate(`document.querySelector('[data-readonly-preview]')?.getAttribute('data-readonly-can-build') === 'false'`),
      8000,
    );
    const blockedInfo = await evaluate(`(() => ({
      generate: Boolean(document.querySelector('[data-readonly-generate]')),
      text: document.querySelector('[data-readonly-preview]')?.textContent || '',
    }))()`);
    if (blockedInfo.generate || !blockedInfo.text.includes('至少选择一份可公开来源')) {
      throw new Error(`空来源反例未拦截：${JSON.stringify(blockedInfo)}`);
    }
    ok('未选任何可公开来源时预览标为不可构建，未出现生成下载按钮');

    const pickedSource = eligibleSources[0];
    await evaluate(`document.querySelector('[data-readonly-source=${JSON.stringify(pickedSource.key)}] input[type="checkbox"]').click()`);
    await waitFor('预览因选择变化而清空', async () => await evaluate(`!document.querySelector('[data-readonly-preview]')`));
    const pickedArtifactKey = await waitFor(
      '仅选一份可公开来源后仍有可选产物',
      async () =>
        await evaluate(`(() => {
          const rows = Array.from(document.querySelectorAll('[data-readonly-artifact]'));
          const row = rows.find((el) => {
            const input = el.querySelector('input[type="checkbox"]');
            return input && !input.disabled && !input.checked;
          });
          return row ? row.getAttribute('data-readonly-artifact') : null;
        })()`),
      8000,
    );
    await evaluate(`document.querySelector('[data-readonly-artifact=${JSON.stringify(pickedArtifactKey)}] input[type="checkbox"]').click()`);
    await waitFor(
      '选定产物勾选生效',
      async () => await evaluate(`Boolean(document.querySelector('[data-readonly-artifact=${JSON.stringify(pickedArtifactKey)}] input:checked'))`),
    );
    await clickSelector('[data-readonly-preview-btn="true"]', '生成只读副本预览', 220);
    await waitFor(
      '只读副本预览可构建',
      async () => await evaluate(`document.querySelector('[data-readonly-preview]')?.getAttribute('data-readonly-can-build') === 'true'`),
      10000,
    );
    const previewInfo = await evaluate(`(() => ({
      text: document.querySelector('[data-readonly-preview]')?.textContent || '',
      hasGenerate: Boolean(document.querySelector('[data-readonly-generate]')),
      excluded: document.querySelector('[data-readonly-excluded]')?.textContent || '',
      bodyText: document.querySelector('.readonly-page')?.textContent || '',
    }))()`);
    if (
      !previewInfo.hasGenerate ||
      !previewInfo.text.includes('尚未导出') ||
      !previewInfo.text.includes('允许字段清单') ||
      !previewInfo.text.includes('未实现远端授权或撤销') ||
      !previewInfo.text.includes('不上线、不分享') ||
      !previewInfo.excluded.includes('自由对话') ||
      !previewInfo.excluded.includes('错题') ||
      !previewInfo.excluded.includes('薄弱标记') ||
      !previewInfo.excluded.includes('登录信息') || previewInfo.excluded.includes('凭据') ||
      !previewInfo.excluded.includes('私人路径')
    ) {
      throw new Error(`只读副本预览内容不完整：${JSON.stringify(previewInfo).slice(0, 600)}`);
    }
    ok('更改勾选即清空旧预览；预览展示选定来源/产物、默认剔除统计与脱敏提示后才开放生成');

    // 六、生成并下载只读包 JSON 与离线 HTML，Node 侧回读校验
    const beforePackFiles = new Set(fs.readdirSync(downloadDir));
    await clickSelector('[data-readonly-generate="true"]', '生成并下载只读副本', 220);
    await waitFor('只读副本结果区出现', async () => await evaluate(`Boolean(document.querySelector('[data-readonly-result]'))`), 10000);
    const packJsonFile = await waitDownload((name) => name.endsWith('_只读副本.json') && !beforePackFiles.has(name), '只读包 JSON 下载');
    const packHtmlFile = await waitDownload((name) => name.endsWith('_只读副本.html') && !beforePackFiles.has(name), '离线只读 HTML 下载');
    const packRaw = fs.readFileSync(packJsonFile.full, 'utf8');
    const packHtml = fs.readFileSync(packHtmlFile.full, 'utf8');
    const verifyPack = verifyReadonlyPack(packRaw);
    if (!verifyPack.ok || !verifyPack.pack) throw new Error(`下载的只读包未通过校验：${verifyPack.issues.join('；')}`);
    const pack = verifyPack.pack;
    const topKeys = Object.keys(pack).sort();
    if (JSON.stringify(topKeys) !== JSON.stringify([...READONLY_ALLOWLIST_FIELDS].sort())) {
      throw new Error(`只读包顶层字段未严格等于允许字段清单：${JSON.stringify(topKeys)}`);
    }
    if (
      pack.packVersion !== 1 ||
      pack.format !== 'xunye-readonly-pack' ||
      pack.sources.length !== 1 ||
      pack.sources[0].id !== pickedSource.key ||
      (pack.sources[0].source !== 'demo' && pack.sources[0].source !== 'discovery') ||
      pack.artifacts.length !== 1 ||
      `${pack.artifacts[0].kind}:${pack.artifacts[0].id}` !== pickedArtifactKey ||
      !pack.notice.includes('未实现远端授权或撤销') ||
      !pack.notice.includes('不上线、不分享')
    ) {
      throw new Error(`只读包内容不符合选定范围：${JSON.stringify({ sources: pack.sources.map((s) => s.id), artifacts: pack.artifacts.map((a) => `${a.kind}:${a.id}`) })}`);
    }
    const forbiddenKeySet = new Set(READONLY_FORBIDDEN_FIELDS);
    const walk = (value) => {
      if (Array.isArray(value)) {
        value.forEach(walk);
        return;
      }
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          if (forbiddenKeySet.has(key)) throw new Error(`只读包出现禁止字段：${key}`);
          walk(child);
        }
      }
    };
    walk(pack);
    if (packRaw.includes('sk-demo-') || /[A-Za-z]:\\Users\\|\/Users\//.test(packRaw)) {
      throw new Error('只读包含疑似凭据或私人路径');
    }
    const htmlCheck = inspectReadonlyPackHtml(pack, packHtml);
    if (!htmlCheck.ok) throw new Error(`下载的离线 HTML 自检失败：${htmlCheck.issues.join('；')}`);
    if (
      /<script\b/i.test(packHtml) ||
      /<link\b/i.test(packHtml) ||
      /\bsrc=/i.test(packHtml) ||
      /https?:\/\//i.test(packHtml) ||
      packHtml.includes('\uFFFD') ||
      !packHtml.includes(pack.sources[0].title) ||
      !packHtml.includes(String(pack.artifacts[0].title)) ||
      !packHtml.includes('未实现远端授权或撤销') ||
      !packHtml.includes('不上线、不分享')
    ) {
      throw new Error('下载的离线 HTML 自包含/隐私/明示检查失败');
    }
    const nodeReopen = reopenReadonlyPack(packRaw);
    if (!nodeReopen.verify.ok || !nodeReopen.htmlCheck?.ok || nodeReopen.pack?.checksum.value !== pack.checksum.value) {
      throw new Error('Node 侧离线重开下载的只读包失败');
    }
    ok('生成并下载只读包 JSON 与离线 HTML：字段白名单、仅选定来源/产物、无脚本外链与私密字段，回读通过', `${packJsonFile.name} / ${packHtmlFile.name}`);

    // 七、界面离线重开抽查按钮
    await clickSelector('[data-readonly-reopen="true"]', '离线重开抽查', 200);
    await waitFor(
      '界面离线重开抽查通过',
      async () => await evaluate(`document.querySelector('[data-readonly-reopen-status]')?.getAttribute('data-readonly-reopen-status') === 'ok'`),
      8000,
    );
    const reopenText = await evaluate(`document.querySelector('[data-readonly-reopen-status]')?.textContent || ''`);
    if (!reopenText.includes('离线重开抽查通过') || !reopenText.includes('校验和一致')) {
      throw new Error(`界面离线重开抽查文案异常：${reopenText}`);
    }
    ok('界面「离线重开抽查」重新解析只读 JSON 并渲染自检，状态 ok 且校验和一致');

    // 八、离线重开下载的 HTML：新标签页置于离线网络，直接 data URL 打开抽查
    const htmlB64 = Buffer.from(packHtml, 'utf8').toString('base64');
    const offlineTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const offlineSession = (await cdp.send('Target.attachToTarget', { targetId: offlineTarget.targetId, flatten: true })).sessionId;
    const send2 = (method, params) => cdp.send(method, params, offlineSession);
    await send2('Page.enable');
    await send2('Runtime.enable');
    await send2('Network.enable');
    await send2('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await send2('Page.navigate', { url: `data:text/html;base64,${htmlB64}` });
    const evaluate2 = async (expression) => {
      const res = await send2('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (res.exceptionDetails) throw new Error(`离线页求值失败：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      return res.result?.value;
    };
    await waitFor('离线只读 HTML 渲染', async () => await evaluate2(`Boolean(document.querySelector('[data-readonly-pack]'))`), 8000);
    const offlineInfo = await evaluate2(`(() => ({
      title: document.title,
      scripts: document.scripts.length,
      links: document.querySelectorAll('link').length,
      resources: performance.getEntriesByType('resource').length,
      text: document.body.innerText || '',
      hasPack: Boolean(document.querySelector('[data-readonly-pack]')),
    }))()`);
    if (
      !offlineInfo.hasPack ||
      !offlineInfo.title.includes('受控只读副本') ||
      offlineInfo.scripts !== 0 ||
      offlineInfo.links !== 0 ||
      offlineInfo.resources !== 0 ||
      offlineInfo.text.includes('\uFFFD') ||
      !offlineInfo.text.includes(pack.sources[0].title) ||
      !offlineInfo.text.includes(String(pack.artifacts[0].title)) ||
      !offlineInfo.text.includes('未实现远端授权或撤销') ||
      !offlineInfo.text.includes('不上线、不分享') ||
      !offlineInfo.text.includes('自由对话') ||
      !offlineInfo.text.includes('错题') ||
      !offlineInfo.text.includes('薄弱标记') ||
      !offlineInfo.text.includes('凭据') ||
      !offlineInfo.text.includes('私人路径')
    ) {
      throw new Error(`离线重开 HTML 抽查失败：${JSON.stringify({ ...offlineInfo, text: offlineInfo.text.slice(0, 200) })}`);
    }
    await cdp.send('Target.closeTarget', { targetId: offlineTarget.targetId });
    await evaluate(`window.focus()`);
    ok('下载的离线只读 HTML 在断网新标签页用 data URL 重开抽查：无脚本、无外链、无额外资源请求，中文与明示完整', offlineInfo.title);

    // 九、命令面板入口与刷新后成果/标签保留
    await key('keyDown', 'k', 'KeyK', 75, 2);
    await key('keyUp', 'k', 'KeyK', 75, 2);
    await waitFor('命令面板打开', async () => await evaluate(`Boolean(document.querySelector('.palette'))`));
    await send('Input.insertText', { text: '只读副本' });
    await waitFor(
      '搜索只读副本引导到本册备份',
      async () => await evaluate(`Array.from(document.querySelectorAll('.palette-row')).some((el) => el.textContent.includes('备份与恢复')) && !document.querySelector('[data-command-id="open-readonly"]')`),
    );
    await key('keyDown', 'a', 'KeyA', 65, 2);
    await key('keyUp', 'a', 'KeyA', 65, 2);
    await send('Input.insertText', { text: '本册备份' });
    await waitFor(
      '命令面板出现本册备份入口',
      async () => await evaluate(`Array.from(document.querySelectorAll('.palette-row')).some((el) => el.textContent.includes('备份与恢复'))`),
    );
    await key('keyDown', 'Enter', 'Enter', 13);
    await key('keyUp', 'Enter', 'Enter', 13);
    await waitFor('命令面板打开本册备份标签', async () => await evaluate(`Boolean(document.querySelector('[data-backup-page-root]'))`), 8000);
    const finalLayout = await evaluate(`(() => ({
      sixCells: document.querySelectorAll('.six-grid > .six-cell').length,
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    }))()`);
    if (finalLayout.sixCells !== 4 || finalLayout.overflow > 1) {
      throw new Error(`最终布局异常：${JSON.stringify(finalLayout)}`);
    }
    ok('命令面板可检索并打开「备份与恢复」，只读副本由备份页进入；四格仍为 4 格且无整页横向溢出');

    if (guard.violations.length > 0) throw new Error(`出现非本机或违规请求：${JSON.stringify(guard.violations)}`);
    if (pageErrors.length > 0) throw new Error(`页面异常：${JSON.stringify(pageErrors)}`);
    console.log(`[R7-4 冒烟] 全部通过：${steps.length} 组真实界面操作；违规外联 0；页面异常 0`);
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
  console.error(`[R7-4 冒烟] 失败：${err?.message || err}`);
  process.exitCode = 1;
});
