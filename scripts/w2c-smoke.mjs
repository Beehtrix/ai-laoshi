// npm run build && npm run smoke:w2c。只使用本机生产构建、合成课程笔记、回环流式服务及临时浏览器资料。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpConnection, findChrome, getFreePort, waitForDebugger, waitFor } from './smoke-test.mjs';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, '.screenshots', 'w2c');
const host = '127.0.0.1';
const temp = path.join(root, '.tmp');
const results = [];

// 在浏览器按布局计算；图册只记录数量和控件类别，绝不写入资料或请求正文。
function inspectPage() {
  const modal = document.querySelector('dialog[open], .quiz-curtain, .palette-overlay') ??
    document.querySelector('.drawer[aria-modal="true"]');
  const layer = modal ?? document;
  const menu = layer.querySelector('.top-menu, .save-menu, .nb-pop');
  const shown = element => {
    if (element.closest('[hidden],.sr-only') || !element.getClientRects().length) return false;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.matches('details:not([open])') && !parent.querySelector(':scope > summary')?.contains(element)) return false;
    }
    const style = getComputedStyle(element);
    return style.visibility !== 'hidden' && Number(style.opacity) > 0 && style.display !== 'none';
  };
  const elements = [...layer.querySelectorAll('*')].filter(shown);
  const terms = /受控|外发|同源|冻结|锚点|快照|修订|核验|词法|预制|凭据|本册/g;
  const text = elements.flatMap(el => [
    ...[...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent),
    el.matches('input:not([type="password"]):not([type="file"]), textarea') ? (el.value || el.placeholder) : ''
  ]).join(' ');
  const banned = [...new Set(text.match(terms) ?? [])];
  const rootStyle = getComputedStyle(document.documentElement);
  const color = name => {
    const rgb = rootStyle.getPropertyValue(name).trim().slice(1).match(/../g).map(n => parseInt(n,16));
    return 'rgb(' + rgb.join(', ') + ')';
  };
  const identify = el => el.classList[0] ?? el.localName;
  const yellows = ['--mark','--mark-strong','--amber','--mark-edge'].map(color);
  const stray = elements.filter(el => {
    const cs = getComputedStyle(el);
    return [cs.color,cs.backgroundColor,cs.borderLeftColor,cs.stroke,cs.fill].some(c=>yellows.includes(c)) &&
      !el.closest('.cite, .reader-hit, .reader-search-hit, .archive-reader-quote, .archive-reader-mark, .quiz-source-quote, .quiz-wrong-quote');
  }).map(identify);
  const controls = elements.filter(el => (!menu || menu.contains(el)) &&
    el.matches('button,summary,input,textarea,select,a[href],[role=button],[role=link],[role=switch],[role=tab],[role=menuitem],[contenteditable=true]') && !el.classList.contains('drawer-scrim'));
  const targets = controls.map(el => {
    const label = el.matches('input[type=checkbox],input[type=radio]') && el.closest('label');
    const b = (label || el).getBoundingClientRect();
    const extra = el.matches('.cite') ? getComputedStyle(el,'::after') : null;
    const w = Math.max(b.width, parseFloat(extra?.width) || 0);
    const h = Math.max(b.height, parseFloat(extra?.height) || 0);
    const x = b.left + (b.width - w)/2, y = b.top + (b.height - h)/2;
    return {el, name:identify(el), x, y, w, h, right:x+w, bottom:y+h};
  });
  // 滚动区只比较实际露出的矩形，触控尺寸仍量取整个控件。
  const visible = targets.map(target => {
    const t = {...target};
    const clip = (box, x, y) => {
      if (x) { t.x=Math.max(t.x,box.left); t.right=Math.min(t.right,box.right); }
      if (y) { t.y=Math.max(t.y,box.top); t.bottom=Math.min(t.bottom,box.bottom); }
    };
    clip({left:0,top:0,right:innerWidth,bottom:innerHeight},true,true);
    for (let p=t.el.parentElement;p;p=p.parentElement) {
      const cs = getComputedStyle(p);
      clip(p.getBoundingClientRect(), cs.overflowX !== 'visible', cs.overflowY !== 'visible');
    }
    t.w = t.right-t.x;
    t.h = t.bottom-t.y;
    return t;
  }).filter(t => t.w>1 && t.h>1);
  const blue = color('--accent');
  // 主按钮在指针下会使用强调色混色。检查实际底色和启用的主操作，
  // 避免提交后“下一题”停在原按钮位置时被漏计。
  const solid = visible.filter(({el}) => el.matches('button:not([role=checkbox])') &&
    (getComputedStyle(el).backgroundColor === blue || el.matches('.btn-primary:enabled')));
  const small = innerWidth > 600 ? [] : targets.filter(t => t.w < 43.99 || t.h < 43.99)
    .map(t => t.name+' '+t.w.toFixed(1)+'×'+t.h.toFixed(1));
  const overlaps = [];
  for (let i=0; i<visible.length; i++) {
    const a = visible[i];
    for (const b of visible.slice(i+1)) {
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const dx = Math.min(a.right,b.right) - Math.max(a.x,b.x);
      const dy = Math.min(a.bottom,b.bottom) - Math.max(a.y,b.y);
      if (dx>1 && dy>1) overlaps.push(a.name+'/'+b.name);
    }
  }
  const overflow = Math.max(0,document.documentElement.scrollWidth-innerWidth,document.body.scrollWidth-innerWidth);
  // 同时检查局部滚动条。仅测 document 会漏掉菜单中被裁掉的操作。
  const clips = elements.filter(el => {
    if (el.scrollWidth <= el.clientWidth + 1) return false;
    return el.matches('.workspace,.panel,.qa-layout,.qa-wrap,.qa-inputbar,.qa-inputinner,.qa-answer,.quiz-body,.quiz-q,.reader-scroll,.right-scroll,.consent-body,.drawer-layer,.tabbar,.topbar,.top-menu,.qa-service,.mobile-tabs,.nb-pop,.nb-list,.nb-row,.nb-row-main,.notes-toolbar,.notes-tools,.quiz-actions,.quiz-setup,.quiz-result,.graph-tree') ||
      (['auto','scroll'].includes(getComputedStyle(el).overflowX) && !el.matches('input,textarea'));
  }).map(e => identify(e)+'+'+(e.scrollWidth-e.clientWidth));
  const covered = visible.filter(t => {
    if (t.el.matches(':disabled') || t.el.closest('[inert]')) return false;
    const x = t.x+t.w/2, y = t.y+t.h/2;
    if (x<0 || y<0 || x>=innerWidth || y>=innerHeight) return false;
    const hit=document.elementFromPoint(x,y);
    return !t.el.contains(hit) && !t.el.closest('label')?.contains(hit);
  }).map(t => t.name);
  return { banned, stray, small, overlaps, covered, clips, overflow, solid:solid.length, controls:targets.length };
}

