// npm run build && npm run smoke:p0。生产静态资源、同源服务和模拟上游全部只监听回环地址。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpConnection, findChrome, getFreePort, waitForDebugger, waitFor } from './smoke-test.mjs';
import { buildNotebookBackup } from '../src/lib/notebookBackup.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, '.screenshots', 'p0');
const host = '127.0.0.1';
const first = '要约的内容应当具体确定';
const second = '商业广告一般属于要约邀请';
const material = '要约与要约邀请\n\n' + first + '，相对人承诺后，要约人受其约束。' +
  '要约邀请希望对方先发出要约。' + second + '，但具体条款仍须逐项判断。';
const answer = [
  '要约要把条件说清楚[1|要约的内容',
  '应当具体确定]。**商业广告**通常只是邀请对方先提出条件[1｜商业广告一般',
  '属于要约邀请]。\n\n### 试着对照\n- 先看对方是否已受约束[1|相对人承诺后，要约人受其约束]。\n',
  '- 这条故意引错出处[999]。\n- 15 ÷ 20 = 85%[1]。\n【资料不足】这份资料没有说明特殊行业的例外。',
];
const stub = http.createServer(async (req, res) => {
  if (req.url !== '/chat/completions' || req.method !== 'POST') return res.writeHead(404).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const sent = body.messages.at(-1).content;
  observed.push({ grounded: body.messages[0].content.includes('[编号|原句片段]'),
    authentic: sent.includes(first) && sent.includes(second), whole: sent.includes('整本全文') });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const part of answer) {
    if (res.destroyed) return;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: part } }] }) + '\n\n');
    await delay(210);
  }
  res.end('data: [DONE]\n\n');
});
function historicalBackup() {
  const workspace = createDefaultWorkspace(100);
  const answer = '原文：“旧版备份中的示例原句。”[1]。';
  const item = {
    id: 'old-1', order: 1, text: answer, kind: 'quote', kindLabel: '引文',
    status: 'verified', statusLabel: '已核验', refs: [1], checks: [], evidence: [],
    conflictEvidence: [], missing: [], howToFix: [],
  };
  workspace.qaTurns = [{
    id: 'history', question: '旧版示例', answer, createdAt: 150, hits: [], mode: 'live_ai',
    verification: { items: [item], counts: { verified: 1, withdrawn: 0, checking: 0, conflict: 0 },
      refusal: false, missing: [], howToFix: [] },
  }];
  return buildNotebookBackup({
    notebook: { id: 'old-notebook', name: '历史问答', createdAt: 100, updatedAt: 150, isDefault: false,
      allowDemoSeed: false }, workspace, chunks: [], docs: [],
  });
}

const observed = [];
const results = [];
await fs.access(path.join(root, 'dist', 'index.html'));
await fs.mkdir(output, { recursive: true });
stub.listen(0, host);
await once(stub, 'listening');
const executable = findChrome();
assert.ok(executable, '未找到本地浏览器');

