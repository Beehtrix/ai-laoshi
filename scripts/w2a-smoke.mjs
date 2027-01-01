// npm run build && npm run smoke:w2a。只使用本机生产构建、合成课程笔记、回环流式服务及临时浏览器资料。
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
const output = path.join(root, '.screenshots', 'w2a');
const host = '127.0.0.1';
const quizDoc = ['# 数学量的记法',
  '平方项：变量 $x$ 与自身相乘，用 $x^2$ 表示。',
  '立方项：变量 $x$ 三次相乘，用 $x^3$ 表示。',
  '倒数项：非零变量的乘法逆元，记作 $\\frac{1}{x}$。',
  '绝对值：数轴上到零点的距离，记作 $|x|$。',
  '对数项：以自然常数为底，记作 $\\ln x$。',
].join('\n\n');
const fixture = name => fs.readFile(path.join(root, 'tests', 'fixtures', name), 'utf8');
const query = JSON.parse(await fixture('retrieval-eval.json')).cases[0].question;
const example = '$E[X]=\\mu$';
const conditional = '$P(A|B)$';
const variance = '\\operatorname{Var}(aX+b)=a^2\\operatorname{Var}(X)';
const covariance = '\\operatorname{Cov}(X,Y)=E(XY)-E(X)E(Y)';
const production = '\\text{增加值} = \\text{总产出} - \\text{中间投入}';
const display = '$$\n\\begin{aligned}V&=x+y\\\\\n\nW&=x-y\\end{aligned}\n$$';
const badMath = '$\\frac{1}{$';
const sample = [
  '---', '课程: 测试课', 'tags: [练习]', '---', '导航：[[页首]]', '# 期望与条件概率',
  '样本期望的记号为 ' + example + '，尾部原文可以单独摘录。', '',
  '| 项目 | 表达式 | 解释 |', '|---|---|---|', '| 条件概率 | ' + conditional + ' | 已知乙事件 |',
  '| 条件事件 | 甲\\|乙 | 仍是三列 |', '', display, '',
  '正态变量 \\(X\\sim N(0,1)\\)。', '\\[\\alpha + \\beta \\ge 0\\]', '',
  '若 p<0.05 则拒绝原假设，若 p>0.05 则不拒绝。', '',
  '当 $x<1$ 且利润率不变时，$y>2$ 才成立。', '',
  '~~~text', '# 注释', '[[代码段]] $x+1$', '~~~', '', '无法解析时保留源码 ' + badMath + '。',
].join('\n');

function legacyFixture() {
  const rawText = '若 p<0.05 则拒绝原假设，若 p>0.05 则不拒绝。';
  const readerText = '若 p0.05 则不拒绝。';
  const base = { type: 'md', size: 90, source: 'user', addedAt: 10, readerText,
    blocks: [{ type: 'p', text: readerText, start: 0, end: readerText.length }],
    chunkCount: 1, charCount: readerText.length, revisionNo: 1 };
  const docs = [
    { ...base, id: 'old', title: '旧讲义', revisionId: 'r-old', rawText },
    { ...base, id: 'other', title: '无原始文件', revisionId: 'r-other' },
  ];
  const chunks = docs.map(d=>({id:d.id+':c0',docId:d.id,order:0,heading:d.title,terms:[],
    text:readerText,start:0,end:readerText.length}));
  const notebook = { id:'legacy', name:'旧解析备份', createdAt:10,updatedAt:20,isDefault:false,allowDemoSeed:false };
  const ws = createDefaultWorkspace(20);
  ws.checkedDocIds=['old'];
  ws.qaTurns=[{id:'old-qa',question:'原文怎么写？',mode:'live_ai',answer:'旧版引用 [1]。',createdAt:20,
    hits:[{index:1,docId:'old',docTitle:'旧讲义',chunkId:'old:c0',text:readerText,heading:'旧讲义',revisionNo:1,
      anchor:{notebookId:notebook.id,sourceId:'old',revisionId:'r-old',start:0,end:readerText.length,quote:readerText},
      snapshot:{docId:'old',docTitle:'旧讲义',docType:'md',revisionId:'r-old',revisionNo:1,heading:'旧讲义',quote:readerText}}]}];
  return buildNotebookBackup({notebook,docs,chunks,workspace:ws});
}