const cases = [[1440, 900], [1024, 768], [390, 844]];
const question = '命中率和召回率的分母有什么不同？';
let received = 0;
const both = '命中率的分母是提醒总数，召回率的分母是真实问题总数';
const lesson = [
  '# 复习讲义', '## 两种比例', both + '。',
  '命中率：命中数除以全部被提醒的记录数，表示提醒有多准。',
  '召回率：命中数除以全部真实问题数，表示问题找得有多全。',
  '误报：规则提醒了，复核后发现没有问题。',
  '漏提醒：规则没有提醒，但复核确认是真实问题。',
  '阈值：触发提醒所需的最低风险分数。'
].join('\n\n');

// 使用回环响应验证渲染与引句跳转，编号取实际命中片段。
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url !== '/chat/completions') { res.writeHead(404).end(); return; }
  const {messages} = JSON.parse(body);
  const text = messages.at(-1).content;
  const blocks = text.split(/\n(?=\[\d+\] 《)/);
  const source = blocks.find(part => part.split('原文：').at(-1).includes(both));
  const index = source?.match(/^\[(\d+)\]/)?.[1];
  if (!index) { res.writeHead(422).end(); return; }
  const cite = quote => '[' + index + '|' + quote + ']';
  const answer = '两个指标的分子相同，都是命中数，差别只在分母。\n\n' +
    '- **命中率**看“提醒得准不准”，除以发出的全部提醒' + cite('命中率的分母是提醒总数') + '。\n' +
    '- **召回率**看“问题漏没漏”，除以所有真实问题' + cite('召回率的分母是真实问题总数') + '。\n\n' +
    '如果其他条件相同，减少提醒可能提高命中率，也可能降低召回率' + cite(both) + '。';
  received++;
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  for (const content of answer.match(/[\s\S]{1,8}/g)) {
    res.write('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n');
    await delay(15);
  }
  res.write('data: ' + JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]}) + '\n\n');
  res.end('data: [DONE]\n\n');
});

await fs.mkdir(temp, { recursive: true });
await fs.access(path.join(root, 'dist', 'index.html'));
await fs.mkdir(output, { recursive: true });
stub.listen(0, host);
await once(stub, 'listening');
const executable = findChrome();
assert.ok(executable, '未找到本地浏览器');

