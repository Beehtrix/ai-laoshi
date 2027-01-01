// npm run build && npm run smoke:w2b。只使用本机生产构建、合成课程笔记、回环流式服务及临时浏览器资料。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpConnection, findChrome, getFreePort, waitForDebugger, waitFor } from './smoke-test.mjs';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, '.screenshots', 'w2b');
const host = '127.0.0.1';
const fixture = name => fs.readFile(path.join(root, 'tests', 'fixtures', name), 'utf8');

// 合成过长尾句和有出处的正常回答。只保留断言需要的布尔值，不记录问题或请求正文。
const seen = [];
let stubError;
const stub = http.createServer((req,res)=>{
  handleMock(req,res).catch(error=>{
    // 将合成回答的失败交还给主流程，让 finally 先关掉本轮浏览器与回环服务。
    stubError=error;
    if(!res.headersSent)res.writeHead(500);
    res.end();
  });
});
async function handleMock(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url !== '/chat/completions') { res.writeHead(404).end(); return; }
  const {messages} = JSON.parse(body);
  const question = messages.at(-1).content.split('\n')[0];
  const length = question.includes('截断');
  const first = question.includes('完整句') ? '已经完成的一句。' : '';
  const cite = quote => {
    const block = messages.at(-1).content.split(/\n(?=\[\d+\] 《)/).find(part => part.split('原文：').at(-1).includes(quote));
    const index = block?.match(/^\[(\d+)\]/)?.[1];
    if (!index) throw Error('合成回答缺少对应的实际外发片段');
    return '['+index+'|'+quote+']';
  };
  const answer = length ? first + '这句因为长度限制还没能' :
    question.includes('只看假设') ? '这里假定超额准备金率为零' + cite('假设超额准备金率') + '。' :
    question.includes('推导步骤') ? '先从第一家银行的存款开始' + cite('第一家银行吸收存款') + '。' :
    question.includes('分母') ? '命中率看所有发出的提醒，召回率看全部真实问题' +
      cite('命中率的分母是提醒总数，召回率的分母是真实问题总数') + '。' :
      '核算包括生产法、收入法和支出法' + cite('GDP 可以用生产法、收入法和支出法三种方法计算') + '。';
  seen.push({ explain: messages[0].content.includes('从头讲'), clean: !/课程[:：]|tags:|\.webp|导航：/.test(body) });
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  for (const content of answer.match(/[\s\S]{1,8}/g)) {
    res.write('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n');
    await delay(15);
  }
  res.write('data: ' + JSON.stringify({choices:[{delta:{},finish_reason:length ? 'length' : 'stop'}]}) + '\n\n');
  res.end('data: [DONE]\n\n');
}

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
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'xunye-w2b-'));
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
    foreignRequests: 0, warnings: 0, overflow: 0, papers: 0, clicksToBackup: 2 };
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
    const requests = [];
    let lastRequestAt = Date.now();
    let local = false;
    cdp.on('Network.requestWillBeSent', ({request, type},sid) => {
      if (sid !== sessionId || !request.url.startsWith(baseUrl + '/')) return;
      lastRequestAt = Date.now();
      requests.push({api:request.url.startsWith(baseUrl + '/api/'), type,
        name: new URL(request.url).pathname.split('/').at(-1)});
    });
    let fileChooser;
    cdp.on('Page.fileChooserOpened', p => { fileChooser = p; });
    cdp.on('Runtime.exceptionThrown', () => { metric.exceptions++; });
    cdp.on('Runtime.consoleAPICalled', ({ type }) => {
      if (type === 'error' || type === 'assert') metric.consoleErrors++;
      if (type === 'warning') metric.warnings++;
    });

    const issues = [];
    cdp.on('Network.responseReceived', ({response},sid) => {
      if (sid !== sessionId || !response.url.startsWith(baseUrl)) return;
      if (response.status >= 400) issues.push(response.status);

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
      if (local && request.url === baseUrl + '/api/status') {
        const body = Buffer.from(JSON.stringify({connected:false, textAvailable:false, audioAvailable:false})).toString('base64');
        await send('Fetch.fulfillRequest',{requestId, responseCode:200, body,
          responseHeaders:[{name:'Content-Type',value:'application/json'}]});
        return;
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
      if(stubError)throw stubError;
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
      if (selector.includes('mode-option')) {
        assert.equal(await read(q(selector)+'.getAttribute("aria-pressed")'), 'true', '触屏切换问法后模式不符');
      }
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
    await send('Page.navigate', {url:baseUrl + '/'});
    await shown('[data-qa-empty-sample]');
    await wait('主题', 'document.documentElement.dataset.theme === ' + JSON.stringify(theme));
    await read('document.fonts.ready.then(()=>true)');
    assert.deepEqual(await read('[innerWidth,innerHeight]'),[width,height]);

    const turn = '.qa-turn:not(.qa-turn-pending):last-child ';
    const before = (a,b) => read('Boolean(' + q(turn+a) + '.compareDocumentPosition(' + q(turn+b) + ') & 4)');
    const visible = selector => read('(() => { const b=' + q(selector) +
      '.getBoundingClientRect();return b.width>0 && b.height>0 && b.left>=0 && b.right<=innerWidth && b.top>=0 && b.bottom<=innerHeight; })()');
    const openRight = async () => {
      if (mobile && !await read('Boolean(' + q('.drawer-right') + ')')) await click('[aria-label="打开复习面板"]');
      await shown('[data-main-tools]');
    };
    const experiments = async () => {
      await openRight();
      if (!await read(q('[data-experiments]') + '.open')) await click('[data-experiments] > summary');
      await shown('[data-experiment="compare"]');
    };
    const ask = async (question, consent = false, remember = false) => {
      const count = await read("document.querySelectorAll('[data-qa-turn-id]').length");
      await type('.qa-textarea',question);
      await click('.qa-send');
      if (consent) {
        await shown('.qa-consent');
        assert.equal(await read(q('[data-consent-whole]') + '.checked'), false);
        await click(remember ? '[data-consent-book]' : '.qa-consent-confirm');
      }
      await wait('提问完成', "document.querySelectorAll('[data-qa-turn-id]').length===" + (count+1) +
        " && !document.querySelector('.qa-turn-pending')");
      await read('document.fonts.ready.then(()=>true)');
      await delay(120);
    };
    const unconnectedStep = async (key, question) => {
      if (key.startsWith('think')) await wait('已切到先想',q('[data-qa-mode-option="think"]')+'.getAttribute("aria-pressed")==="true"');
      // 首屏的折叠内容会在空闲时加载字体。等页面自然静默后再输入，不预热题目或排除资源类型。
      await waitFor('前序页面请求完成', async () =>
        Date.now() - lastRequestAt >= 1400 && await read('document.readyState==="complete" && document.fonts.status==="loaded"'),
        12000, 60);
      const pos = requests.length, upstream = seen.length;
      await ask(question);
      await delay(1000);
      const traffic = requests.slice(pos);
      const live = traffic.filter(r => r.api || r.type === 'XHR' || r.type === 'Fetch');
      metric[key] = {requests: live.length, upstream: seen.length-upstream,
        static: traffic.filter(r => !live.includes(r)).map(r=>r.name)};
      console.log(key,JSON.stringify(metric[key]));
      assert.deepEqual(live, []);
      if (key !== 'offline') assert.deepEqual(traffic, [], '本地计算与先想期间不应新发资源请求');
      assert.equal(seen.length, upstream);
      assert.equal(await read('Boolean(' + q('.qa-consent') + ')'), false);
    };
    const menu = width <= 600 ? '[data-mobile-notebook] .nb-trigger' : '.topbar .nb-trigger';
    const openNotebook = async () => {
      if (width <= 600) await openLeft();
      assert.ok(await visible(menu));
      if (mobile) assert.ok(await read(q(menu+' .nb-current-name')+'.textContent.trim().length > 1'));
      await click(menu);
      await shown('.nb-pop');
      if (mobile) await shown('.drawer-left .nb-pop');
      assert.ok(await visible('.nb-pop [data-open-backup]'));
      assert.ok(await visible('.nb-create-toggle'));
    };
    await screenshot('01-首页');
    // 冷启动首问也不能为了加载新字形、检查服务状态或请求讲解而联网。
    await unconnectedStep('coldCalculation','把阈值从 3 调到 4');
    await shown(turn+'.deduce-conclusion');
    await screenshot('01b-首问本地计算');
    await openNotebook();
    await screenshot('02-学习本菜单');
    await click('.nb-pop [data-open-backup]');
    await shown('[data-backup-page-root]');
    await gone('.drawer-left');
    await shown('[data-open-readonly]');
    await screenshot('03-备份');
    await click('[data-open-readonly]');
    await shown('.readonly-page, [data-readonly-page-root]');
    await qa();
    await openRight();
    assert.deepEqual(await read("Array.from(document.querySelectorAll('[data-main-tools] .six-label'),b=>b.textContent)"),
      ['闭卷自测','闪卡','复习提纲','知识图谱']);
    assert.equal(await read(q('[data-experiments]')+'.open'), false);
    assert.equal(await read(q('[data-artifact-group="preset"]')+'.open'), false);
    metric.preset = await read("document.querySelectorAll('[data-preset-artifact]').length");
    assert.equal(metric.preset,12);
    await screenshot('04-四格与示例');
    await experiments();
    assert.equal(await read("document.querySelectorAll('[data-experiments] button:not([data-open-discovery])').length"),10);
    assert.equal(await read("document.querySelectorAll('[data-experiments] [data-open-discovery]').length"),1);
    assert.equal(await read("document.querySelectorAll('.left-panel [data-open-discovery]').length"),0);
    await screenshot('05-实验区');
    await click('[data-experiments] > summary');
    await click('[data-artifact-group="preset"] > summary');
    await click('[data-preset-artifact="lecture"]');
    await shown('.lecture-page');
    await screenshot('06-示例串讲');
    if (!mobile) await click('[data-artifact-group="preset"] > summary');
    await qa();
    await ask('命中率和召回率的分母有什么不同？', true, true);
    await shown(turn + '.grounded .qa-answer');
    assert.match(await read(q(turn+'.grounded .qa-answer .cite')+'.getAttribute("aria-label")'),/命中率的分母是提醒总数/);
    assert.ok(await visible(turn + '.grounded .qa-answer'));
    assert.ok(await read(q(turn + '.grounded .qa-answer') + ".getBoundingClientRect().bottom < document.querySelector('.qa-inputbar').getBoundingClientRect().top"));
    assert.equal(await read(q(turn+'[data-qa-hit-evidence]')+'.open'),false);
    assert.ok(await before('.qa-answer','[data-qa-hit-evidence]'));
    assert.equal(await read('Boolean('+q(turn+'.freq-deduce')+' || '+q(turn+'.data-figure')+')'),false);
    await screenshot('07-概念先答');
    await shown('[data-qa-direct]');
    await unconnectedStep('calculation','把阈值从 3 调到 4');
    await shown(turn + '.deduce-conclusion');
    assert.match(await read(q(turn+'.deduce-conclusion') + '.textContent'), /72\.2%.*54\.2%/);
    assert.match(await read(q(turn+'[data-qa-hit-evidence] > summary')+'.textContent'),/^依据 [1-9]\d* 处原文$/);
    assert.ok(await before('.deduce-conclusion','.freq-deduce'));
    assert.ok(await before('.freq-deduce','[data-qa-hit-evidence]'));
    await screenshot('08-本地计算');
    // 旧脚本主动授权后，“让 AI 讲”现在也会复用本书许可。
    // 确认与取消的测试要显式切回每次确认，两次本地操作仍在已授权时做。
    const askEachTime = async () => {
      await click('[data-settings]');await click('[data-setting="1"]');
      await click('.setting-segments button','每次确认');
      await click('[data-settings-close]');await gone('.settings[open]');
      await gone('[data-qa-direct]');
    };
    await askEachTime();
    const beforeCancel=seen.length;
    await click(turn+'[data-explain-turn]','让 AI 讲讲');
    await shown('.qa-consent');
    await click('.qa-consent-cancel');
    await gone('.qa-consent');
    await gone('.qa-turn-pending');
    assert.equal(seen.length,beforeCancel);
    await ask('命中率和召回率的分母有什么不同？', true, true);
    await shown('[data-qa-direct]');
    await click('[data-mode-trigger]');
    await click('[data-qa-mode-option="think"]');
    await unconnectedStep('thinkDirect','命中率和召回率的分母有什么不同？');
    assert.doesNotMatch(await read(q(turn.trim())+'.textContent'), /提醒总数|真实问题总数/);
    await askEachTime();
    await click(turn+'[data-explain-turn]','让 AI 讲');
    await shown('.qa-consent');
    assert.match(await read(q('.qa-consent')+'.textContent'), /从头讲/);
    await screenshot('09-揭示确认');
    await click('[data-consent-book]');
    await shown(turn+'.grounded');
    await gone('.qa-turn-pending');
    assert.ok(seen.at(-1).explain);
    await shown('[data-qa-direct]');
    await click('[data-mode-trigger]');
    await click('[data-qa-mode-option="brief"]');
    await ask('命中率怎么算？模拟截断');
    await shown(turn+'[data-stream-truncated]');
    assert.match(await read(q(turn+'[data-stream-truncated]')+'.innerText'), /回答太长被截断了，可以缩小问题再问。/);
    assert.match(await read(q(turn+'[data-claim-status="checking"]')+'.textContent'),/没能/);
    assert.match(await read(q(turn+'.grounded-details')+'.textContent'),/未写完/);
    await click(turn+'[data-qa-save]');
    await shown(turn+'[data-qa-save-note]');
    assert.equal(await read('Boolean('+q(turn+'[data-qa-save-card]')+')'),false);
    await click(turn+'[data-qa-save]');
    await screenshot('10-截断无闪卡');
    await ask('命中率的分母？模拟先有完整句再截断');
    await click(turn+'[data-qa-save]');
    await shown(turn+'[data-qa-save-card]');
    assert.equal(await read("document.querySelectorAll('.qa-turn:last-child .grounded-sentence[data-claim-status=checking]').length"),1);
    await screenshot('11-保留完整句');
    await click(turn+'[data-qa-save-card]');
    await tool('闪卡');
    await click('[data-card-flip]');
    await shown('.flashcard-back');
    const saved = await read(q('.flashcard-back') + '.textContent');
    assert.match(saved,/已经完成的一句/);
    assert.doesNotMatch(saved,/这句因为长度限制/);
    await screenshot('11b-存卡排除半句');
    await qa();

    await openNotebook();
    await click('.nb-create-toggle');
    await shown('.nb-create-input');
    const name = await read(q('.nb-create-input')+'.value');
    await click('.nb-create-submit');
    await gone('.nb-pop');
    await gone('.drawer-left');
    if (width <= 600) await openLeft();
    await wait('新本可见',q(menu)+'.textContent.includes('+JSON.stringify(name)+')');
    if (width <= 600) await closeLeft();
    await wait('空本主按钮',q('[data-home-import]')+'?.textContent.trim()==="选择文件"');
    await screenshot('12-空本');
    fileChooser = null;
    await click('[data-home-import]');
    await waitFor('空本导入选择器', () => fileChooser);
    const paths = [];
    for (const [id, title] of [['gdp','经济核算'],['money','金融学'],['prob','概率论']]) {
      const raw = await fixture(id+'.md') + (id === 'prob' ? '' : '\n\n' + await fixture(id+'_extra.md'));
      const file = path.join(profile,title+'.md');
      await fs.writeFile(file, raw, 'utf8');
      paths.push(file);
    }
    await send('DOM.setFileInputFiles',{files:paths,backendNodeId:fileChooser.backendNodeId});
    await openLeft();
    await wait('三科勾选', "document.querySelectorAll('.doc-row .checkbox-hit[aria-checked=true]').length===3");
    assert.match(await read(q('.doc-scope')+'.getAttribute("aria-label")'),/字/);
    await screenshot('13-三科导入');
    await closeLeft();
    await click('[data-top-more]');
    assert.ok(await visible('.top-menu [data-open-backup]'));
    await click('[data-top-more]');
    await ask('GDP 三种方法怎么算',true);
    await shown('[data-qa-direct]');
    await askEachTime();
    const previous = await read(q(turn.trim())+'.textContent');
    assert.doesNotMatch(previous,/未写完|原句待对照|出处无效/);
    assert.ok(previous.includes('收入法') && !previous.includes('顺序步进图'));
    await screenshot('14-GDP');
    await openLeft();
    await click('.doc-row .checkbox-hit');
    await closeLeft();
    assert.equal(await read(q(turn.trim())+'.textContent'),previous);
    await openLeft();
    await click('.doc-row .checkbox-hit');
    await closeLeft();
    await experiments();
    await click('[data-experiment="compare"]');
    await shown('.compare-page');
    assert.match(await read(q('.compare-page')+'.textContent'),/这几份资料没有可对照的共同概念。/);
    assert.equal(await read("document.querySelectorAll('.compare-page td').length"),0);
    metric.sampleCells = 0;
    await screenshot('15-三科不建表');
    await qa();
    // 两问都命中同一章节，是否挂图只能取决于回答最终引用的段落。
    await ask('存款逐轮派生推导步骤，只看假设',true);
    assert.equal(await read('Boolean(' + q(turn + '.step-diagram') + ')'), false);
    await ask('存款逐轮派生推导步骤是什么？',true);
    await shown(turn+'.step-diagram');
    assert.ok(await before('.qa-answer','.step-diagram'));
    assert.ok(await before('.step-diagram','[data-qa-hit-evidence]'));
    const oldDiagram = await read(q(turn+'.step-diagram')+'.textContent');
    assert.equal(await read(q(turn+'.sd-evidence .cite')+'.textContent.trim()'),
      await read(q(turn+'.qa-answer .cite')+'.textContent.trim()'));
    await openLeft();
    const moneyIds = await read(`Array.from(document.querySelectorAll('.doc-title'))
      .filter(el=>el.getClientRects().length && el.innerText.trim()==='金融学').map(el=>el.dataset.docId)`);
    assert.equal(moneyIds.length,1,'可见标题金融学应唯一');
    assert.ok(moneyIds[0]);
    const toggled = '.doc-row:has(.doc-title[data-doc-id='+JSON.stringify(moneyIds[0])+']) .checkbox-hit';
    assert.match(await read(q(toggled)+".closest('.doc-row').textContent"),/金融学/);
    await click(toggled);
    assert.equal(await read(q(turn+'.step-diagram')+'.textContent'),oldDiagram);
    await click(toggled);
    await closeLeft();
    await screenshot('15b-按AI实际引用挂图');
    metric.citedSteps = true;
    await click('[data-mode-trigger]');
    await click('[data-qa-mode-option="think"]');
    await unconnectedStep('think','基础货币由哪两部分构成？');
    assert.doesNotMatch(await read(q(turn.trim())+'.textContent'), /商业银行|准备金|流通中现金|业银|切词/);
    assert.doesNotMatch(await read('document.body.textContent'), /流通中现金与商业银行存款准备金/);
    assert.equal(await read('Boolean('+q(turn+'[data-qa-hit-evidence]')+' || '+q(turn+'[data-qa-save], '+turn+'[data-qa-save-card]')+')'),false);
    await screenshot('16-引导问题');
    const atReveal = requests.filter(r=>r.api).length;
    await click(turn+'.qa-think-reveal','看原句');
    await shown(turn+'.qa-think-revealed');
    assert.match(await read(q(turn.trim())+'.textContent'), /流通中现金与商业银行存款准备金/);
    assert.equal(requests.filter(r=>r.api).length,atReveal);
    await screenshot('17-揭示原句');

    local = true;
    await send('Page.reload',{ignoreCache:true});
    await shown('.qa-textarea');
    await wait('本地模式',q('[data-qa-service="offline"]')+'?.textContent.includes("AI 暂时没连上")');
    await click('[data-mode-trigger]');
    await click('[data-qa-mode-option="brief"]');
    await unconnectedStep('offline','基础货币由哪两部分构成');
    const body = await read(q(turn.trim())+'.textContent');
    assert.match(body,/资料里最相关的原句.*不一定直接回答问题.*流通中现金.*准备金/s);
    assert.doesNotMatch(body,/已拒答|逐句核验|缺口/);
    const quotes = await read("Array.from(document.querySelectorAll('.qa-turn:last-child .qa-local-line'),l=>l.querySelector('.qa-local-step-label')?.textContent)");
    assert.ok(quotes.length >= 1 && quotes.length <= 3 && quotes.every(q=>q.includes('金融学')));
    await screenshot('18-本地相关原句');
    await click(turn+'[data-qa-hit-evidence] > summary');
    await shown(turn+'.hit-item');
    await screenshot('19-展开依据');
    await ask('存款逐轮派生推导步骤是什么？');
    await shown(turn+'.step-diagram');
    const stepText = await read(q(turn+'.step-diagram')+'.textContent');
    assert.doesNotMatch(stepText,/\.webp|轮次 ｜/);
    await screenshot('20-步进图');
    await openLeft();
    const money = toggled;
    assert.equal(await read(q(money)+'.getAttribute("aria-checked")'),'true');
    await click(money);
    assert.equal(await read(q(money)+'.getAttribute("aria-checked")'),'false');
    await closeLeft();
    assert.equal(await read(q(turn+'.step-diagram')+'.textContent'),stepText);
    await delay(400);
    await send('Page.reload',{ignoreCache:true});
    await shown(turn+'.step-diagram');
    assert.equal(await read(q(turn+'.step-diagram')+'.textContent'),stepText);
    await openLeft();
    await click(money);
    await closeLeft();
    await tool('闪卡');
    await click('.cards-page button','从已勾选资料生成闪卡');
    await shown('[data-card-flip]');
    assert.match(await read(q('.flashcard-front')+'.textContent'), /GDP|基础货币|货币乘数/);
    assert.match(await read(q('.flashcard-tags')+'.textContent'), /笔记自带/);
    await click('[data-card-flip]');
    await wait('笔记自带', "document.querySelector('.cards-page')?.textContent.includes('笔记自带')");
    await screenshot('21-笔记自带闪卡');
    await experiments();
    await click('[data-experiment="lecture"]');
    await shown('.lecture-page');
    const pronunciation = await read("Array.from(document.querySelectorAll('.lecture-read-input'),e=>e.value)");
    assert.ok(pronunciation.length>0);
    assert.doesNotMatch(pronunciation.join(' '),/\\(?:text|operatorname|frac)|\$/);
    metric.previewFormulas = pronunciation.filter(s=>s.includes('此处有公式，请看原文')).length;
    assert.ok(metric.previewFormulas>0);
    assert.doesNotMatch(pronunciation.join(' '), /营业盈余 GDP 支出法|中间投入 GDP 收入法|::| ｜ /);
    await screenshot('22-朗读串讲');
    const earlierLecture = await read(q('.lecture-cover-title')+'.textContent.trim()');
    await read("document.querySelector('.lecture-read-input').select()");
    await send('Input.insertText',{text:'校对过的课程串讲第一句。'});
    await wait('记录自定义读法', q('.lecture-read-input')+'.value.startsWith("校对过的课程串讲")');

    // 逐份通过真实出题与提交入口生成。核对提交后落入 IndexedDB 的原文、术语、出处与选项。
    const attempts = 'new Promise((resolve,reject)=>{const r=indexedDB.open("xunye-db");r.onerror=()=>reject(r.error);r.onsuccess=()=>{'+
      'const db=r.result, a=db.transaction("nb_workspaces").objectStore("nb_workspaces").getAll();'+
      'a.onsuccess=()=>{resolve(a.result.flatMap(row=>row.workspace.quizAttempts||[]));db.close();};};})';
    for (let i=0; i<20; i++) {
      await tool('闭卷自测');
      await shown('.quiz-setup');
      assert.equal(await read(q('[data-quiz-settings]') + '.open'), false);
      assert.equal(await read(q('[data-quiz-start]') + '.innerText'), '开始 5 题');
      await click('[data-quiz-settings] summary');
      await read('(() => { const [count,difficulty]=document.querySelectorAll(".quiz-select");' +
        'count.value="' + [10,5,8,3][i%4] + '";count.dispatchEvent(new Event("change",{bubbles:true}));' +
        'difficulty.value="' + ['medium','easy','hard'][i%3] + '";difficulty.dispatchEvent(new Event("change",{bubbles:true})); })()');
      await click('[data-quiz-start]','开始 ' + [10,5,8,3][i%4] + ' 题');
      await shown('.quiz-q');
      const n = await read("Number(document.querySelector('.quiz-progress').getAttribute('aria-valuemax'))");
      assert.ok(n>0 && n<=[10,5,8,3][i%4]);
      if (n<[10,5,8,3][i%4]) {
        assert.ok((await read(q('.quiz-body')+'.textContent')).includes('这份资料只够出 ' + n + ' 道可靠的题。'));
      }
      for (let page = 1; page <= n; page++) {
        const state = await read(`(() => {
          const list = document.querySelectorAll('.quiz-q');
          const item = list[0];
          const panel = document.querySelector('.quiz-body');
          panel.scrollTop = panel.scrollHeight;
          const bar = document.querySelector('.quiz-actions').getBoundingClientRect();
          return {
            at: Number(document.querySelector('.quiz-progress').getAttribute('aria-valuenow')),
            length: list.length,
            text: item.textContent,
            clean: !item.querySelector('.quiz-explain,.option-tag,.quiz-reference,.cite,.quiz-wrong-review'),
            unobstructed: item.getBoundingClientRect().bottom <= bar.top + 1 && bar.top < innerHeight && bar.bottom <= innerHeight + 1,
            premature: Boolean(document.querySelector('[data-quiz-submit]:enabled'))
          };
        })()`);
        assert.equal(state.at,page);
        assert.equal(state.length,1);
        assert.ok(state.clean && !state.premature,'一屏只测一题，作答前不泄题或允许交卷');
        assert.doesNotMatch(state.text,/课程[:：]|tags:|\.webp|导航：|::|Gross Domestic Product/);
        assert.ok(state.unobstructed,'答题栏不应遮挡任何一题');
        if (i===0 && page===1) await screenshot('23-自测不足题量');
        if (i===0 && page===n) await screenshot('24-自测提交栏');
        await read(`(() => {
          const item = document.querySelector('.quiz-q');
          const opt = item.querySelector('.quiz-option');
          if (opt) opt.click();
          else {
            const input = item.querySelector('.quiz-input');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'0');
            input.dispatchEvent(new Event('input',{bubbles:true}));
          }
        })()`);
        if (page < n) {
          await wait('下一题可用',"Boolean(document.querySelector('[data-quiz-next]:enabled'))");
          await read("document.querySelector('[data-quiz-next]').click()");
          await wait('题号递增',q('.quiz-progress')+'.getAttribute("aria-valuenow")==="'+(page+1)+'"');
        }
      }
      await click('[data-quiz-submit]');
      await shown('.quiz-result');
      await wait('自测落盘',(attempts)+'.then(rows=>rows.length==='+(i+1)+')');
      await click('.quiz-top button');
      await gone('.quiz-curtain');
    }
    const papers = await read(attempts);
    assert.equal(papers.length,20);
    for (const paper of papers) {
      const quotes=new Set(), topics=new Set();
      for (const question of paper.questions) {
        const quote=question.sourceQuote;
        assert.ok(quote && !quotes.has(quote));
        quotes.add(quote);
        const term = question.subject ?? question.calc?.label ?? question.calc?.resultLabel ?? question.calc?.fractionLabel ??
          (question.type === 'cloze' ? question.answerText : question.conditions?.[0]);
        assert.ok(term && !topics.has(term));
        topics.add(term);
        if (['numeric','conditional'].includes(question.type)) assert.doesNotMatch(question.citation.heading,/例题|练习/);
        assert.doesNotMatch(question.options.join(' '),/课程[:：]|tags:|\.webp|导航：|[｜|]|::/);
      }
      metric.papers++;
    }
    metric.questionCounts = papers.map(p=>p.questions.length);
    // 增补一份确实含共同概念的合成资料，防止把“从不出表”误算作通过。
    await upload('核算补充','# 定义\n\n常住单位：经济活动中心位于本国的单位。\n\n最终产品：当期不再加工的产品。');
    await closeLeft();
    await experiments();
    await click('[data-experiment="compare"]');
    await shown('.compare-table');
    metric.commonCells=await read('document.querySelectorAll(".compare-table tbody td").length');
    assert.ok(metric.commonCells>0 && metric.commonCells<=48);
    assert.doesNotMatch(await read(q('.compare-table')+'.textContent'), /课程名|导航|tags|冲突/);
    const comparison = await read(q('.compare-title')+'.textContent');
    await screenshot('25-共有概念');
    await openLeft();
    await click('.scope-toggle');
    await upload('公式朗读测试','# 资产核算\n\n固定资产净获得 $=\\text{获得} - \\text{处置}$，必须以当期价格记录。\n\n计算时应先看 $\\frac{a}{b}$ 里的分母是否为零。');
    await wait('仅朗读样本勾选', "document.querySelectorAll('.doc-row .checkbox-hit[aria-checked=true]').length===1");
    await closeLeft();
    if (width <= 600) {
      await shown('.qa-textarea');
      const picked = await read(`(() => {
        const tabs = document.querySelector('[data-all-tabs]');
        const option = Array.from(tabs.options).find(item => item.textContent === '对照表');
        if (!option) return false;
        tabs.value=option.value;
        tabs.dispatchEvent(new Event('change',{bubbles:true}));
        return true;
      })()`);
      assert.ok(picked,'资料页切回问答后，对照表页签仍应保留');
      await shown('.compare-table');
      assert.equal(await read(q('.compare-title')+'.textContent'), comparison);
    }
    await click('.compare-page .doc-toolbar-actions button','重新生成');
    await wait('没有共有概念时收起上一次的表', '!document.querySelector(".compare-table") && '+
      q('.compare-page')+'.textContent.includes("这几份资料没有可对照的共同概念。")');
    await openRight();
    await click('.artifact-row .artifact-title',comparison);
    await shown('.compare-table');
    assert.equal(await read('document.querySelectorAll(".compare-table tbody td").length'),metric.commonCells);
    metric.reopenedComparison=true;
    await gone('.toast');
    await screenshot('25b-从最近产物重开旧表');
    await experiments();
    await click('[data-experiment="lecture"]');
    await shown('.lecture-read-input');
    const proof = await read("Array.from(document.querySelectorAll('.lecture-read-input'),e=>e.value)");
    assert.doesNotMatch(proof.join(' '), /\\(?:text|operatorname|frac)|\$/);
    metric.spokenFormulas = proof.filter(s=>s.includes('此处有公式，请看原文')).length;
    assert.ok(metric.spokenFormulas>0,'朗读稿应实际覆盖公式');
    await gone('.toast');
    await read("(() => { const e=Array.from(document.querySelectorAll('.lecture-read-input')).find(e=>e.value.includes('此处有公式'));e.scrollIntoView({block:'center'}); e.focus({preventScroll:true});const i=e.value.indexOf('此处有公式'); e.setSelectionRange(i,i+12);e.scrollLeft=i*15;})()");
    await screenshot('26-公式读法');
    await delay(480);
    await send('Page.reload',{ignoreCache:true});
    await shown('.lecture-cover-title');
    const latestLecture = await read(q('.lecture-cover-title')+'.textContent.trim()');
    assert.notEqual(latestLecture,earlierLecture);
    await openRight();
    const more = '[data-artifact-more]';
    if (await read('Boolean(' + q(more) + ') && !'+q(more)+'.open')) await click(more+' > summary');
    await click('.artifact-row .artifact-title',earlierLecture);
    await gone('.drawer-right');
    await wait('旧串讲校对过的读法可重开',q('.lecture-read-input')+'?.value.startsWith("校对过的课程串讲")');
    assert.equal(await read(q('.lecture-cover-title')+'.textContent.trim()'),earlierLecture);
    await screenshot('27-旧串讲校对回读');
    await openRight();
    await click('.artifact-row .artifact-title',latestLecture);
    await wait('新串讲可重新打开',q('.lecture-cover-title')+'?.textContent.trim()==='+JSON.stringify(latestLecture));
    assert.ok(await read(q('.lecture-read-input')+'.value.includes("此处有公式")'));
    metric.oldLecture = true;
    // 独立造五份资料，验证上限同时受约束，也验证零命中时没有可存卡片。
    const beforeStress = seen.length;
    await qa();
    await openNotebook();
    await click('.nb-create-toggle');
    await shown('.nb-create-input');
    await read('document.querySelector(".nb-create-input").select()');
    await send('Input.insertText',{text:'很长很长的课程复习笔记 · 期末模拟测试资料'});
    await click('.nb-create-submit');
    await gone('.nb-pop');
    await gone('.drawer-left');
    await wait('空本',q('[data-home-import]')+'?.textContent.includes("选择文件")');
    assert.equal(await read("document.documentElement.scrollWidth"),width);
    await screenshot('28-长本名');
    await openNotebook();
    await click('.nb-pop [data-open-backup]');
    await shown('[data-backup-page-root]');
    await qa();
    for (let i=0; i<5; i++) {
      const lines=['---','课程: 课程'+i,'类型: 笔记','tags: [样本]','---','# 资料'+i,'## 共同指标'];
      for (let j=1; j<=16; j++) lines.push('共同指标'+j+'：'+(10+j)+' 条。');
      lines.push('独立字段'+i+'：123 条。','## 问题集');
      for (let j=0;j<10;j++)lines.push('资料'+i+'问题'+j+' :: 自带答案'+j);
      await upload('样本'+i,lines.join('\n'));
    }
    await closeLeft();
    await experiments();
    await click('[data-experiment="compare"]');
    await shown('.compare-dim-table');
    const info=await read('(()=>{const t=document.querySelector(".compare-dim-table"); return {rows:t.tBodies[0].rows.length,items:t.tHead.rows[0].cells.length-1,cells:document.querySelectorAll(".compare-table tbody td").length,bad:/独立字段|课程|tags/i.test(t.textContent)};})()');
    assert.deepEqual(info,{rows:4,items:12,cells:48,bad:false});
    metric.table=info;
    await gone('.toast');
    await screenshot('29-对照表上限');
    await tool('闪卡');
    await click('.cards-page button','从已勾选资料生成闪卡');
    await shown('[data-flashcard-card]');
    assert.match(await read(q('[data-flashcard-card]')+'.getAttribute("aria-label")'),/共 40 张/);
    assert.match(await read(q('.flashcard-tags')+'.textContent'),/笔记自带/);
    await gone('.toast');
    await screenshot('30-自带卡上限');
    await qa();
    await ask('ZQXUNRELATED999ZZZ');
    await click(turn+'[data-qa-save]');
    await shown(turn+'[data-qa-save-note]');
    assert.ok(await read('Boolean(' +q(turn+'[data-zero-hits]')+') && !' +q(turn+'[data-qa-save-card]')));
    assert.equal(seen.length,beforeStress);
    await screenshot('31-零命中');
    metric.cards=40;
    metric.zeroHitsNoCard=true;
    assert.ok(seen.every(s=>s.clean));
    assert.equal(metric.consoleErrors,0);
    assert.equal(metric.warnings,0);
    assert.equal(metric.exceptions,0);
    assert.equal(metric.foreignRequests,0);
    assert.equal(metric.overflow,0);
    assert.deepEqual(issues,[]);
    assert.ifError(cdp.handleError);
    assert.ifError(stubError);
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
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('xunye-w2b-')) {
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
}

try {
  for (const [width, height] of [[1440, 900], [390, 844], [550, 844]]) {
    for (const theme of ['light', 'dark']) {
      if (!process.argv[2] || process.argv[2] === width + '-' + theme) await run(width, height, theme);
    }
  }
  assert.ok(results.length>0);
  if (!process.argv[2]) {
    const title = '循页 W2-B · 浏览器验收图册';
    const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>'+title+
      '</title><style>body{font:16px system-ui;background:#f3f3ef;color:#252726;margin:2rem}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:24px}img{max-width:100%;height:auto}a{color:inherit}figure{margin:0}figcaption{margin-bottom:.5rem}</style><h1>'+title+
      '</h1><p>合成资料，本机回环服务。点击图片查看原始尺寸。</p><nav>'+
      results.map((r,i)=>'<a href="#s'+i+'">'+r.viewport.join(' × ')+' '+(r.theme==='dark'?'深色':'浅色')+'</a>').join('　')+'</nav>'+
      results.map((r,i)=>'<h2 id="s'+i+'">'+r.viewport.join(' × ')+' '+(r.theme==='dark'?'深色':'浅色')+'</h2><main>'+
      r.screenshots.map(name=>'<figure><figcaption>'+name.split('-').slice(2).join(' ').slice(0,-4)+'</figcaption><a href="'+name+'"><img loading="lazy" alt="'+name+'" src="'+name+'"></a></figure>').join('')+'</main>').join('')+'</html>';
    await fs.writeFile(path.join(output,'index.html'), html);
    await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  }
} finally {
  stub.closeAllConnections();
  stub.close();
}