async function run(width, height, theme) {
  const mobile = width < 870;
  const tag = width + '-' + theme;
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'xunye-p0-'));
  const port = await getFreePort();
  const baseUrl = 'http://' + host + ':' + port;
  const env = {
    HOST: host, PORT: String(port), XUNYE_LLM_API_KEY: 'mock-local-only',
    XUNYE_LLM_BASE_URL: 'http://' + host + ':' + stub.address().port, XUNYE_LLM_MODEL: '本地演示模型',
    XUNYE_RATE_LIMIT_PER_MIN: theme === 'light' ? '4' : '20',
    XUNYE_IP_RATE_LIMIT_PER_MIN: theme === 'light' ? '20' : '4',
    XUNYE_ALLOW_SESSION_KEY: '0',
  };
  const server = spawn(process.execPath, [path.join(root, 'server', 'index.mjs')], { cwd: root, env, stdio: 'ignore' });
  let chrome, cdp, screenshot;
  const metric = { viewport: [width, height], theme, screenshots: [], consoleErrors: 0, exceptions: 0,
    foreignRequests: 0, warnings: 0, overflow: 0, streamSamples: 0 };
  try {
    await waitFor('同源服务', async () => (await (await fetch(baseUrl + '/api/status')).json()).connected);
    const debugPort = await getFreePort();
    chrome = spawn(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
      '--disable-extensions', '--disable-domain-reliability', '--metrics-recording-only', '--mute-audio',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--hide-scrollbars',
      '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + debugPort,
      'about:blank',
    ], { stdio: 'ignore' });
    const wsUrl = await waitForDebugger(debugPort, () => chrome.exitCode !== null, () => '');
    cdp = await CdpConnection.connect(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    let step = '初始化';
    const send = async (method, params) => {
      let timer;
      try {
        return await Promise.race([cdp.send(method, params, sessionId), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${tag} ${step}：${method} 超时`)), 8000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    };
    let fileChooser;
    cdp.on('Page.fileChooserOpened', p => { fileChooser = p; });
    cdp.on('Runtime.exceptionThrown', () => { metric.exceptions++; });
    cdp.on('Runtime.consoleAPICalled', ({ type }) => {
      if (type === 'error' || type === 'assert') metric.consoleErrors++;
      if (type === 'warning') metric.warnings++;
    });
    let changedModel = false;
    let budgetError = '';
    const chatSizes = [];
    const responses = [];
    const failed = [];
    const consoleIssues = [];
    cdp.on('Network.responseReceived', ({ response }, sid) => {
      if (sid !== sessionId) return;
      if (response.url === baseUrl + '/api/chat/stream') responses.push(response.status);
      else if (response.status >= 400) failed.push(response.status);
    });
    cdp.on('Log.entryAdded', ({ entry }, sid) => {
      if (sid !== sessionId || entry.level !== 'error') return;
      // 限流场景显式断言 HTTP 429，网络面板的该状态单列，不能掩盖脚本或资源错误。
      if (entry.source === 'network' && entry.url === baseUrl + '/api/chat/stream' && entry.text.includes('429')) {
        metric.quotaNetworkNotices = (metric.quotaNetworkNotices ?? 0) + 1;
      } else consoleIssues.push(entry.source);
    });
    const cancelled = new Set();
    cdp.on('Network.loadingFailed', (p, sid) => {
      if (sid === sessionId && (p.canceled || p.errorText === 'net::ERR_ABORTED')) cancelled.add(p.requestId);
    });
    cdp.on('Network.webSocketCreated', (p, sid) => {
      if (sid === sessionId && !p.url.startsWith('ws://' + host + ':' + port + '/')) metric.foreignRequests++;
    });
    cdp.on('Fetch.requestPaused', async ({ request, requestId, networkId, resourceType }, sid) => {
      if (sid !== sessionId) return;
      if (request.url === baseUrl + '/api/chat/stream') {
        const payload = JSON.parse(request.postData);
        chatSizes.push([Buffer.byteLength(request.postData), payload.messages.reduce((n, m) => n + m.content.length, 0)]);
      }
      const isStatus = changedModel && request.url === baseUrl + '/api/status';
      if (isStatus || (budgetError && request.url === baseUrl + '/api/chat/stream')) {
        const fixture = isStatus ? { connected: true, model: '切换后的模型' } : { error: budgetError, retryAfterSec: 300 };
        return send('Fetch.fulfillRequest', {
          requestId, responseCode: isStatus ? 200 : 429,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Retry-After', value: '300' }],
          body: Buffer.from(JSON.stringify(fixture)).toString('base64'),
        });
      }
      if (request.url.startsWith(baseUrl + '/') || /^(blob:|data:|about:)/.test(request.url)) {
        try {
          await send('Fetch.continueRequest', { requestId });
        } catch (err) {
          // 刷新时浏览器可能先取消尚未放行的静态请求。只接受浏览器已确认取消的非接口请求。
          await delay(100);
          if (!cancelled.has(networkId) || request.url.startsWith(baseUrl + '/api/') ||
            !err.message.includes('Invalid InterceptionId')) {
            console.error(tag, step, resourceType, new URL(request.url).pathname.split('/')[1], 'cancelled', cancelled.has(networkId));
            throw err;
          }
        }
        return;
      }
      metric.foreignRequests++;
      await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    });
    for (const domain of ['Page', 'Runtime', 'Log', 'Network', 'DOM', 'Fetch']) await send(domain + '.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' },
    ] });
    async function read(expression) {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || '页面读取失败');
      return response.result?.value;
    }
    const q = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
    const wait = (name, expression) => waitFor(tag + ' ' + name, () => read(expression), 12000, 50);
    const shown = selector => wait(selector, q(selector) + '?.getClientRects().length');
    const gone = selector => wait('关闭 ' + selector, '!' + q(selector));
    const click = async (selector, label = '') => {
      step = '点击 ' + selector + label;
      const target = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e =>
        e.getClientRects().length && !e.disabled && (!${JSON.stringify(label)} || e.textContent.trim() === ${JSON.stringify(label)}))`;
      await wait('可点击 ' + selector + label, 'Boolean(' + target + ')');
      const { x, y } = await read(`(async () => {
        const e = ${target};
        e.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        // 阅读器收放后等下一帧落定，并核实坐标仍命中同一控件。
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const b = e.getBoundingClientRect();
        const actual = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        if (!actual || !e.contains(actual)) throw Error('点击区域被遮挡 ' + e.className);
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      })()`);
      if (mobile) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        }
      }
      await delay(75);
    };
    const escape = async () => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
        type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
      });
    };
    screenshot = async name => {
      step = '截图 ' + name;
      await read('document.fonts.ready.then(() => true)');
      await delay(140);
      const overflow = await read('Math.max(0, document.documentElement.scrollWidth - innerWidth)');
      metric.overflow = Math.max(metric.overflow, overflow);
      const file = tag + '-' + name + '.png';
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      await fs.writeFile(path.join(output, file), Buffer.from(data, 'base64'));
      metric.screenshots.push(file);
    };
    const openLeft = async () => {
      if (mobile && !await read('Boolean(' + q('.drawer-left') + ')')) await click('[aria-label="打开资料面板"]');
      await shown('.left-head');
    };
    const closeLeft = async () => {
      if (mobile && await read('Boolean(' + q('.drawer-left') + ')')) {
        await click(width <= 600 ? '[data-panel="qa"]' : '[aria-label="关闭资料面板"]');
        await gone('.drawer-left');
      }
    };
    const upload = async (title, text) => {
      await openLeft();
      const filename = path.join(profile, title + '.txt');
      await fs.writeFile(filename, text, 'utf8');
      fileChooser = null;
      await click('.left-panel [data-import]', '添加资料');
      const chooser = await waitFor('导入选择器', () => fileChooser);
      await send('DOM.setFileInputFiles', { files: [filename], backendNodeId: chooser.backendNodeId });
      await wait('导入 ' + title, `Array.from(document.querySelectorAll('.doc-title')).some(el => el.textContent.trim() === ${JSON.stringify(title)})`);
    };
    const checked = () => read(`Array.from(document.querySelectorAll('.doc-row'))
      .filter(row => row.querySelector('.checkbox-hit')?.getAttribute('aria-checked') === 'true')
      .map(row => row.querySelector('.doc-title').textContent.trim())`);
    const submit = async (question = '要约和要约邀请怎么区分？') => {
      const blockedBy = await read(`(() => {
        const t = document.querySelector('.qa-textarea');
        const r = t.getBoundingClientRect();
        const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return e === t ? '' : e?.className;
      })()`);
      assert.equal(blockedBy, '', '输入被遮挡 ' + blockedBy);
      await click('.qa-textarea');
      await wait('输入框焦点', 'document.activeElement === ' + q('.qa-textarea'));
      await send('Input.insertText', { text: question });
      await click('.qa-send');
    };
    const waitAnswer = async count => {
      step = '读取第 ' + count + ' 次回复';
      console.log(tag, step);
      await wait('联网回答 ' + count,
        `document.querySelectorAll('.grounded').length === ${count} && !document.querySelector('.qa-turn-pending')`);
      assert.equal(observed.length, count);
      assert.ok(observed.at(-1).grounded && observed.at(-1).authentic);
    };
    const checkDialog = async () => {
      assert.ok(await read(`(() => {
        const dialog = document.querySelector('.qa-consent');
        const box = dialog.getBoundingClientRect();
        const header = dialog.querySelector('h2').getBoundingClientRect();
        const action = dialog.querySelector('.qa-consent-confirm').getBoundingClientRect();
        const toast = document.querySelector('.toast');
        return header.top >= box.top && action.bottom <= box.bottom + 1 &&
          dialog.scrollWidth <= dialog.clientWidth && !toast?.getClientRects().length;
      })()`), '确认清单首屏应同时显示标题和操作，且无消息遮挡');
    };
    const confirm = () => click('.qa-consent-confirm');
    const remember = () => click('[data-consent-book]');
    // 前一轮主动选了“这本不再问”，已经从旧配置切到按本确认。先实测新本或新模型
    // 都会重新询问、取消零请求，再用设置切回每次确认，继续原有三键与预算断言。
    const verifyBookThenAlways = async size => {
      await shown('.qa-consent');
      assert.ok(await read(q('#send-title')+'.textContent.includes("第一次把这本的内容发给 AI")'));
      assert.ok(await read(q('#send-summary')+'.textContent.includes("这本以后直接发")'));
      assert.equal(await read('document.querySelectorAll(".qa-consent-actions button").length'),2);
      assert.ok(!await read('!!document.querySelector("[data-qa-direct]")'));
      await checkDialog();
      await escape();
      await gone('.qa-consent');await gone('.qa-turn-pending');
      assert.equal(chatSizes.length,size);
      await click('[data-settings]');await click('[data-setting="1"]');
      await click('.setting-segments button','每次确认');
      await click('[data-settings-close]');await gone('.settings[open]');
      if(await read(q('.qa-textarea')+'.value.trim().length>0'))await click('.qa-send');
      else await submit();
      await shown('[data-consent-book]');
      assert.equal(chatSizes.length,size);
    };
    const whole = async () => {
      if (!await read(q('[data-consent-details]') + '.open')) await click('[data-consent-details] > summary');
      await click('[data-consent-whole]');
    };
    const qa = async () => { await click('.tab-main', '问答'); await shown('.qa-textarea'); };
    observed.length = 0;
    await send('Page.navigate', { url: baseUrl + '/' });
    await shown('[data-qa-empty-sample]');
    await wait('主题', 'document.documentElement.dataset.theme === ' + JSON.stringify(theme));
    assert.deepEqual(await read('[innerWidth, innerHeight]'), [width, height]);
    assert.equal(await read(q('[data-qa-empty-sample]') + '.textContent.trim()'), '先看示例');
    assert.equal(await read(q('[data-home-import]') + '.textContent.trim()'), '选择文件');
    await openLeft();
    const demos = await checked();
    assert.equal(demos.length, 4);
    await upload('合同法讲义', material);
    assert.deepEqual(await checked(), ['合同法讲义']);
    await screenshot('range');
    await closeLeft();
    await shown('[data-welcome="ask"] [data-qa-suggestion="1"]');
    const suggestions = await read(`Array.from(document.querySelectorAll('[data-qa-suggestion]')).map(s => s.textContent.trim())`);
    assert.equal(suggestions.length, 3);
    assert.ok(suggestions.every(s => s.includes('合同法讲义')));
    await click('[data-qa-suggestion="1"]');
    await shown('[data-consent-book]');
    assert.equal(await read(q('.qa-textarea') + '.value'), '');
    assert.equal(await read(q('[data-consent-question]') + '.textContent.trim()'), suggestions[0]);
    assert.equal(await read(q('[data-consent-details]') + '.open'), false);
    assert.equal(observed.length, 0);
    assert.equal(chatSizes.length, 0);
    await screenshot('suggestion-consent');
    assert.ok(await read(q('[data-consent-book]') + '.textContent.includes("这本不再问") && !document.querySelector("[data-qa-direct]")'));
    assert.equal(await read(q('[data-consent-whole]') + '.checked'), false);
    assert.equal(await read("localStorage.getItem('xunye:send-grants:v1')"), null);
    await checkDialog();
    await screenshot('consent');
    await remember();
    assert.equal(await read("JSON.parse(localStorage.getItem('xunye:send-grants:v1')).books.length"),1);
    await shown('[data-qa-stream-text]');
    while (await read('Boolean(' + q('[data-qa-stream-text]') + ')')) {
      const s = await read(q('[data-qa-stream-text]') + '?.textContent');
      if (s) {
        assert.doesNotMatch(s, /[\[［【]\s*[0-9０-９]+\s*[|｜]|[|｜]|要约的内容应当具体确定/);
        metric.streamSamples++;
      }
      assert.ok(metric.streamSamples < 240, '文本流未结束');
      await delay(45);
    }
    assert.ok(metric.streamSamples >= 2);
    await waitAnswer(1);
    assert.equal(observed[0].whole, false);
    await shown('[data-qa-direct]');
    const statuses = await read(`Array.from(document.querySelectorAll('.grounded .qa-answer [data-claim-status]')).map(el => el.dataset.claimStatus)`);
    assert.deepEqual(statuses, ['cited', 'cited', 'uncited', 'cited', 'withdrawn', 'withdrawn', 'uncited']);
    assert.equal(await read(q('[data-qa-hit-evidence] .grounded-details') + '.open'), false);
    assert.equal(await read(q('.grounded .qa-answer strong') + '.textContent'), '商业广告');
    assert.equal(await read('document.querySelectorAll(".grounded .qa-answer li").length'), 3);
    assert.equal(await read(`document.querySelectorAll('.grounded [data-claim-status="withdrawn"] .grounded-label').length`), 2);
    assert.equal(await read(`Array.from(document.querySelectorAll('.grounded [data-claim-status="withdrawn"] .grounded-label'))
      .every(el => getComputedStyle(el).color === getComputedStyle(document.documentElement).getPropertyValue('--weak').trim() ||
        getComputedStyle(el).color === (document.documentElement.dataset.theme === 'dark' ? 'rgb(255, 156, 146)' : 'rgb(185, 50, 38)'))`), true);
    const body = await read(q('.grounded .qa-answer') + '.textContent');
    assert.match(body, /出处无效/);
    assert.match(body, /算式不符，应为 75%/);
    assert.doesNotMatch(body, /已核验|置信度|事实分|\[1[|｜]/);
    await screenshot('answer');
    for (const [i, quote] of [first, second].entries()) {
      const selector = `.grounded .qa-answer .cite[aria-label*="${quote}"]`;
      await shown(selector);
      const area = await read(`(() => {
        const e = ${q(selector)};
        e.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const b = e.getBoundingClientRect();
        const extra = getComputedStyle(e, '::after');
        return [Math.max(b.width, parseFloat(extra.width) || 0), Math.max(b.height, parseFloat(extra.height) || 0)];
      })()`);
      if (mobile) assert.ok(area.every(v => v >= 44), '触控区域过小');
      metric.chip = area;
      const before = await read(q('.qa-scroll') + '.scrollTop');
      await click(selector);
      await wait('本句原句', `Array.from(document.querySelectorAll('.reader .reader-hit')).some(el => el.textContent.includes(${JSON.stringify(quote)}))`);
      const marked = await read(`Array.from(document.querySelectorAll('.reader .reader-hit')).map(e => e.textContent).join('')`);
      assert.ok(!marked.includes(i ? first : second), '同号角标跳到了其他句');
      await screenshot(i ? 'second-source' : 'first-source');
      assert.ok(await read("!document.querySelector('.cite-preview') && document.activeElement.closest('.reader-head') !== null"),
        '连续回读时应关闭旧角标预览并聚焦返回');
      await escape();
      await gone('.reader');
      if (mobile) await gone('.drawer-left');
      await wait('返回原始引用按钮', `document.activeElement.matches(${JSON.stringify(selector)})`);
      await wait('返回原滚动位置', `Math.abs(${q('.qa-scroll')}.scrollTop - ${before}) < 3`);
    }
    await click('[data-qa-save]');
    await click('[data-qa-save-note]');
    if (!await read('Boolean(' + q('.note-body') + ')')) await click('.tab-main', '笔记');
    await wait('笔记写入', q('.note-body') + '?.value.includes("【AI 整理 · 请对照原文】")');
    function checkNote(text) {
      for (const s of ['要约要把条件说清楚', '商业广告', first, second, '合同法讲义', 'v1']) assert.ok(text.includes(s), s);
      assert.doesNotMatch(text, /故意引错|85%|已核验|\[1[|｜]/);
    }
    checkNote(await read(q('.note-body') + '.value'));
    await screenshot('note');
    await click('[data-note-sources]');
    const noteLinks = '.note-entry--generated .note-source-link';
    assert.equal(await read('document.querySelectorAll(' + JSON.stringify(noteLinks) + ').length'), 3);
    await click(noteLinks + ':nth-of-type(2)');
    await shown('.reader .reader-hit');
    assert.ok(await read(q('.reader .reader-hit') + '.textContent.includes(' + JSON.stringify(second) + ')'),
      '笔记第二个来源应该对应第二个角标');
    await screenshot('note-source');
    await escape();
    await gone('.reader');
    await closeLeft();
    await qa();
    await click('[data-qa-save]');
    await click('[data-qa-save-excerpt]');
    await click('[data-qa-save]');
    await click('[data-qa-save-card]');
    await wait('笔记、摘录和闪卡写入同一份正文与锚点', `new Promise((resolve, reject) => {
      const open = indexedDB.open('xunye-db');
      open.onerror = () => reject(new Error('测试库打开失败'));
      open.onsuccess = () => {
        const db = open.result;
        const query = db.transaction('nb_workspaces').objectStore('nb_workspaces').getAll();
        query.onsuccess = () => {
          db.close();
          const ws = query.result.map(r => r.workspace).find(w => w.qaTurns?.length);
          const entry = ws?.notes.flatMap(n => n.entries ?? []).find(e => e.origin === 'answer');
          const card = ws?.cards.find(c => c.origin === 'qa');
          const excerpt = ws?.excerpts.find(e => e.origin === 'answer');
          const refs = [entry?.sourceRefs, card?.evidence, excerpt?.sourceRefs];
          resolve(Boolean([entry, card, excerpt].every(e => e?.provenance === 'live_ai') &&
            entry?.generation?.identified && card.back === entry.text && excerpt.text.includes('要约要把条件说清楚') &&
            !excerpt.text.includes('85%') && refs.every(list => list?.length === 3 &&
              list[0].anchor?.quote === ${JSON.stringify(first)} &&
              list[1].anchor?.quote === ${JSON.stringify(second)} &&
              list.every(ref => ref.anchor.revisionId === list[0].anchor.revisionId)) &&
            !JSON.stringify(ws).includes('xunye.qa.direct.v2')));
        };
      };
    })`);
    await submit();
    await waitAnswer(2);
    assert.equal(await read('Boolean(' + q('.qa-consent') + ')'), false);
    // 等本轮使用的分片字体完成，避免重载中断仍在处理的网络事件。
    await read('document.fonts.ready.then(() => true)');
    await delay(600);
    step = '刷新回读';
    await send('Page.reload', { ignoreCache: true });
    await shown('[data-qa-direct]');
    await click('.tab-main', '笔记');
    await shown('.note-reading');
    checkNote(await read(q('.note-body') + '.value'));
    await qa();
    // 已授权片段直发时，AI 提纲仍逐次确认，取消不向桩发送。
    if (mobile) await click('[aria-label="打开复习面板"]');
    await click('.six-label', '复习提纲');
    if (await read('Boolean(document.querySelector(".drawer-right"))')) await click(width <= 600 ? '[data-panel="qa"]' : '[aria-label="关闭复习面板"]');
    await click('.doc-toolbar-actions button', 'AI 重写');
    await shown('[data-qa-consent="outline"]');
    assert.equal(await read('Boolean(' + q('[data-consent-book]') + ')'), false);
    await click('.qa-consent-cancel');
    await gone('.qa-consent');
    assert.equal(observed.length, 2);
    await qa();
    await click('[data-settings]');
    await click('[data-setting="1"]');
    await click('[data-revoke-grants]');
    assert.equal(await read("localStorage.getItem('xunye:send-grants:v1')"),null);
    await click('[data-settings-close]');
    await gone('.qa-direct');
    await submit();
    await shown('.qa-consent');
    await shown('[data-consent-book]');
    await whole();
    await gone('[data-consent-book]');
    await confirm();
    await waitAnswer(3);
    assert.equal(await read('Boolean(document.querySelector("[data-stream-aborted]"))'), false);
    assert.ok(observed.at(-1).whole);
    await gone('.qa-direct');
    await submit();
    await shown('.qa-consent');
    assert.ok(await read(q('[data-consent-book]') + '.textContent.includes("这本不再问") && !document.querySelector("[data-qa-direct]")'));
    await remember();
    await waitAnswer(4);
    await openLeft();
    // 手动勾回示例，再上传新资料，不应再改动前面的选择。
    await click('.doc-row:has(.checkbox-hit[aria-checked="false"]) .checkbox-hit');
    const restored = (await checked()).find(s => demos.includes(s));
    assert.ok(restored);
    await upload('补充资料', '购置器材的记账方法与入账时间。');
    assert.ok((await checked()).includes(restored));
    await click('.nb-trigger');
    await click('.nb-pop button', '新建空本');
    await click('.nb-create-input');
    await send('Input.insertText', { text: '新学习本' });
    await click('.nb-create-submit');
    await gone('.nb-pop');
    await openLeft();
    await wait('切本成功', 'document.querySelectorAll(".doc-row").length === 0');
    await upload('新本讲义', material);
    await closeLeft();
    await shown('.qa-textarea');
    await submit();
    await shown('.qa-consent');
    await verifyBookThenAlways(4);
    assert.ok(await read(q('[data-consent-book]') + '.textContent.includes("这本不再问") && !document.querySelector("[data-qa-direct]")'));
    assert.equal(observed.length, 4);
    await checkDialog();
    await screenshot('new-notebook');
    await escape();
    await gone('.qa-consent');
    assert.equal(observed.length, 4);
    // 整本 3.3 万字不超过 12 万字节，须由字符上限拦住。恢复片段后实打同源服务的第 5 次请求。
    await gone('.qa-turn-pending');
    await upload('长讲义', '课程复习资料。\n'.repeat(4125));
    await closeLeft();
    await submit('《新本讲义》里的要约邀请是什么？');
    await shown('.qa-consent');
    await whole();
    await wait('超出字符上限', q('.qa-consent-confirm') + '.disabled');
    const limits = await read(`(() => {
      const box = document.querySelector('.qa-consent');
      return { chars: Number(box.dataset.payloadChars), bytes: Number(box.dataset.payloadBytes),
        message: box.querySelector('[data-consent-limit]')?.textContent ?? '' };
    })()`);
    assert.ok(limits.chars > 33000 && limits.bytes < 120000);
    assert.ok(limits.message.includes(String(limits.chars - 30000)) && limits.message.includes('改回相关片段'));
    assert.equal(chatSizes.length, 4);
    assert.equal(metric.consoleErrors + metric.exceptions + (metric.quotaNetworkNotices ?? 0), 0);
    assert.deepEqual(consoleIssues, []);
    assert.deepEqual(failed, []);
    assert.ok(await read("Array.from(document.querySelectorAll('.qa-consent-excerpt-head')).every(el => (el.textContent.match(/整本全文/g) || []).length === 1)"));
    metric.oversize = { chars: limits.chars, bytes: limits.bytes };
    await screenshot('limit');
    await whole();
    await wait('切回片段可发', '!' + q('.qa-consent-confirm') + '.disabled');
    const measured = await read(`[+document.querySelector('.qa-consent').dataset.payloadBytes,
      +document.querySelector('.qa-consent').dataset.payloadChars]`);
    await remember();
    await shown('[data-rate-limited]');
    const rate = await read(q('[data-rate-limited]') + '.textContent');
    assert.match(rate, /稍等 [1-9]\d* 秒再问。你找到的原句还在。/);
    metric.rateScope = theme === 'light' ? 'session' : 'source';
    assert.ok(rate.includes(theme === 'light' ? '本会话' : '当前网络'));
    assert.ok(!rate.includes('服务不可用'));
    assert.doesNotMatch(await read("Array.from(document.querySelectorAll('.qa-turn')).at(-1).textContent"), /未连接生成服务|AI 暂时没连上|服务不可用/);
    assert.deepEqual(chatSizes.at(-1), measured);
    assert.equal(observed.length, 4);
    assert.deepEqual(responses, [200, 200, 200, 200, 429]);
    await screenshot('rate');
    // 已开启直接发送时模拟同源状态接口变更模型，必须先看见新接收方，取消不发问答。
    changedModel = true;
    await submit();
    await wait('换模型重新确认', q('[data-consent-recipient]') + '?.textContent.includes("切换后的模型")');
    await verifyBookThenAlways(5);
    await wait('每次确认也显示新模型', q('[data-consent-recipient]') + '?.textContent.includes("切换后的模型")');
    assert.ok(await read(q('[data-consent-book]') + '.textContent.includes("这本不再问") && !document.querySelector("[data-qa-direct]")'));
    assert.equal(chatSizes.length, 5);
    await escape();
    await gone('.qa-consent');
    await gone('.qa-turn-pending');
    await gone('.qa-direct');
    // 两种日额度用本地协议桩分别验证文案和本地回退，服务端独立测试覆盖实际日额度耗尽。
    for (const [code, label] of [['session_budget_exceeded', '本会话'], ['budget_exceeded', '全站']]) {
      budgetError = code;
      await submit();
      await shown('.qa-consent');
      await confirm();
      await wait('日额度提示 ' + label, `Array.from(document.querySelectorAll('[data-quota-exhausted]'))
        .at(-1)?.textContent.includes(${JSON.stringify(label)})`);
      await gone('.qa-turn-pending');
      assert.ok(await read(`Array.from(document.querySelectorAll('.qa-turn')).at(-1).querySelector('.qa-local-answer') !== null`));
      await screenshot(code === 'session_budget_exceeded' ? 'session-budget' : 'site-budget');
    }
    assert.deepEqual(responses, [200, 200, 200, 200, 429, 429, 429]);
    metric.expected429 = 3;
    assert.deepEqual(failed, []);
    assert.deepEqual(consoleIssues, []);
    if (!mobile && theme === 'light') {
      // 真实走选择备份、校验、恢复副本、切本和存笔记，不改写数据库。
      const file = path.join(profile, 'history.json');
      await fs.writeFile(file, JSON.stringify(historicalBackup()));
      await click('.nb-trigger');
      await click('.nb-pop [data-open-backup="true"]');
      await shown('[data-backup-page-root]');
      const { root: documentNode } = await send('DOM.getDocument');
      const { nodeId } = await send('DOM.querySelector', {
        nodeId: documentNode.nodeId, selector: '[data-backup-file="true"]',
      });
      await send('DOM.setFileInputFiles', { files: [file], nodeId });
      await shown('[data-backup-preview="true"]');
      await click('[data-backup-restore="true"]');
      await shown('[data-backup-restored]');
      await click('.nb-trigger');
      await click('.nb-row-name', '历史问答（从备份恢复）');
      await shown('.qa-verification .claim-item');
      assert.match(await read(q('.qa-verification .claim-text') + '.textContent'), /旧版备份中的示例原句/);
      await screenshot('legacy');
      await click('[data-qa-save="history"]');
      await click('[data-qa-save-note="history"]');
      if (!await read('Boolean(' + q('.note-body') + ')')) await click('.tab-main', '笔记');
      await wait('旧答保存', q('.note-body') + '?.value.includes("旧版备份中的示例原句")');
      assert.equal(observed.length, 4);
      metric.legacyRestored = true;
    }
    assert.equal(metric.consoleErrors, 0);
    assert.equal(metric.warnings, 0);
    assert.equal(metric.exceptions, 0);
    assert.equal(metric.foreignRequests, 0);
    assert.equal(metric.overflow, 0);
    assert.ifError(cdp.handleError);
    results.push(metric);
    console.log('通过', tag, JSON.stringify(metric));
  } catch (error) {
    if (screenshot) await screenshot('failure').catch(() => {});
    throw error;
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    if (server.exitCode === null) server.kill();
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('xunye-p0-')) {
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
}

try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const theme of ['light', 'dark']) await run(width, height, theme);
  }
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
} finally {
  stub.closeAllConnections();
  stub.close();
}