async function run(width, height, theme, zoom, scenario = 'core') {
  const ratio = zoom / 100;
  const phone = width / ratio <= 600;
  const touch = width <= 600;
  const tag = ['keyboard','drag'].includes(scenario) ? scenario : [width, theme, zoom].join('-') + (scenario === 'more' ? '-more' : '');
  if (process.argv[2] && tag !== process.argv[2]) return;
  received = 0;
  const profile = await fs.mkdtemp(path.join(temp, 'w2c-browser-'));
  const port = await getFreePort();
  const baseUrl = 'http://' + host + ':' + port;
  const env = {
    HOST: host, PORT: String(port), XUNYE_LLM_API_KEY: 'mock-local-only',
    XUNYE_LLM_BASE_URL: 'http://' + host + ':' + stub.address().port, XUNYE_LLM_MODEL: '本地演示模型',
    XUNYE_RATE_LIMIT_PER_MIN: '20',
    XUNYE_IP_RATE_LIMIT_PER_MIN: '100',
    XUNYE_ALLOW_SESSION_KEY: '0',
    ...(scenario === 'drag' ? {XUNYE_SESSION_BUDGET: '5'} : {}),
  };
  const server = spawn(process.execPath, [path.join(root, 'server', 'index.mjs')], { cwd: root, env, stdio: 'ignore' });
  let chrome, cdp, screenshot;
  const metric = { viewport: [width, height], theme, zoom, scenario, screenshots: [], checks: [], consoleErrors: 0, exceptions: 0,
    foreignRequests: 0, warnings: 0, overflow: 0, keyboard: false };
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
    const pages = async () => (await cdp.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    await waitFor('浏览器启动页', async () => (await pages()).length > 0);
    const tabs = await pages();
    assert.equal(tabs.length,1,'只使用浏览器启动页');
    const {targetId} = tabs[0];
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
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch && zoom === 100 });
    if (touch) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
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
    const frame = () => read('new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(true))))');
    const key = async (key, code, value, modifiers = 0, text = '') => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
        type, key, code, modifiers, windowsVirtualKeyCode: value, nativeVirtualKeyCode: value,
        ...(text && type==='keyDown' ? {text} : {}),
      });
      await frame();
    };
    const enter = () => key('Enter','Enter',13,0,'\r');
    const escape = () => key('Escape','Escape',27);
    const click = async (selector, label = '') => {
      step = '点击 ' + selector + label;
      const target = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e =>
        e.getClientRects().length && !e.disabled && (!${JSON.stringify(label)} || e.textContent.trim() === ${JSON.stringify(label)}))`;
      await wait('可点击 ' + selector + label, 'Boolean(' + target + ')');
      if (selector.includes('qa-suggestion')) await delay(350);
      const { x, y } = await read(`(async () => {
        const e = ${target};
        await document.fonts.ready;
        if(e.matches('.qa-suggestion')) {
          const box=e.closest('.qa-scroll');
          if(box)box.scrollBy({top:e.getBoundingClientRect().top-box.getBoundingClientRect().top+(e.offsetHeight-box.clientHeight)/2,behavior:'instant'});
        }
        e.scrollIntoView({ block: e.matches('.qa-suggestion') ? 'center' : 'nearest', inline: 'nearest', behavior: 'instant' });
        await new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok)));
        const b = e.getBoundingClientRect(), x = b.left + b.width/2, y = b.top + b.height/2;
        if (!e.contains(document.elementFromPoint(x,y))) throw Error('控件中心不可点击 ' + e.className);
        return { x, y };
      })()`);
      if (touch) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        }
      }
      await delay(75);
    };
    const scan = async (page, capture = false) => {
      step = tag + ' ' + page;
      await read('document.fonts.ready.then(()=>true)');
      await frame();
      const stats = await read('(' + inspectPage.toString() + ')()');
      metric.checks.push({page,...stats});
      metric.overflow = Math.max(metric.overflow,stats.overflow);
      if (capture) await screenshot(page);
      if (/^(01-home|02-consent|full-list|setup|settings|settings-end|05-quiz|quiz-[2-5]|result)$/.test(page)) {
        assert.equal(stats.solid,1,step+' 应有一个主按钮');
      }
      const unexpected = Object.entries(stats).filter(([,v])=>Array.isArray(v)&&v.length);
      if (unexpected.length || stats.overflow || stats.solid>1) console.error(step, JSON.stringify(stats));
    };
    screenshot = async name => {
      const file = tag + '-' + name + '.png';
      const {data} = await send('Page.captureScreenshot', {format:'png', fromSurface:true});
      const buffer = Buffer.from(data,'base64');
      assert.equal(buffer.readUInt32BE(16),width,'截图宽度');
      assert.equal(buffer.readUInt32BE(20),height,'截图高度');
      await fs.writeFile(path.join(output,file),buffer);
      metric.screenshots.push(file);
    };
    const active = selector => read('document.activeElement.matches(' + JSON.stringify(selector) + ')');
    const tabTo = async (selector, reverse = false) => {
      for (let i=0;i<90;i++) {
        if (await active(selector)) {
          assert.ok(await read("document.activeElement.matches(':focus-visible')"),'键盘焦点不可见');
          return;
        }
        await key('Tab','Tab',9,reverse ? 8 : 0);
      }
      throw Error('键盘不可达 ' + selector);
    };
    const insert = text => send('Input.insertText', {text});
    const boot = async () => {
      await send('Page.navigate', {url:baseUrl+'/'});
      await send('Page.bringToFront');
      await shown('[data-home-import]');
      await wait('在线回环', '!document.querySelector("[data-qa-service]")');
      await read('document.fonts.ready.then(()=>true)');
      await wait('明暗主题', 'document.documentElement.dataset.theme===' + JSON.stringify(theme));
    };
    await boot();
    const browser = await cdp.send('Browser.getVersion');
    metric.browser = browser.product;
    assert.deepEqual(await read('[innerWidth,innerHeight,devicePixelRatio]'),[width,height,1]);
    if (zoom === 200) {
      // 用浏览器本身的 Ctrl + 调整网页缩放，不给 DOM 附加 zoom 样式。
      for (let i=0;i<5;i++) {
        for (const type of ['rawKeyDown','keyUp']) await send('Input.dispatchKeyEvent',
          {type,key:'+',code:'Equal',windowsVirtualKeyCode:187,nativeVirtualKeyCode:187,modifiers:2});
        await delay(150);
      }
      console.log(tag, '缩放结果', await read('[innerWidth,innerHeight,devicePixelRatio,visualViewport.scale]'));
      await wait('浏览器 200% 缩放','devicePixelRatio===2 && visualViewport.scale===1');
    }
    metric.cssViewport = await read('[innerWidth,innerHeight,devicePixelRatio]');
    assert.deepEqual(metric.cssViewport,[width/ratio,height/ratio,ratio]);
    async function keyboardPath() {
      step = '键盘导入';
      const file = path.join(profile,'比例讲义.md');
      await fs.writeFile(file, lesson, 'utf8');
      await tabTo('[data-home-import]');
      await enter();
      const chooser = await waitFor('键盘唤起文件选择器',()=>fileChooser);
      await send('DOM.setFileInputFiles',{files:[file],backendNodeId:chooser.backendNodeId});
      await shown('[data-welcome="ask"] [data-qa-suggestion="1"]');
      await wait('只勾选讲义',q('[data-qa-scope]')+'.dataset.qaScope==="1"');
      await gone('.toast');
      assert.equal(await read('document.querySelectorAll("[data-welcome] [data-qa-suggestion]").length'),3);
      await scan('personal',true);
      await key('/','Slash',191);
      assert.ok(await active('.qa-textarea'));
      await send('Input.imeSetComposition',{text:'命中率',selectionStart:3,selectionEnd:3});
      await key('Enter','Enter',229);
      assert.equal(await read("document.querySelectorAll('.qa-consent,.qa-turn').length"),0,'组词回车不发送');
      await insert('命中率');
      await key('Enter','Enter',13,8,'\r');
      assert.ok(await read(q('.qa-textarea')+'.value.includes("\\n")'));
      await insert('和召回率的分母有什么不同？');
      assert.equal(received,0);
      await enter();
      await shown('.qa-consent');
      assert.equal(received,0);
      assert.equal(await active('.qa-consent-cancel'),true);
      await tabTo('.qa-consent-confirm');
      await enter();
      await shown('.grounded .cite');
      assert.equal(received,1);
      await tabTo('.grounded .cite');
      await enter();
      await shown('.reader-hit');
      assert.ok(await active('.reader-head button'));
      await escape();
      await gone('article.reader');
      await wait('键盘回到原角标', 'document.activeElement.matches(".grounded .cite")');
      await key('t','KeyT',84,1);
      await shown('[data-quiz-start]');
      await tabTo('[data-quiz-start]');
      await enter();
      await shown('.quiz-q');
      const n = await read('Number(document.querySelector(".quiz-progress").getAttribute("aria-valuemax"))');
      assert.ok(n > 0 && n <= 5);
      for (let i=0;i<n;i++) {
        if (await read("Boolean(document.querySelector('.quiz-option'))")) {
          await key('1','Digit1',49);
          assert.ok(await read("document.querySelector('.quiz-option').getAttribute('aria-checked')==='true'"));
        } else {
          await tabTo('.quiz-input');
          await insert('0');
        }
        assert.ok(await read("!document.querySelector('.quiz-result,.quiz-q .cite')"));
        await tabTo(i===n-1 ? '[data-quiz-submit]' : '[data-quiz-next]');
        await enter();
      }
      await shown('.quiz-result');
      await escape();
      await gone('.quiz-curtain');
      assert.equal(received,1);
      metric.keyboard = true;
      metric.keyboardQuestions = n;
    }

    if (scenario === 'keyboard') {
      await keyboardPath();
    } else if (scenario === 'drag') {
      await click('[data-qa-empty-sample]');
      await shown('[data-qa-suggestion="2"]');
      const drag = (name, selector) => read(`(() => {
        const data = new DataTransfer();
        data.items.add(new File([${JSON.stringify(lesson)}], '分母小记.md', {type:'text/markdown'}));
        const event = new DragEvent(${JSON.stringify(name)}, {bubbles:true, cancelable:true, dataTransfer:data});
        return document.querySelector(${JSON.stringify(selector)}).dispatchEvent(event);
      })()`);
      assert.equal(await drag('dragenter','.topbar'),false);
      await shown('[data-drop-ready]');
      assert.equal(await read(q('[data-drop-ready]')+'.innerText'),'松开就能导入');
      await screenshot('drop');
      assert.equal(await drag('drop','.qa-textarea'),false);
      await gone('[data-drop-ready]');
      await wait('导入自己的资料',q('[data-qa-suggestion="1"]')+'?.textContent.includes("分母小记")');
      assert.equal(await read(q('.qa-empty-title')+'.innerText'),'把不懂的那道题贴进来');
      assert.equal(await read(q('[data-qa-scope]')+'.dataset.qaScope'),'1');
      assert.equal(await read('document.querySelectorAll("[data-qa-suggestion]").length'),3);
      await gone('.toast');
      await scan('imported',true);
      assert.equal(await read('!!document.querySelector("[data-qa-service]")'),false,'剩余 5 次时无需提醒');
      const chosen = await read(q('[data-qa-suggestion="1"]')+'.textContent.trim()');
      await click('[data-qa-suggestion="1"]');
      await shown('dialog.qa-consent[open]');
      assert.equal(await read(q('[data-consent-question]')+'.textContent.trim()'),chosen);
      assert.equal(await read(q('.qa-textarea')+'.value'),'');
      assert.equal(received,0,'导入后建议直问也需先确认');
      await click('.qa-consent-confirm');
      await shown('.qa-turn .grounded .cite');
      assert.equal(received,1);
      await shown('[data-qa-service="low"]');
      assert.equal(await read(q('[data-qa-service]')+'.innerText'),'今天还能问 AI 4 次');
      await scan('low',true);
    } else if (scenario === 'more') {
      const tool = async id => {
        if (innerSize < 1150) await click('[data-panel="right"]');
        await click('[data-tool="'+id+'"]');
        await gone('.drawer-layer');
      };
      const innerSize = width / ratio;
      await click('[data-top-more]');
      await click('[data-privacy] summary');
      await scan('privacy',true);
      await click('[data-top-more]');
      await click('[data-settings]');
      await click('[data-setting="2"]');
      await click('[data-appearance="dark"]');
      assert.equal(await read('document.documentElement.dataset.theme'),'dark');
      await click('[data-appearance="system"]');
      assert.equal(await read('document.documentElement.dataset.theme'),theme);
      await click('[data-settings-close]');
      await click('.command-btn');
      await shown('.palette');
      await scan('search',true);
      await escape();
      if (phone) await click('[data-panel="left"]');
      await click('.nb-trigger');
      await scan('notebook',true);
      await click('.nb-row.is-active .nb-rename-btn');
      await shown('.nb-rename-input');
      await scan('rename');
      await click('.nb-rename-cancel');
      await click('.nb-create-toggle');
      await shown('.nb-create-input');
      await scan('new-book');
      await click('.nb-create-cancel');
      await escape();
      if (phone) await click('[data-panel="qa"]');
      if (innerSize < 1150) await click('[data-panel="right"]');
      await click('[data-artifact-group="preset"] > summary');
      await scan('recent',true);
      await click('[data-artifact-group="preset"] > summary');
      if (innerSize < 1150) await click(phone?'[data-panel="qa"]':'[aria-label="关闭复习面板"]');
      await click('[data-qa-empty-sample]');
      await click('[data-qa-suggestion="1"]');
      await shown('.deduce-conclusion');
      await scan('compute',true);
      assert.ok(await read(q('.deduce-conclusion')+'.innerText.includes("按原数据算出")'));
      assert.ok(!await read('document.querySelector(".qa-turn .ai-flag")'));
      await click('[data-qa-hit-evidence] > summary');
      await scan('detail',true);
      await click('[data-qa-hit-evidence] > summary');
      await click('[data-qa-save]');
      await click('[data-qa-save-note]');
      if(!await read("Boolean(document.querySelector('.note-body'))")) await click('.tab-main','笔记');
      await gone('.toast');
      await shown('.notes-page');
      await scan('notes',true);
      await tool('graph');
      await shown('.graph-page');
      await read("document.querySelector('.graph-viewport')?.scrollIntoView({block:'center',behavior:'instant'});true");
      await delay(350);
      await scan('graph',true);
      await tool('cards');
      await shown('.cards-page');
      await scan('cards',true);
      await click('[data-card-flip]');
      await scan('card-back',true);
      if ((width===390 || width===1440) && zoom===100) {
        assert.equal(await read(`[...document.querySelectorAll('.cards-dock [data-card-rate]')].filter(b=>{
          const r=b.getBoundingClientRect();
          return r.top>=0 && r.bottom<=innerHeight && !b.disabled && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }).length`),3,'翻面后应能直接评分');
      }
      await tool('outline');
      await shown('.outline-page');
      await scan('outline',true);
      await click('[data-top-more]');
      await click('.top-menu [data-open-backup]');
      await shown('.backup-page');
      await scan('backup',true);
      await click('[data-open-readonly]');
      await shown('.readonly-page');
      await scan('share',true);
      if (width === 601) {
        await shown('[data-all-tabs]');
        await send('Emulation.setDeviceMetricsOverride', {width:1600,height,deviceScaleFactor:1,mobile:false});
        await gone('[data-all-tabs]');
        await wait('完整页签重新展开', 'document.querySelectorAll(".tab-main").length >= 7');
        await scan('expand-tabs');
        await send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
        await shown('[data-all-tabs]');
        await scan('narrow-tabs');
      }
      assert.equal(received,0,'本地计算、笔记、复习和备份均不应请求模型');
    } else {
      const turn = '.qa-turn:not(.qa-turn-pending):last-child ';
      const cite = turn+'.grounded .cite';
      await scan('01-home',true);
      if (width===1440 && zoom===100) {
        assert.deepEqual(await read(`[...document.querySelectorAll('.tab-main')].map(b=>b.textContent.trim())`), ['问答','笔记']);
        const geometry = await read(`(() => {
          const style = s => getComputedStyle(document.querySelector(s));
          const side = s => [style(s).width,style(s).borderRadius,style(s).borderTopWidth,style(s).boxShadow!=='none'];
          return [style('.center-panel').backgroundColor,style('.center-panel').boxShadow,
            side('.left-panel'),side('.right-panel'),style('.qa-inputinner').borderRadius,
            style('.tabbar-row').justifyContent];
        })()`);
        assert.deepEqual(geometry,['rgba(0, 0, 0, 0)','none',['264px','28px','0px',false],
          ['320px','28px','0px',false],'32px','center']);
      }
      assert.equal(await read(q('.qa-empty-title')+'.innerText'),phone?'导入讲义或笔记':'把讲义或笔记拖进来');
      assert.equal(await read(q('[data-qa-empty-sample]')+'.innerText'),'先看示例');
      assert.equal(await read(q('[data-home-import]')+'.innerText'),'选择文件');
      assert.equal(await read('document.querySelectorAll(".mobile-tabs button").length'),phone ? 3 : 0);
      if (phone) {
        await click('[data-panel="left"]');
        await shown('.left-nb-bar .nb-trigger');
        await scan('library',true);
        await click('[data-panel="qa"]');
        await shown('.qa-textarea');
      }
      await click('[data-top-more]');
      await shown('[data-service] summary');
      await click('[data-service] summary');
      await scan('service');
      await click('[data-top-more]');
      await gone('.top-menu');
      await click('[data-qa-empty-sample]');
      await shown('[data-qa-suggestion="2"]');
      await scan('suggestions');
      const chosen = await read(q('[data-qa-suggestion="2"]')+'.textContent.trim()');
      assert.equal(chosen,question);
      await click('[data-qa-suggestion="2"]');
      await shown('dialog.qa-consent[open]');
      assert.equal(received,0,'确认之前不能请求模型');
      assert.equal(await read(q('[data-consent-question]')+'.textContent.trim()'),question);
      assert.ok(await read(q('[data-consent-book]')+'.textContent.includes("这本不再问") && !localStorage.getItem("xunye:send-grants:v1")'));
      assert.equal(await read(q('[data-consent-whole]')+'.checked'),false);
      assert.equal(await read(q('[data-consent-details]')+'.open'),false);
      assert.equal(await active('.qa-consent-cancel'),true);
      await scan('02-consent',true);
      await click('[data-consent-details] summary');
      await shown('[data-consent-excerpt]');
      assert.ok(await read(q('[data-consent-recipient]')+'.innerText.includes("本地演示模型")'));
      assert.equal(await read('document.querySelectorAll("[data-consent-excerpt]").length'),
        await read('Number('+q('[data-consent-count]')+'.textContent)'));
      await scan('full-list',true);
      await click('[data-consent-whole]');
      assert.ok(await read(q('[data-consent-whole]')+'.checked && !document.querySelector("[data-consent-book]")'));
      await click('[data-consent-details] summary');
      assert.ok(await read(q('[data-consent-brief]')+'.innerText.includes("本次发送整份资料")'));
      await click('[data-consent-details] summary');
      await click('[data-consent-whole]');
      assert.ok(await read(q('[data-consent-book]')+'.textContent.includes("这本不再问") && !localStorage.getItem("xunye:send-grants:v1")'));
      assert.equal(received,0);
      await click('.qa-consent-confirm');
      await shown(cite);
      assert.equal(received,1);
      assert.ok(await read(q(turn + '[data-ai-generated]')+'.innerText.includes("AI 生成")'));
      assert.equal(await read(q(turn+'[data-qa-hit-evidence]')+'.open'), false);
      await scan('03-answer',true);
      assert.deepEqual(await read(`['.grounded .answer-lead','.grounded .qa-answer','.grounded .cite'].map(s =>
        getComputedStyle(document.querySelector(s)).fontSize)`), ['19px','16px','11px']);
      assert.ok(await read(`(()=>{const chip=getComputedStyle(document.querySelector('.grounded .cite')); const probe=document.createElement('span'); probe.style.background='var(--surface-hover)';document.body.append(probe);
        const ok=chip.backgroundColor===getComputedStyle(probe).backgroundColor && chip.boxShadow==='none' && chip.borderTopWidth==='0px';probe.remove();return ok})()`));
      assert.equal(await read(q(turn+'[data-qa-uncited]')+'.dataset.qaUncited'),'1');
      await click(turn+'[data-qa-uncited]');
      assert.equal(await read('document.querySelectorAll("[data-show-uncited=true] [data-no-source]").length'),1);
      await click(turn+'[data-qa-uncited]');
      await click(turn+'[data-qa-save]');
      await shown(turn+'[data-qa-save-card]');
      assert.equal(await read('document.querySelectorAll(".save-menu button").length'),3);
      await scan('save');
      await escape();
      await gone('.save-menu');
      if (width === 1440 && zoom === 100) {
        // 隔离操作系统剪贴板，在写入接口上检查生成标识和正文。
        await read(`Object.defineProperty(navigator,'clipboard',{configurable:true,
          value:{writeText:async text=>{window.__copyOK=text.startsWith('AI 生成\\n') && text.includes('命中率') && text.includes('原句与出处');}}
        }); true`);
        await click('[data-qa-copy]');
        assert.equal(await read('window.__copyOK'), true);
        await read('delete navigator.clipboard');
        await gone('.toast');
        metric.copy = true;
      }
      const initialWidth = await read('document.querySelector(".workspace > .left-panel")?.offsetWidth || 0');
      await read('window.__openingCitation='+q(cite)+'; true');
      await click(cite);
      await shown('.reader-hit');
      assert.ok(await read(q('.reader-hit')+'.textContent.includes("命中率的分母是提醒总数")'));
      if (initialWidth) {
        assert.equal(await read(q('.left-panel')+'.offsetWidth'),Math.max(400,Math.min(560,Math.round(width/ratio*.32))));
        assert.ok(await read("window.__openingCitation.matches('[aria-current=location]')"));
        assert.equal(await read("getComputedStyle(window.__openingCitation).backgroundColor"), theme==='light'?'rgb(255, 221, 102)':'rgb(108, 90, 22)');
      }
      assert.ok(await read('!document.querySelector(".reader-pin-btn")'));
      assert.ok(await read('getComputedStyle(document.querySelector(".reader-p.is-hit")).borderLeftWidth==="0px"'));
      assert.equal(await read('getComputedStyle(document.querySelector(".reader-hit")).backgroundColor'),
        theme === 'light' ? 'rgb(255, 240, 179)' : 'rgb(75, 64, 24)');
      await scan('04-source',true);
      await click('.reader-search-toggle');
      await shown('.reader-search-input');
      await scan('reader-search');
      await click('.reader-head button','返回');
      await gone('article.reader');
      if (initialWidth) assert.equal(await read(q('.left-panel')+'.offsetWidth'),initialWidth);
      await wait('回到问答','!document.querySelector(".drawer-left")');
      await wait('返回同一枚角标','document.activeElement === window.__openingCitation');
      assert.deepEqual(await read(`['animationName','transitionProperty','visibility'].map(k=>getComputedStyle(document.activeElement)[k])`),
        ['none','none','visible'],'减弱动效时角标应立即可见并可归焦');
      await read('delete window.__openingCitation');
      metric.focusReturned = true;
      if (width/ratio < 1150) {
        await click('[data-panel="right"]');
        await shown('[data-main-tools]');
        await scan('review',true);
      }
      assert.ok(await read('!document.querySelector(".right-panel [data-review-empty],.right-panel .right-empty-text")'));
      await click('[data-tool="quiz"]');
      await shown('[data-quiz-start]');
      assert.equal(await read(q('[data-quiz-settings]')+'.open'),false);
      assert.equal(await read(q('[data-quiz-start]')+'.innerText'),'开始 5 题');
      await scan('setup',true);
      await click('[data-quiz-settings] summary');
      await shown('.quiz-select');
      await scan('settings',true);
      await read("document.querySelector('[data-quiz-settings]').lastElementChild.scrollIntoView({block:'end',behavior:'instant'})");
      await frame();
      assert.ok(await read(`(() => {
        const start = document.querySelector('[data-quiz-start]');
        const last = Array.from(document.querySelectorAll('.quiz-setup .quiz-check-row')).at(-1);
        const a = start.getBoundingClientRect(), b = last.getBoundingClientRect();
        return b.bottom <= a.top && b.top >= 0 && a.bottom <= innerHeight &&
          start.contains(document.elementFromPoint(a.left+a.width/2,a.top+a.height/2));
      })()`),'展开并滚到最后一项时，开始按钮仍应完整可点');
      await scan('settings-end');
      await click('[data-quiz-settings] summary');
      await click('[data-quiz-start]');
      await shown('.quiz-q');
      const progress = prop => read('Number('+q('.quiz-progress')+'.getAttribute("aria-value'+prop+'"))');
      assert.equal(await progress('max'),5);
      assert.ok(await read("document.querySelector('.app-bg').inert && !document.querySelector('.app-bg').getClientRects().length"));
      for (let i=1; i<=5; i++) {
        assert.equal(await read("document.querySelectorAll('.quiz-q').length"),1);
        assert.equal(await progress('now'),i);
        assert.equal(await read("document.querySelectorAll('.quiz-q :is(.quiz-explain,.option-tag,.quiz-reference,.cite,.quiz-wrong-review)').length"),0);
        const action = i===5 ? '[data-quiz-submit]' : '[data-quiz-next]';
        assert.ok(await read(q(action)+'.disabled'));
        if (await read('Boolean('+q('.quiz-option')+')')) await click('.quiz-option');
        else { await click('.quiz-input'); await insert('0'); }
        await wait('当前题已作答','!'+q(action)+'.disabled');
        await scan(i===1 ? '05-quiz' : 'quiz-'+i, i===1);
        if (i===2) {
          await click('[data-quiz-prev]');
          assert.equal(await progress('now'),1);
          assert.ok(await read('Boolean(document.querySelector(".quiz-option.is-selected") || document.querySelector(".quiz-input")?.value)'));
          await click('[data-quiz-next]');
          assert.equal(await progress('now'),2);
          assert.ok(await read('!'+q(action)+'.disabled'));
        }
        await click(action);
      }
      await shown('.quiz-result');
      assert.equal(await read('document.querySelectorAll(".quiz-q").length'),1);
      assert.ok(await read("Boolean(document.querySelector('.quiz-q .quiz-explain .cite'))"));
      await scan('result',true);
      await escape();
      await gone('.quiz-curtain');
      await scan('return');
    }
    await frame();
    assert.equal((await pages()).length,1,'验收期间不能多开页面');
    assert.ifError(cdp.handleError);
    assert.equal(metric.exceptions+metric.foreignRequests+metric.consoleErrors,0,tag+' 页面异常或外联');
    assert.deepEqual(issues,[],tag+' 网络错误');
    results.push(metric);
    const failures = metric.checks.filter(r => r.overflow || r.solid>1 || [r.banned,r.stray,r.overlaps,r.clips,r.small,r.covered].some(v=>v.length));
    console.log(tag, '已检查', metric.checks.length, '个界面，异常', failures.length);
    await fs.writeFile(path.join(output,tag+'.json'),JSON.stringify(metric,null,2)+'\n');
    assert.deepEqual(failures.map(r=>r.page),[],tag+' 布局或文案异常');
  } catch (error) {
    console.error(tag,'当前步骤',error.message.split('\n')[0]);
    if (screenshot) await screenshot('failure').catch(()=>{});
    throw error;
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const stopped = once(chrome, 'exit');
      chrome.kill();
      await stopped;
    }
    if (server.exitCode === null) server.kill();
    if (path.dirname(profile)===temp && /^w2c-browser-[\w-]{6}$/.test(path.basename(profile))) {
      await fs.rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
    }
  }
}

try {
  for (const [width,height] of cases) {
    for (const theme of ['light','dark']) {
      for (const zoom of [100,200]) await run(width,height,theme,zoom);
    }
  }
  await run(1440,900,'light',100,'keyboard');
  await run(1440,900,'light',100,'drag');
  for (const [w,h,theme,zoom] of [
    [1440,900,'dark',100],[1024,768,'light',100],[390,844,'light',100],[390,844,'dark',200],
    [1024,768,'light',200],[600,800,'light',100],[601,800,'dark',100],[320,640,'light',100],
  ]) {
    await run(w,h,theme,zoom,'more');
  }
  assert.ok(results.length>0);
  if (!process.argv[2]) {
    assert.equal(results.length,22);
    const title='循页 W2-C 浏览器实拍';
    const captions = {'01-home':'首次打开','02-consent':'发送确认','03-answer':'回答','04-source':'原文对照','05-quiz':'闭卷自测',
      library:'资料',review:'复习','full-list':'发送清单',setup:'自测设置',settings:'展开调整',result:'作答结果',personal:'键盘导入后',
      drop:'从顶栏拖入',imported:'导入并切换到个人资料',low:'仅剩 4 次时提醒',
      privacy:'隐私说明',search:'搜索',notebook:'切换学习本',recent:'示例记录',compute:'本机计算',detail:'出处详情',
      notes:'保存到笔记',graph:'知识图谱',cards:'闪卡','card-back':'闪卡背面',outline:'复习提纲',backup:'备份与恢复',share:'分享副本'};
    const labels=results.map(m => m.keyboard ? '全键盘操作' : m.scenario==='drag' ? '全窗拖入和额度提醒' : (m.scenario==='more'?'其他页面　':'')+m.viewport.join(' × ')+'　'+(m.theme==='light'?'浅色':'深色')+'　'+m.zoom+'%');
    for (const r of results.filter(r=>r.scenario === 'core')) {
      for (const suffix of ['01-home','02-consent','03-answer','04-source','05-quiz']) {
        assert.ok(r.screenshots.some(name=>name.endsWith(suffix+'.png')));
      }
    }
    const gallery = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
      '<title>'+title+'</title><style>body{font:16px/1.65 system-ui,sans-serif;color:#1d1d1f;background:#f4f4f2;margin:1.5rem auto;width:min(94%,1360px)}'+
      'main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:20px}img{width:100%;height:280px;object-fit:contain}'+
      'figure{margin:0;background:white;padding:12px;border-radius:16px}a{color:#2b62d0}nav{display:flex;flex-wrap:wrap;gap:16px}h2{margin-top:44px}'+
      'figcaption{font-weight:600;margin-bottom:8px}html{scroll-padding-top:16px}</style><h1>'+title+'</h1><p>仅使用合成资料及本机服务。点图查看原尺寸。浏览器原生缩放为 100% 和 200%。</p><nav>'+
      labels.map((label,i)=>'<a href="#s'+i+'">'+label+'</a>').join('')+'</nav>'+
      results.map((r,i)=>'<h2 id="s'+i+'">'+labels[i]+'</h2><main>'+
        r.screenshots.map(file=>'<figure><figcaption>'+captions[file.replace(/^(?:keyboard|drag|\d+-(?:light|dark)-\d+(?:-more)?)-/,'').replace('.png','')]+'</figcaption>'+
          '<a href="'+file+'"><img loading="lazy" src="'+file+'" alt="'+file+'"></a></figure>').join('')+'</main>').join('')+'</html>';
    await fs.writeFile(path.join(output,'index.html'),gallery);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify(results,null,2)+'\n');
  }
} finally {
  stub.closeAllConnections();
  stub.close();
}