const seen = [];
const stub = http.createServer(async (req,res) => {
  if (req.method !== 'POST' || req.url !== '/chat/completions') return res.writeHead(404).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const messages = JSON.parse(raw).messages;
  const user = messages.at(-1).content;
  const outline = messages[0].content.includes('提纲助手');
  const pieces = user.split(/\n(?=\[\d+\] 《)/).slice(1);
  const num = (heading, needle) => {
    const body = pieces.find(p => p.split('\n')[0].includes(heading) && p.includes(needle));
    return body?.match(/^\[(\d+)\]/)?.[1] ?? '999';
  };
  const ref = (h,q) => '[' + num(h,q) + '|' + q + ']';
  let answer;
  if (outline) answer = '### 数学期望\n约定 ' + example + '。\n\n' + display;
  else if (user.startsWith('问题：' + query)) {
    answer = '用总产出扣掉中间投入，就得到增加值 ' + '$$' + production + '$$' + ref('方法一：生产法',production) +
      '。收入法按要素所得加总' + ref('方法二：收入法','把各项要素所得加总') +
      '。支出法从最终使用看产出' + ref('方法三：支出法','从最终使用的角度衡量') + '。';
  } else if (user.split('\n')[0].includes('协方差')) {
    answer = '平移不改变方差 ' + '$$' + variance + '$$' + ref('期望与方差',variance) +
      '。协方差可以用期望表示 ' + '$$' + covariance + '$$' + ref('协方差与相关系数',covariance) + '。';
  } else {
    answer = '期望可写成 ' + example + ref('期望与条件概率','E[X]=\\mu') + '。';
  }
  seen.push({ outline, valid: !answer.includes('[999|'), clean: !/课程:|tags:|导航：|\.webp/.test(user),
    questionUnchanged: user.startsWith('问题：' + query), supplemental: pieces.filter(p=>p.includes('检索标记：同章补充')).length,
    supplementIds: pieces.filter(p=>p.includes('检索标记：同章补充')).map(p=>Number(p.match(/^\[(\d+)\]/)?.[1])) });
  res.writeHead(200,{ 'Content-Type':'text/event-stream' });
  for (const content of answer.match(/[\s\S]{1,9}/g)) {
    if(res.destroyed) return;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
    await delay(55);
  }
  res.end('data: [DONE]\n\n');
});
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
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'xunye-w2a-'));
  const port = await getFreePort();
  const baseUrl = 'http://' + host + ':' + port;
  const env = {
    HOST: host, PORT: String(port), XUNYE_LLM_API_KEY: 'mock-local-only',
    XUNYE_LLM_BASE_URL: 'http://' + host + ':' + stub.address().port, XUNYE_LLM_MODEL: '本地演示模型',
    XUNYE_RATE_LIMIT_PER_MIN: '20',
    XUNYE_IP_RATE_LIMIT_PER_MIN: '100',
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
    const assets = new Set();
    const issues = [];
    cdp.on('Network.responseReceived', ({response},sid) => {
      if (sid !== sessionId || !response.url.startsWith(baseUrl)) return;
      if (response.status >= 400) issues.push(response.status);
      if (response.url.includes('/assets/')) assets.add(new URL(response.url).pathname.split('/').pop());
    });
    cdp.on('Log.entryAdded', ({entry},sid) => {
      if (sid === sessionId && entry.level === 'error') issues.push(entry.source);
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
      const filename = path.join(profile, title + '.md');
      await fs.writeFile(filename, text, 'utf8');
      fileChooser = null;
      await click('.left-panel [data-import]', '添加资料');
      const chooser = await waitFor('导入选择器', () => fileChooser);
      await send('DOM.setFileInputFiles', { files: [filename], backendNodeId: chooser.backendNodeId });
      await wait('导入 ' + title, `Array.from(document.querySelectorAll('.doc-title')).some(el => el.textContent.trim() === ${JSON.stringify(title)})`);
    };
    const qa = async () => { await click('.tab-main', '问答'); await shown('.qa-textarea'); };
    const tool = async name => {
      if (mobile) await click('[aria-label="打开复习面板"]');
      await click('.six-label', name);
      if (await read('Boolean(document.querySelector(".drawer-right"))')) await click(width <= 600 ? '[data-panel="qa"]' : '[aria-label="关闭复习面板"]');
    };
    const type = async (selector, text) => {
      await click(selector);
      await send('Input.insertText', { text });
    };
    async function ask(question) {
      await type('.qa-textarea', question);
      await click('.qa-send');
      await shown('.qa-consent');
      await click('[data-consent-details] > summary');
      await shown('.qa-consent-list');
      assert.doesNotMatch(await read(q('.qa-consent') + '.textContent'), /课程[:：]|tags:|导航：|\.webp/);
    }
    async function confirm(count) {
      await click('.qa-consent-confirm');
      await wait('流式文本出现', q('[data-qa-stream-text]') + '?.textContent.length');
      const start = Date.now();
      while (await read('Boolean(' + q('[data-qa-stream-text]') + ')')) {
        assert.ok(Date.now() - start < 15000, '流未结束');
        const partial = await read(q('[data-qa-stream-text]') + '?.textContent');
        if (partial) {
          assert.doesNotMatch(partial, /[\[【][0-9]+[|｜]/);
          metric.streamSamples++;
        }
        await delay(35);
      }
      await wait('回答完成', `document.querySelectorAll('.grounded').length === ${count}`);
      assert.equal(seen.length, count);
      assert.ok(seen.every(x => x.valid && x.clean));
    }
    const turn = '.qa-turn:last-child ';
    const active = turn + '.grounded .qa-answer ';
    const lastChip = active + '.cite';
    const eq = '[data-math-state="rendered"]';
    const savedCheck = (key, expect) => `new Promise((resolve, reject) => {
      const req = indexedDB.open('xunye-db');
      req.onerror = () => reject(new Error('测试库打开失败'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['nb_workspaces','nb_docs'], 'readonly');
        const w = tx.objectStore('nb_workspaces').getAll(), d = tx.objectStore('nb_docs').getAll();
        tx.oncomplete = () => {
          const src = d.result.find(doc => doc.title === '公式小样');
          const ws = w.result.find(r => r.notebookId === src?.notebookId)?.workspace;
          db.close();
          const value = ${JSON.stringify(expect)};
          const kind = ${JSON.stringify(key)};
          const items = kind === 'notes' ? ws.notes.flatMap(n=>n.entries ?? []) : ws.excerpts;
          const saved = items.find(e => e.text === value);
          const anchor = saved?.sourceRefs?.[0]?.anchor;
          resolve(Boolean(saved && anchor && src.revisionId === anchor.revisionId &&
            src.readerText.slice(anchor.start, anchor.end) === value && anchor.quote === value));
        };
      };
    })`;
    async function select(target, text, key = 'notes') {
      await shown(target);
      await read(q(target)+".scrollIntoView({block:'center',behavior:'instant'})");
      await read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      const selection = await read(`(() => {
        const root = document.querySelector(${JSON.stringify(target)});
        if (!root) return 'missing element';
        const math = root.querySelector('.katex-html');
        const inside = ${JSON.stringify(text)} !== '尾部原文';
        const walker = document.createTreeWalker(inside ? math : root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          if (inside ? n.nodeValue.trim() : n.nodeValue.includes('尾部原文')) break;
        }
        if (!n) return 'missing text';
        const range = document.createRange();
        const start = inside ? 0 : n.nodeValue.indexOf('尾部原文');
        range.setStart(n,start);
        range.setEnd(n,start+(inside ? 1 : '尾部原文'.length));
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(range);
        root.dispatchEvent(new MouseEvent('mouseup', { bubbles:true, cancelable:true }));
        return 'ok';
      })()`);
      assert.equal(selection,'ok');
      await click('.selection-bar button', '记进笔记');
      await wait('持久化源码选区 ' + key, savedCheck(key, text));
    }
    seen.length = 0;
    await send('Page.navigate', {url:baseUrl + '/'});
    await shown('[data-qa-empty-sample]');
    await wait('主题', 'document.documentElement.dataset.theme === ' + JSON.stringify(theme));
    await read('document.fonts.ready.then(()=>true)');
    assert.deepEqual(await read('[innerWidth,innerHeight]'),[width,height]);
    const katexFiles = () => [...assets].filter(s=>/^katex[-_]/i.test(s));
    assert.deepEqual(katexFiles(), [], '首屏不应加载公式资源');
    metric.coldMathRequests = 0;
    for (const [id, name] of [['gdp','经济核算'],['money','金融学'],['prob','概率论']]) {
      // V2.3：461px 阅读栏可完整展示原六条。追加合成行间式，仍用原聚焦和横滚终点检查。
      const sum = '$$S_{18}=' + Array.from({length:18},(_,i)=>'x_{'+(i+1)+'}').join('+') + '$$';
      const raw = await fixture(id+'.md') + (id === 'prob' ? '\n\n'+sum+'\n' : '\n\n' + await fixture(id+'_extra.md'));
      await upload(name, raw);
      if (id === 'money') await wait('略过配图提示', q('.toast') + '?.textContent.includes("略过 1 张配图")');
    }
    await wait('仅三科勾选', 'document.querySelectorAll(\'.doc-row .checkbox-hit[aria-checked="true"]\').length === 3');
    await closeLeft();
    await ask(query);
    const info = await read(`Array.from(document.querySelectorAll('[data-consent-excerpt]')).map(e => ({
      index: +e.dataset.consentExcerpt, heading:e.querySelector('.qa-consent-excerpt-head').textContent,
      extra: JSON.parse(e.dataset.consentMarkers).includes('检索标记：同章补充'),
      leaksMarker: e.innerText.includes('检索标记：')
    }))`);
    assert.ok(info.length<=10 && info.every((row,i)=>row.index===i+1));
    for(const method of ['方法一：生产法','方法二：收入法','方法三：支出法']) {
      assert.ok(info.some(row => row.heading.includes(method)));
    }
    metric.supplements = info.filter(r=>r.extra).map(r=>r.index);
    assert.ok(metric.supplements.length && metric.supplements.length <= 4);
    assert.ok(info.every(row=>!row.leaksMarker),'学生清单不应显示内部检索标记');
    await read(`document.querySelector('.consent-body').scrollTop = document.querySelector('.consent-body').scrollHeight`);
    await screenshot('chapter');
    await confirm(1);
    assert.ok(seen[0].questionUnchanged && seen[0].supplemental === metric.supplements.length);
    assert.deepEqual(seen[0].supplementIds,metric.supplements,'逐条核对清单和真实外发补充片段');
    await shown(active + eq);
    await wait('三种方法都有引句', `document.querySelectorAll('${active}[data-claim-status="cited"] .cite').length === 3`);
    assert.doesNotMatch(await read(q(active.trim())+'.textContent'), /待对照|出处无效|已核验/);
    await screenshot('production');
    assert.ok(katexFiles().some(s=>s.endsWith('.js')) && katexFiles().some(s=>s.endsWith('.css')));
    await ask('《概率论》里的期望与方差、协方差公式是什么？');
    await confirm(2);
    await wait('方差与协方差', `document.querySelectorAll('${active}.katex').length===2`);
    assert.equal(await read(`document.querySelectorAll('${active}[data-claim-status="cited"] .cite').length`),2);
    assert.doesNotMatch(await read(q(active.trim())+'.textContent'), /待对照|出处无效|已核验/);
    await screenshot('variance');
    assert.ok(await read(`Array.from(document.querySelectorAll('${active}.grounded-sentence')).every(el => {
      const a=el.querySelector('.math-display')?.getBoundingClientRect();
      const b=el.querySelector('.cite')?.getBoundingClientRect();
      return a && b && Math.abs(a.top+a.height/2-b.top-b.height/2)<16;
    })`), '块级公式和对应角标应当在同一行');
    if (!mobile) {
      await read(q(lastChip)+'.focus()');
      await shown('.cite-preview .katex');
      await screenshot('preview');
    }
    await click(lastChip);
    await shown('.reader-hit .katex');
    assert.ok(await read(`Array.from(document.querySelectorAll('.reader-hit annotation')).some(e=>e.textContent.includes(${JSON.stringify(variance)}))`));
    await screenshot('jump');
    await escape();
    await gone('.reader');
    await openLeft();
    await click('.doc-title','概率论');
    await shown('.reader-md-table .katex');
    assert.equal(await read('document.querySelector(".reader-md-table thead tr").cells.length'),5);
    await read(`document.querySelector('.reader-md-table-wrap').scrollIntoView({block:'center'})`);
    await screenshot('probability');
    const scrolled = await read(`(() => {
      const wrap=document.querySelector('.reader-md-table-wrap');
      wrap.scrollLeft=wrap.scrollWidth;
      return wrap.scrollLeft;
    })()`);
    assert.ok(scrolled>0,'宽概率表应能在表内横滚');
    metric.tableScroll = scrolled;
    await screenshot('table-end');
    const wide = await read(`(() => {
      const formula = Array.from(document.querySelectorAll('.reader .math-display')).find(e =>
        e.scrollWidth > e.clientWidth + 1);
      if (!formula) return null;
      const overflow = formula.scrollWidth - formula.clientWidth;
      formula.scrollLeft = formula.scrollWidth;
      return { focusable: formula.tabIndex === 0, scrolled: formula.scrollLeft >= overflow - 1 };
    })()`);
    assert.ok(wide?.focusable && wide.scrolled,'长公式应可聚焦并横滚至末尾');
    await escape();
    await gone('.reader');
    await upload('公式小样', sample);
    await click('.doc-title','公式小样');
    await shown('.reader-md-table .katex');
    await gone('.toast');
    const visual = await read(`(() => {
      const reader=document.querySelector('.reader-blocks'), table=reader.querySelector('table.reader-md-table');
      const wrap=table.parentElement;
      const before=wrap.scrollLeft;wrap.scrollLeft=wrap.scrollWidth;
      const scroll=wrap.scrollLeft>before || wrap.scrollWidth<=wrap.clientWidth;
      wrap.scrollLeft=0;
      return { rows:[...table.rows].map(row=>row.cells.length),scroll,
        code:reader.querySelector('code')?.textContent,
        bad:[...reader.querySelectorAll('[data-math-state="source"]')].map(e=>e.textContent),
        formulas:reader.querySelectorAll('.katex').length,
        headings:reader.querySelectorAll('.reader-h').length };
    })()`);
    assert.deepEqual(visual.rows,[3,3,3]);
    assert.equal(visual.code,'# 注释\n[[代码段]] $x+1$');
    assert.equal(visual.headings,1);
    assert.ok(visual.scroll && visual.formulas>=7);
    assert.deepEqual(visual.bad,[badMath]);
    await screenshot('math');
    const line = '.reader-p:has(.math-unit)';
    await select(line,example);
    await select(line,'尾部原文','notes');
    await select('.reader-md-table tbody td:nth-child(2)',conditional);
    await select('.reader-p:has(.math-display)',display,'notes');
    await click('.reader-search-toggle');
    await type('.reader-search-input','A|B');
    await shown('.reader-search-hit.is-current .math-unit');
    assert.equal(await read(q('.reader-search-hit.is-current annotation') + '.textContent'), 'P(A|B)');
    await gone('.toast');
    await screenshot('search');
    await escape();
    await gone('.reader');
    await closeLeft();
    await qa();
    await ask('《公式小样》如何表示样本期望 ' + example + '？');
    await confirm(3);
    await shown(active + eq);
    assert.equal(await read(q(lastChip) + '.dataset.citeIndex') !== undefined,true);
    assert.doesNotMatch(await read(q(active.trim()) + '.textContent'), /原句待对照|\\mu\]\]/);
    await click(turn+'[data-qa-save]');
    await click(turn+'[data-qa-save-card]');
    await click(turn+'[data-qa-save]');
    await click(turn+'[data-qa-save-note]');
    if (!await read('Boolean(' + q('.note-body') + ')')) await click('.tab-main','笔记');
    await wait('AI 笔记保存原始公式',q('.note-body')+'.value.includes(' + JSON.stringify(example) + ')');
    await gone('.toast');
    await screenshot('note');
    await qa();
    await delay(650);
    await send('Page.reload',{ignoreCache:true});
    await shown(lastChip);
    for (const [key, text] of [['notes','尾部原文'],['notes',display],['notes',example],['notes',conditional]]) {
      await wait('刷新回读 '+key, savedCheck(key, text));
    }
    await click(lastChip);
    await shown('.reader-hit .katex');
    assert.equal(await read(q('.reader-hit annotation')+'.textContent'),'E[X]=\\mu');
    await screenshot('reopen');
    await escape();
    await gone('.reader');
    await tool('复习提纲');
    await click('.doc-toolbar-actions button','AI 重写');
    await shown('[data-qa-consent="outline"]');
    await click('.qa-consent-confirm');
    await wait('复习提纲', 'document.querySelectorAll(".outline-raw .katex").length === 2');
    await gone('.toast');
    await screenshot('outline');
    await qa();
    await tool('闪卡');
    await shown('.flashcard');
    await shown('.flashcard-front .katex');
    await click('[data-card-flip]');
    await shown('.flashcard-back .katex');
    await shown('.flashcard-quote .katex');
    await screenshot('card');
    await openLeft();
    await click('.nb-trigger');
    await click('.nb-pop button', '新建空本');
    await type('.nb-create-input', '公式练习');
    await click('.nb-create-submit');
    await gone('.nb-pop');
    await openLeft();
    await wait('切换空本', 'document.querySelectorAll(".doc-row").length === 0');
    await upload('练习',quizDoc);
    await closeLeft();
    await tool('闭卷自测');
    await shown('[data-quiz-start]');
    assert.equal(await read(q('[data-quiz-settings]')+'.open'),false);
    await click('[data-quiz-start]','开始 5 题');
    await shown('.quiz-q');
    const total = await read('Number(document.querySelector(".quiz-progress").getAttribute("aria-valuemax"))');
    assert.ok(total >= 1 && total <= 5);
    let stems = 0, options = 0, selections = 0;
    for (let i = 1; i <= total; i++) {
      await wait('当前题就绪',q('.quiz-progress')+'.getAttribute("aria-valuenow")==="'+i+'"');
      assert.equal(await read('document.querySelectorAll(".quiz-q").length'),1);
      assert.equal(await read('document.querySelectorAll(".quiz-explain,.option-tag,.quiz-reference,.quiz-q .cite").length'),0);
      await wait('公式已排版','!document.querySelector(".quiz-q [data-math-state=loading]")');
      const mathCount = await read('document.querySelectorAll(".quiz-stem .katex").length');
      stems += mathCount;
      options += await read('document.querySelectorAll(".option-text .katex").length');
      if (await read('Boolean(document.querySelector(".quiz-option"))')) {
        await click('.quiz-option');
        await shown('.quiz-option.is-selected');
        selections++;
      } else {
        await type('.quiz-input','0');
      }
      await gone('.toast');
      if (i === 1 || mathCount) await screenshot('quiz-' + i);
      assert.equal(await read('document.querySelectorAll(".quiz-explain,.option-tag,.quiz-reference,.quiz-q .cite").length'),0);
      if (i < total) await click('[data-quiz-next]');
    }
    assert.ok(stems>0 && options>0 && selections>0,'分题后题干和选项均须出现公式，选择后不能提前显示解析');
    await escape();
    await gone('.quiz-curtain');
    if (!mobile && theme === 'light') {
      const file = path.join(profile,'legacy.json');
      await fs.writeFile(file,JSON.stringify(legacyFixture()));
      await click('[data-top-more]');
      await click('.top-menu [data-open-backup="true"]');
      await shown('[data-backup-page-root]');
      const { root: rootNode } = await send('DOM.getDocument');
      const { nodeId } = await send('DOM.querySelector',{nodeId:rootNode.nodeId,selector:'[data-backup-file="true"]'});
      await send('DOM.setFileInputFiles',{files:[file],nodeId});
      await shown('[data-backup-preview="true"]');
      await click('[data-backup-restore="true"]');
      await shown('[data-backup-restored]');
      await click('.nb-trigger');
      await click('.nb-row-name','旧解析备份（从备份恢复）');
      await shown('.doc-legacy button');
      assert.equal(await read('document.querySelectorAll(".doc-legacy").length'),2);
      assert.equal(await read('document.querySelectorAll(".doc-legacy button").length'),1);
      await click('.doc-legacy button');
      await shown('.import-revision');
      await click('.import-conflict-cancel');
      await gone('.import-revision');
      assert.equal(await read('document.querySelectorAll(".doc-legacy").length'),2);
      await click('.doc-legacy button');
      await shown('.import-revision');
      await gone('.toast');
      await screenshot('revision');
      await click('.import-conflict-confirm');
      await gone('.import-revision');
      await shown('[data-doc-version="2"]');
      await click('.doc-title','旧讲义');
      await wait('旧档按原始文本修复',q('.reader-p')+'.textContent.includes("p<0.05 则拒绝原假设，若 p>0.05")');
      await escape();
      await gone('.reader');
      await click('[data-qa-hit-evidence] > summary');
      await click('.qa-sources .cite');
      await shown('.archive-reader-mark');
      assert.equal(await read(q('.archive-reader-mark')+'.textContent'),'若 p0.05 则不拒绝。');
      await gone('.toast');
      await screenshot('archive');
      await escape();
      await gone('.archive-reader');
      await upload('无原始文件', '若 p0.05 则不拒绝。');
      await shown('.import-revision');
      assert.ok(await read(q('.import-revision h2') + '.textContent.includes("正文一致")'));
      await click('.import-conflict-confirm');
      await gone('.import-revision');
      await gone('.doc-legacy');
      metric.legacy = true;
    }
    metric.mathFonts = katexFiles().filter(s=>/\.woff2?$/.test(s)).length;
    assert.ok(metric.mathFonts>0);
    assert.equal(metric.consoleErrors,0);
    assert.equal(metric.warnings,0);
    assert.equal(metric.exceptions,0);
    assert.equal(metric.foreignRequests,0);
    assert.equal(metric.overflow,0);
    assert.deepEqual(issues,[]);
    assert.ok(seen.every(s=>s.clean && s.valid));
    assert.ifError(cdp.handleError);
    results.push(metric);
    console.log('通过',tag,JSON.stringify(metric));
  } catch (error) {
    console.error(tag, '验收中断');
    if (screenshot) await screenshot('failure').catch(() => {});
    throw error;
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    if (server.exitCode === null) server.kill();
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('xunye-w2a-')) {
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
