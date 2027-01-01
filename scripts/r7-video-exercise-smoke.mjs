// 循页 R7-3 本地回环冒烟：视频概览、真实 WebM 播放回验、失败降级、受控交互练习独立 HTML
// 仅访问 127.0.0.1，仅用项目自创演示资料，不联网、不读仓外材料、不调用付费接口。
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
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunye-r7-video-'));
  const profileDir = path.join(tmpDir, 'profile');
  const downloadDir = path.join(tmpDir, 'downloads');
  await fsp.mkdir(profileDir, { recursive: true });
  await fsp.mkdir(downloadDir, { recursive: true });
  let chromeProc = null;
  let cdp = null;
  const guard = createRequestGuard();
  const pageErrors = [];
  const dialogs = [];
  const steps = [];
  const ok = (label, detail = '') => {
    steps.push(label);
    console.log(`[R7-3 冒烟] 通过：${label}${detail ? ` ${detail}` : ''}`);
  };
  const downloaded = () =>
    fs.readdirSync(downloadDir).filter((name) => /\.(html|md|webm|mp4)$/i.test(name)).sort();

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
        '--autoplay-policy=no-user-gesture-required',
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
    const auditExerciseHtml = async (html, label) => {
      const dataUrl = `data:text/html;base64,${Buffer.from(html, 'utf8').toString('base64')}`;
      const target = await cdp.send('Target.createTarget', { url: dataUrl });
      const auditSession = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
      const sendAudit = (method, params) => cdp.send(method, params, auditSession);
      await sendAudit('Page.enable');
      await sendAudit('Runtime.enable');
      const evaluateAudit = async (expression) => {
        const res = await sendAudit('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (res.exceptionDetails) {
          throw new Error(`${label} 求值失败：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
        }
        return res.result?.value;
      };
      const auditErrors = [];
      const onAuditError = (params, sid) => {
        if (sid !== auditSession) return;
        auditErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知页面异常');
      };
      const onAuditDialog = async (params, sid) => {
        if (sid !== auditSession) return;
        dialogs.push(params.message || 'dialog');
        try {
          await sendAudit('Page.handleJavaScriptDialog', { accept: false });
        } catch {
          // 已记录
        }
      };
      cdp.on('Runtime.exceptionThrown', onAuditError);
      cdp.on('Page.javascriptDialogOpening', onAuditDialog);
      try {
        await waitFor(
          `${label} 脚本就绪`,
          async () => await evaluateAudit(`Boolean(document.getElementById('exercise-data')) && document.querySelectorAll('[data-exercise-item]').length >= 1`),
          8000,
        );
        const audit = await evaluateAudit(`(async () => {
          const payload = JSON.parse(document.getElementById('exercise-data').textContent || '{}');
          const items = payload.items || [];
          const itemAudits = [];
          let malicious = null;
          let wrong = null;
          for (const item of items) {
            const box = document.querySelector('[data-exercise-item="' + item.id + '"]');
            if (!box) { itemAudits.push({ id: item.id, missing: true }); continue; }
            const prompt = box.querySelector('.ex-prompt')?.textContent || '';
            const source = box.querySelector('.ex-source')?.textContent || '';
            if (item.template === 'single_choice') {
              const optionEls = Array.from(box.querySelectorAll('.ex-option'));
              const labels = optionEls.map((el) => el.querySelector('span')?.textContent || '');
              const outcomes = [];
              for (const optionEl of optionEls) {
                const radio = optionEl.querySelector('input[type="radio"]');
                if (!radio) continue;
                radio.click();
                box.querySelector('[data-exercise-check]')?.click();
                const text = box.querySelector('[data-exercise-result]')?.textContent || '';
                const graded = box.getAttribute('data-graded');
                outcomes.push({
                  id: radio.value,
                  label: optionEl.querySelector('span')?.textContent || '',
                  text,
                  graded,
                  correct: graded === 'correct' && text.includes('回答正确'),
                });
              }
              itemAudits.push({
                id: item.id,
                template: item.template,
                prompt,
                source,
                labels,
                uniqueLabels: new Set(labels).size === labels.length,
                expectedDisplay: item.expectedDisplay,
                expectedLabelCount: labels.filter((label) => label === item.expectedDisplay).length,
                outcomes,
              });
            } else {
              const input = box.querySelector('[data-exercise-input]');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              const setValue = (value) => {
                if (!input) return;
                if (setter) setter.call(input, String(value));
                else input.value = String(value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
              };
              setValue(item.expectedDisplay);
              box.querySelector('[data-exercise-check]')?.click();
              const correctText = box.querySelector('[data-exercise-result]')?.textContent || '';
              const correctGraded = box.getAttribute('data-graded');
              if (!malicious) {
                setValue('alert(1)');
                box.querySelector('[data-exercise-check]')?.click();
                malicious = {
                  text: box.querySelector('[data-exercise-result]')?.textContent || '',
                  graded: box.getAttribute('data-graded'),
                };
              }
              if (!wrong) {
                const wrongAnswer = String(item.expectedDisplay) === '99.99%' ? '98.88%' : '99.99%';
                setValue(wrongAnswer);
                box.querySelector('[data-exercise-check]')?.click();
                wrong = {
                  text: box.querySelector('[data-exercise-result]')?.textContent || '',
                  graded: box.getAttribute('data-graded'),
                };
              }
              itemAudits.push({
                id: item.id,
                template: item.template,
                prompt,
                source,
                correct: correctGraded === 'correct' && correctText.includes('回答正确'),
                text: correctText,
                graded: correctGraded,
              });
            }
          }
          const omissions = Array.from(document.querySelectorAll('[data-exercise-omission-template]')).map((el) => ({
            template: el.getAttribute('data-exercise-omission-template'),
            text: el.textContent || '',
          }));
          return {
            title: document.querySelector('h1')?.textContent || '',
            itemAudits,
            omissions,
            malicious,
            wrong,
          };
        })()`);
        if (auditErrors.length > 0) throw new Error(`${label} 页面异常：${auditErrors.join(' | ')}`);
        return audit;
      } finally {
        try {
          await cdp.send('Target.closeTarget', { targetId: target.targetId });
        } catch {
          // 忽略关闭异常
        }
      }
    };
    const auditSignature = (audit) =>
      JSON.stringify({
        itemAudits: audit.itemAudits.map((item) => ({
          template: item.template,
          prompt: item.prompt,
          source: item.source,
          labels: item.labels,
          uniqueLabels: item.uniqueLabels,
          expectedDisplay: item.expectedDisplay,
          expectedLabelCount: item.expectedLabelCount,
          outcomes: item.outcomes?.map((entry) => ({
            id: entry.id,
            label: entry.label,
            text: entry.text,
            graded: entry.graded,
            correct: entry.correct,
          })),
          correct: item.correct,
          text: item.text,
          graded: item.graded,
        })),
        omissions: audit.omissions,
        malicious: audit.malicious,
        wrong: audit.wrong,
      });
    const assertExerciseAudit = (audit, label, expectations) => {
      if (!audit || !Array.isArray(audit.itemAudits) || audit.itemAudits.length === 0) {
        throw new Error(`${label} 审计结果为空：${JSON.stringify(audit)}`);
      }
      if (expectations.expectNoRatio) {
        if (audit.itemAudits.some((item) => item.template === 'ratio_check')) {
          throw new Error(`${label} 不应把被否定的百分数生成比值题：${JSON.stringify(audit.itemAudits)}`);
        }
        const omission = audit.omissions.find((item) => item.template === 'ratio_check');
        if (!omission || !expectations.omissionIncludes.every((text) => omission.text.includes(text))) {
          throw new Error(`${label} 缺少比值题缺口说明：${JSON.stringify(audit.omissions)}`);
        }
      }
      for (const item of audit.itemAudits) {
        if (!item.source || !/revisionId/.test(item.source) || !/《.+》/.test(item.source)) {
          throw new Error(`${label} 题目缺少来源版本：${JSON.stringify(item)}`);
        }
        if ((expectations.forbidPromptPercents ?? []).some((percent) => String(item.prompt).includes(percent))) {
          throw new Error(`${label} 被否定的百分数不得进入题干：${JSON.stringify(item.prompt)}`);
        }
      }
      const single = audit.itemAudits.find((item) => item.template === 'single_choice');
      if (expectations.expectSingle) {
        if (!single) throw new Error(`${label} 缺少原文辨析单选题：${JSON.stringify(audit.itemAudits)}`);
        if (!single.uniqueLabels) throw new Error(`${label} 单选显示文字重复：${JSON.stringify(single.labels)}`);
        if (single.expectedLabelCount !== 1) throw new Error(`${label} 正确选项文字不唯一：${JSON.stringify(single.labels)}`);
        if (!Array.isArray(single.outcomes) || single.outcomes.length !== single.labels.length) {
          throw new Error(`${label} 未逐项实际选择：${JSON.stringify(single.outcomes)}`);
        }
        const correctOutcomes = single.outcomes.filter((entry) => entry.correct);
        if (correctOutcomes.length !== 1 || correctOutcomes[0].label !== single.expectedDisplay) {
          throw new Error(`${label} 逐项判分必须只有一个正确项：${JSON.stringify(single.outcomes)}`);
        }
        for (const entry of single.outcomes) {
          if (entry.correct) {
            if (entry.graded !== 'correct') throw new Error(`${label} 正确项判分标记异常：${JSON.stringify(entry)}`);
          } else {
            if (
              entry.graded !== 'wrong' ||
              !entry.text.includes('回答不正确') ||
              !entry.text.includes(`参考答案：${single.expectedDisplay}`) ||
              entry.text.includes('回答正确')
            ) {
              throw new Error(`${label} 错误项解释不正确：${JSON.stringify(entry)}`);
            }
          }
        }
      }
      if (expectations.checkNumeric) {
        const numeric = audit.itemAudits.find((item) => item.template !== 'single_choice');
        if (!numeric || !numeric.correct || numeric.graded !== 'correct') {
          throw new Error(`${label} 数值题未正确判分：${JSON.stringify(audit.itemAudits)}`);
        }
        if (
          !audit.malicious ||
          audit.malicious.graded !== 'wrong' ||
          !audit.malicious.text.includes('只接受受控模板允许的数字')
        ) {
          throw new Error(`${label} 恶意输入未被白名单拒绝：${JSON.stringify(audit.malicious)}`);
        }
        if (!audit.wrong || audit.wrong.graded !== 'wrong' || audit.wrong.text.includes('回答正确')) {
          throw new Error(`${label} 错答未被判错：${JSON.stringify(audit.wrong)}`);
        }
      }
      return single;
    };

    await send('Page.navigate', { url: server.baseUrl });
    await waitApp();
    const initial = await evaluate(`(() => ({
      sixCells: document.querySelectorAll('.six-grid > .six-cell').length,
      sixText: document.querySelector('.six-grid')?.textContent || '',
    }))()`);
    if (initial.sixCells !== 4 || /视频概览|受控交互练习|交互练习/.test(initial.sixText)) {
      throw new Error(`右栏四格被挤占：${JSON.stringify(initial)}`);
    }
    ok('右栏四格研学室保持 4 格未被挤占');
    await ensureChecked();

    // 实验区 → 视频概览草稿
    await openExperiments();
    await clickSelector('[data-create-video="true"]', '新建视频概览', 200);
    await waitFor(
      '视频概览草稿生成',
      async () => await evaluate(`Boolean(document.querySelector('[data-video-page-root] [data-video-status]'))`),
    );
    const draftInfo = await evaluate(`(() => {
      const banner = document.querySelector('[data-video-status]');
      const chapters = Array.from(document.querySelectorAll('[data-video-chapter]'));
      const evidence = new Set(Array.from(document.querySelectorAll('[data-video-evidence]')).map((el) => el.getAttribute('data-video-evidence')));
      return {
        status: banner?.getAttribute('data-video-status'),
        reason: banner?.getAttribute('data-video-draft-reason'),
        text: banner?.textContent || '',
        chapters: chapters.length,
        chapterSources: chapters.map((el) => el.getAttribute('data-video-source')),
        evidence: Array.from(evidence),
        subtitles: document.querySelectorAll('[data-video-subtitle]').length,
        charts: document.querySelectorAll('[data-video-chart]').length,
        narration: document.querySelector('[data-video-narration-status]')?.getAttribute('data-video-narration-status'),
        hasIndex: Boolean(document.querySelector('[data-video-evidence-index]')),
      };
    })()`);
    if (
      draftInfo.status !== 'storyboard_draft' ||
      !draftInfo.text.includes('分镜草稿 · 视频合成未过') ||
      draftInfo.reason !== 'no_authorized_audio' ||
      draftInfo.chapters < 3 ||
      draftInfo.subtitles < 3 ||
      draftInfo.charts < 3 ||
      !draftInfo.hasIndex ||
      draftInfo.narration !== 'none'
    ) {
      throw new Error(`视频概览草稿界面异常：${JSON.stringify(draftInfo)}`);
    }
    for (const src of draftInfo.chapterSources) {
      if (!draftInfo.evidence.includes(src)) throw new Error(`章节来源角标 ${src} 未在证据索引中`);
    }
    ok('实验区生成章节时间轴、同步中文字幕、图表分镜与证据索引；默认标草稿', `章节=${draftInfo.chapters}`);

    // 无授权音轨直接导出：标分镜草稿且不下载视频
    const beforeNoAudio = downloaded().length;
    await clickSelector('[data-video-export-video]', '无授权音轨导出视频', 250);
    const noAudio = await evaluate(`(() => ({
      status: document.querySelector('[data-video-status]')?.getAttribute('data-video-status'),
      reason: document.querySelector('[data-video-status]')?.getAttribute('data-video-draft-reason'),
      notice: document.querySelector('[data-video-notice]')?.textContent || '',
    }))()`);
    if (noAudio.status !== 'storyboard_draft' || noAudio.reason !== 'no_authorized_audio' || !noAudio.notice.includes('分镜草稿 · 视频合成未过') || downloaded().length !== beforeNoAudio) {
      throw new Error(`无授权音轨失败路径不正确：${JSON.stringify(noAudio)}`);
    }
    ok('无授权音轨时导出不生成视频，界面明确标「分镜草稿 · 视频合成未过」');

    // 导出图文分镜 HTML 与时间轴 Markdown 并回读
    const beforeStoryboard = downloaded();
    await clickSelector('[data-video-export-storyboard]', '导出图文分镜', 200);
    await waitFor('图文分镜 HTML 下载', async () => downloaded().length > beforeStoryboard.length, 8000);
    const storyboardFile = downloaded().find((name) => !beforeStoryboard.includes(name) && name.endsWith('.html'));
    const storyboardHtml = fs.readFileSync(path.join(downloadDir, storyboardFile), 'utf8');
    const beforeMd = downloaded();
    await clickSelector('[data-video-export-timeline]', '导出章节时间轴', 200);
    await waitFor('时间轴 Markdown 下载', async () => downloaded().length > beforeMd.length, 8000);
    const mdFile = downloaded().find((name) => !beforeMd.includes(name) && name.endsWith('.md'));
    const mdText = fs.readFileSync(path.join(downloadDir, mdFile), 'utf8');
    const storyboardChecks = {
      chinese: storyboardHtml.includes('lang="zh-CN"') && /[\u4e00-\u9fff]{4,}/.test(storyboardHtml) && !storyboardHtml.includes('\uFFFD'),
      draft: storyboardHtml.includes('分镜草稿 · 视频合成未过'),
      sources: storyboardHtml.includes('证据索引') && storyboardHtml.includes('revisionId') && storyboardHtml.includes('《') && /v\d/.test(storyboardHtml),
      units: /\d+(?:\.\d+)?\s*(?:%|°C|kPa|MPa|件|条)/.test(storyboardHtml),
      layout: storyboardHtml.includes('@page') && storyboardHtml.includes('data-video-chapter') && storyboardHtml.includes('<svg') && !/overflow\s*:\s*hidden/i.test(storyboardHtml),
      noLink: !/https?:\/\//i.test(storyboardHtml),
      md: mdText.includes('00:00') && mdText.includes('证据索引') && mdText.includes('分镜草稿 · 视频合成未过') && mdText.includes('未调用在线模型'),
    };
    if (Object.values(storyboardChecks).some((value) => !value)) {
      throw new Error(`图文分镜/时间轴回读失败：${JSON.stringify(storyboardChecks)}`);
    }
    ok('图文分镜离线 HTML 与章节时间轴 Markdown 真实下载回读通过', `${storyboardFile} / ${mdFile}`);

    // 接入获准样音旁白并合成真实 WebM
    await clickSelector('[data-video-use-fixture-narration]', '接入获准样音旁白', 220);
    const narrationState = await evaluate(`document.querySelector('[data-video-narration-status]')?.getAttribute('data-video-narration-status')`);
    if (narrationState !== 'authorized') throw new Error(`获准旁白未接入：${narrationState}`);
    const beforeWebm = new Set(downloaded());
    await clickSelector('[data-video-export-video]', '合成并导出本地视频', 30);
    await waitFor(
      '本地视频合成完成或降级',
      async () =>
        await evaluate(`(() => {
          const banner = document.querySelector('[data-video-status]');
          if (!banner) return false;
          const status = banner.getAttribute('data-video-status');
          return status === 'video_ready' || (status === 'storyboard_draft' && !document.querySelector('[data-video-encode-stage]'));
        })()`),
      40000,
      120,
    );
    const afterEncode = await evaluate(`(() => {
      const banner = document.querySelector('[data-video-status]');
      return {
        status: banner?.getAttribute('data-video-status'),
        reason: banner?.getAttribute('data-video-draft-reason'),
        notice: document.querySelector('[data-video-notice]')?.textContent || '',
        meta: document.querySelector('[data-video-meta]')?.textContent || '',
      };
    })()`);
    if (afterEncode.status !== 'video_ready') {
      throw new Error(`真实视频合成未成功：${JSON.stringify(afterEncode)}`);
    }
    await waitFor('WebM 文件下载', async () => downloaded().some((name) => !beforeWebm.has(name) && /\.(webm|mp4)$/i.test(name)), 8000);
    const videoFile = downloaded().find((name) => !beforeWebm.has(name) && /\.(webm|mp4)$/i.test(name));
    const videoBuf = fs.readFileSync(path.join(downloadDir, videoFile));
    if (videoBuf.length < 5000 || !(videoBuf[0] === 0x1a && videoBuf[1] === 0x45 && videoBuf[2] === 0xdf && videoBuf[3] === 0xa3)) {
      throw new Error(`下载视频不是有效 WebM/EBML：${videoFile} ${videoBuf.length} 字节`);
    }
    const hasAudioCodec = videoBuf.includes(Buffer.from('A_OPUS')) || videoBuf.includes(Buffer.from('A_VORBIS'));
    if (!hasAudioCodec) throw new Error('WebM 中未找到获准旁白音轨编码标记');
    const b64 = videoBuf.toString('base64');
    const playInfo = await evaluate(`(async () => {
      const bin = atob(${JSON.stringify(b64)});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr], { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = url;
      document.body.appendChild(video);
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; resolve(); };
        video.addEventListener('loadedmetadata', finish);
        video.addEventListener('loadeddata', finish);
        video.addEventListener('canplay', finish);
        video.addEventListener('error', finish);
        setTimeout(finish, 6000);
        video.load();
      });
      const info = {
        width: video.videoWidth,
        height: video.videoHeight,
        readyState: video.readyState,
        duration: Number.isFinite(video.duration) ? video.duration : null,
        error: video.error ? video.error.code : null,
        canPlay: video.canPlayType('video/webm'),
      };
      if (info.readyState >= 1 && info.width > 0) {
        try {
          video.currentTime = 0.2;
          await new Promise((resolve) => {
            let settled = false;
            const finish = () => { if (settled) return; settled = true; resolve(); };
            video.addEventListener('seeked', finish, { once: true });
            setTimeout(finish, 1200);
          });
          info.seekedAt = video.currentTime;
        } catch {
          info.seekedAt = null;
        }
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      URL.revokeObjectURL(url);
      return info;
    })()`);
    if (!playInfo || playInfo.error !== null || playInfo.width <= 0 || playInfo.height <= 0 || playInfo.readyState < 1 || !playInfo.canPlay || !(playInfo.seekedAt > 0)) {
      throw new Error(`下载后的真实视频未能播放回验：${JSON.stringify(playInfo)}`);
    }
    if (!afterEncode.meta.includes('.webm') || !afterEncode.meta.includes('含获准旁白音轨')) {
      throw new Error(`视频元数据展示不完整：${afterEncode.meta}`);
    }
    ok(
      '接入获准旁白后真实合成并下载本地 WebM，含音轨编码；下载文件经浏览器 video 回验可播放',
      `${videoFile} ${Math.round(videoBuf.length / 1024)}KB ${playInfo.width}x${playInfo.height}`,
    );

    // 刷新后成果保留
    await sleep(450);
    await send('Page.reload');
    await waitApp();
    await waitFor(
      '刷新后视频概览成果保留',
      async () =>
        await evaluate(`(() => {
          const tabs = Array.from(document.querySelectorAll('.tab')).map((el) => el.textContent || '').join(' ');
          const banner = document.querySelector('[data-video-status]');
          return tabs.includes('视频概览') && banner?.getAttribute('data-video-status') === 'video_ready' && document.querySelectorAll('.six-grid > .six-cell').length === 4;
        })()`),
      12000,
    );
    ok('刷新后视频概览就绪状态与元数据保留，四格仍为 4 格');

    // 编码失败路径：模拟浏览器编码器不可用，必须降级草稿
    await openExperiments();
    await clickSelector('[data-create-video="true"]', '再次新建视频概览', 200);
    await waitFor('新视频草稿出现', async () => await evaluate(`document.querySelector('[data-video-status]')?.getAttribute('data-video-status') === 'storyboard_draft'`));
    await clickSelector('[data-video-use-fixture-narration]', '新视频接入获准旁白', 200);
    await evaluate(`(() => { try { Object.defineProperty(window, 'MediaRecorder', { value: undefined, configurable: true, writable: true }); return typeof window.MediaRecorder; } catch { return 'stub_failed'; } })()`);
    const beforeFailed = downloaded().length;
    await clickSelector('[data-video-export-video]', '编码器不可用时导出', 260);
    const failedState = await evaluate(`(() => ({
      status: document.querySelector('[data-video-status]')?.getAttribute('data-video-status'),
      reason: document.querySelector('[data-video-status]')?.getAttribute('data-video-draft-reason'),
      notice: document.querySelector('[data-video-notice]')?.textContent || '',
    }))()`);
    if (failedState.status !== 'storyboard_draft' || failedState.reason !== 'encoder_unavailable' || !failedState.notice.includes('分镜草稿 · 视频合成未过') || downloaded().length !== beforeFailed) {
      throw new Error(`编码失败降级不正确：${JSON.stringify(failedState)}`);
    }
    ok('编码器不可用时导出立刻降级为「分镜草稿 · 视频合成未过」，不产生伪视频文件');

    // 受控交互练习
    await openExperiments();
    await clickSelector('[data-create-exercise="true"]', '新建受控交互练习', 220);
    await waitFor(
      '受控交互练习生成',
      async () => await evaluate(`Boolean(document.querySelector('[data-exercise-preview-frame]'))`),
    );
    const exerciseInfo = await evaluate(`(() => {
      const frame = document.querySelector('[data-exercise-preview-frame]');
      const checks = Array.from(document.querySelectorAll('[data-exercise-check]')).map((el) => [el.getAttribute('data-exercise-check'), el.getAttribute('data-check-ok')]);
      const items = Array.from(document.querySelectorAll('.exercise-item-row[data-exercise-item]'));
      const srcdoc = frame?.getAttribute('srcdoc') || '';
      return {
        sandbox: frame?.getAttribute('sandbox'),
        contentDocumentNull: frame ? frame.contentDocument === null : false,
        checks,
        items: items.length,
        templates: items.map((el) => el.getAttribute('data-exercise-template-id')),
        hasSource: items.every((el) => /revisionId/.test(el.textContent || '') && /《.+》/.test(el.textContent || '')),
        srcdocCsp: srcdoc.includes("default-src 'none'") && srcdoc.includes("script-src 'unsafe-inline'"),
        srcdocSafe: !/allow-same-origin/i.test(srcdoc) && !/\\beval\\s*\\(/.test(srcdoc) && !/https?:\\/\\//i.test(srcdoc),
        srcdoc,
        hasOmission: Boolean(document.querySelector('[data-exercise-omissions="true"] [data-exercise-omission="ratio_check"]')),
        omissionText: document.querySelector('[data-exercise-omissions="true"]')?.textContent || '',
        text: document.querySelector('.exercise-page')?.textContent || '',
      };
    })()`);
    if (
      exerciseInfo.sandbox !== 'allow-scripts' ||
      exerciseInfo.checks.length !== 5 ||
      exerciseInfo.checks.some(([, v]) => v !== 'true') ||
      exerciseInfo.items < 2 ||
      exerciseInfo.templates.includes('ratio_check') ||
      !exerciseInfo.hasSource ||
      !exerciseInfo.srcdocCsp ||
      !exerciseInfo.srcdocSafe ||
      !exerciseInfo.hasOmission ||
      !exerciseInfo.omissionText.includes('0%') ||
      !exerciseInfo.omissionText.includes('未作为观测值') ||
      !exerciseInfo.text.includes('隔离运算') ||
      !exerciseInfo.text.includes('不执行任意代码')
    ) {
      throw new Error(`受控交互练习界面异常：${JSON.stringify(exerciseInfo)}`);
    }
    ok('实验区生成受控模板交互练习：沙箱 iframe 隔离、五项自检通过、逐题带来源，0% 否定语境已跳过并说明', `题目=${exerciseInfo.items}`);

    // 导出独立交互练习 HTML，并在独立页面真实交互验证正确/错误/恶意输入
    const beforeExerciseHtml = downloaded();
    await clickSelector('[data-exercise-export-html]', '导出独立交互练习 HTML', 220);
    await waitFor('独立练习 HTML 下载', async () => downloaded().length > beforeExerciseHtml.length, 8000);
    const exerciseFile = downloaded().find((name) => !beforeExerciseHtml.includes(name) && name.endsWith('.html'));
    const exerciseHtml = fs.readFileSync(path.join(downloadDir, exerciseFile), 'utf8');
    if (
      !exerciseHtml.includes('Content-Security-Policy') ||
      !exerciseHtml.includes("default-src 'none'") ||
      /\beval\s*\(/.test(exerciseHtml) ||
      /new\s+Function\b/.test(exerciseHtml) ||
      /https?:\/\//i.test(exerciseHtml) ||
      /<script[^>]+src=/i.test(exerciseHtml) ||
      exerciseHtml.includes('\uFFFD')
    ) {
      throw new Error('独立练习 HTML 安全或回读检查失败');
    }
    const defaultPreviewSrcdoc = await evaluate(`document.querySelector('[data-exercise-preview-frame]')?.getAttribute('srcdoc') || ''`);
    if (!defaultPreviewSrcdoc || !defaultPreviewSrcdoc.includes('data-exercise-omission')) {
      throw new Error('默认学习本预览缺少缺口说明或预览内容为空');
    }
    const defaultPreviewAudit = await auditExerciseHtml(defaultPreviewSrcdoc, '默认学习本预览');
    assertExerciseAudit(defaultPreviewAudit, '默认学习本预览', {
      expectSingle: true,
      expectNoRatio: true,
      omissionIncludes: ['0%', '未作为观测值'],
      forbidPromptPercents: ['0%'],
      checkNumeric: true,
    });
    const defaultExportAudit = await auditExerciseHtml(exerciseHtml, '默认学习本导出 HTML');
    assertExerciseAudit(defaultExportAudit, '默认学习本导出 HTML', {
      expectSingle: true,
      expectNoRatio: true,
      omissionIncludes: ['0%', '未作为观测值'],
      forbidPromptPercents: ['0%'],
      checkNumeric: true,
    });
    if (auditSignature(defaultPreviewAudit) !== auditSignature(defaultExportAudit)) {
      throw new Error('默认学习本预览与导出 HTML 的显示文字/逐项判分/缺口说明不一致');
    }
    if (dialogs.length > 0) throw new Error(`独立练习页出现脚本弹窗：${JSON.stringify(dialogs)}`);
    ok(
      '默认学习本：预览与真实下载 HTML 断网重开逐项选择一致，单选显示文字唯一、0% 不入题，错答解释含正确选项文字，恶意输入被拒绝',
      exerciseFile,
    );

    // 导出练习说明 Markdown
    const beforeExMd = downloaded();
    await clickSelector('[data-exercise-export-md]', '导出练习说明 Markdown', 200);
    await waitFor('练习说明 Markdown 下载', async () => downloaded().length > beforeExMd.length, 8000);
    const exMdFile = downloaded().find((name) => !beforeExMd.includes(name) && name.endsWith('.md'));
    const exMd = fs.readFileSync(path.join(downloadDir, exMdFile), 'utf8');
    if (
      !exMd.includes('受控模板') ||
      !exMd.includes('证据') ||
      !exMd.includes('未调用在线模型') ||
      !exMd.includes('revisionId') ||
      !exMd.includes('已跳过与资料缺口') ||
      !exMd.includes('0%')
    ) {
      throw new Error('练习说明 Markdown 回读失败');
    }
    ok('练习说明 Markdown 真实下载回读通过', exMdFile);

    // 命令面板入口与刷新保留标签
    await key('keyDown', 'k', 'KeyK', 75, 2);
    await key('keyUp', 'k', 'KeyK', 75, 2);
    await waitFor('命令面板打开', async () => await evaluate(`Boolean(document.querySelector('.palette, [role="dialog"]'))`));
    await send('Input.insertText', { text: '受控交互练习' });
    await waitFor(
      '搜索旧名称也能找到交互练习入口',
      async () => await evaluate(`document.querySelector('.palette-row[data-command-id="gen-exercise"] .palette-title')?.textContent === '新建交互练习'`),
    );
    await pressEsc();
    await send('Page.reload');
    await waitApp();
    await waitFor(
      '刷新后视频概览与交互练习标签保留',
      async () =>
        await evaluate(`(() => {
          const tabs = Array.from(document.querySelectorAll('.tab')).map((el) => el.textContent || '').join(' ');
          return tabs.includes('视频概览') && tabs.includes('交互练习') &&
            document.querySelectorAll('.six-grid > .six-cell').length === 4 &&
            Boolean(document.querySelector('[data-exercise-preview-frame]'));
        })()`),
      12000,
    );
    ok('命令面板存在受控交互练习入口；刷新后视频概览与交互练习标签、练习成果保留，四格未变');

    // 松塔调查：空白学习本只导入该合成资料，核验 31% 否定语境不入题且预览/导出断网重开一致
    await clickSelector('.nb-trigger', '打开学习本切换', 150);
    await waitFor('学习本弹层打开', async () => await evaluate(`Boolean(document.querySelector('.nb-pop .nb-create-toggle'))`), 6000);
    await clickSelector('.nb-create-toggle', '新建空本', 150);
    await waitFor('新建空本表单出现', async () => await evaluate(`Boolean(document.querySelector('.nb-pop .nb-create-submit'))`), 6000);
    await clickSelector('.nb-create-submit', '创建空本', 250);
    await waitFor(
      '切换到空白学习本',
      async () => await evaluate(`!document.querySelector('.nb-pop') && document.querySelectorAll('.left-panel .doc-row').length === 0`),
      12000,
    );
    const pineText =
      '松塔调查每次都要先量直径再分组，样本仅供练习。每一轮均独立汇总，不与上轮混合。没有样本时，命中率不可记为 31%，应当标记为缺失。';
    const dropResult = await evaluate(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(pineText)}], '松塔调查.txt', { type: 'text/plain' }));
      const target = document.querySelector('.left-panel');
      if (!target) return { error: 'missing_left_panel' };
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      target.dispatchEvent(ev);
      return { types: Array.from(dt.types), files: dt.files.length };
    })()`);
    if (!dropResult || dropResult.files !== 1) {
      throw new Error(`松塔调查合成资料拖入失败：${JSON.stringify(dropResult)}`);
    }
    await waitFor(
      '松塔调查导入并保持勾选',
      async () => await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.left-panel .doc-row')).find((el) => (el.textContent || '').includes('松塔调查'));
        return Boolean(row && row.querySelector('[role="checkbox"][aria-checked="true"]'));
      })()`),
      15000,
    );
    await openExperiments();
    await clickSelector('[data-create-exercise="true"]', '松塔调查新建受控交互练习', 220);
    await waitFor(
      '松塔调查受控练习生成',
      async () => await evaluate(`(() => {
        const frame = document.querySelector('[data-exercise-preview-frame]');
        const srcdoc = frame?.getAttribute('srcdoc') || '';
        return srcdoc.includes('松塔调查') && srcdoc.includes('data-exercise-omission') && (document.querySelector('.exercise-page')?.textContent || '').includes('已跳过与资料缺口');
      })()`),
      20000,
    );
    const pineInfo = await evaluate(`(() => {
      const frame = document.querySelector('[data-exercise-preview-frame]');
      const srcdoc = frame?.getAttribute('srcdoc') || '';
      const items = Array.from(document.querySelectorAll('.exercise-item-row[data-exercise-item]'));
      return {
        srcdoc,
        items: items.length,
        templates: items.map((el) => el.getAttribute('data-exercise-template-id')),
        omissionText: document.querySelector('[data-exercise-omissions="true"]')?.textContent || '',
        text: document.querySelector('.exercise-page')?.textContent || '',
      };
    })()`);
    if (
      pineInfo.items < 1 ||
      pineInfo.templates.includes('ratio_check') ||
      !pineInfo.omissionText.includes('31%') ||
      !pineInfo.omissionText.includes('未作为观测值') ||
      !pineInfo.text.includes('revisionId')
    ) {
      throw new Error(`松塔调查受控练习异常：${JSON.stringify(pineInfo)}`);
    }
    const pinePreviewAudit = await auditExerciseHtml(pineInfo.srcdoc, '松塔调查预览');
    assertExerciseAudit(pinePreviewAudit, '松塔调查预览', {
      expectSingle: true,
      expectNoRatio: true,
      omissionIncludes: ['31%', '未作为观测值'],
      forbidPromptPercents: ['0%', '31%'],
      checkNumeric: false,
    });
    const beforePineHtml = downloaded();
    await clickSelector('[data-exercise-export-html]', '松塔调查导出独立练习 HTML', 220);
    await waitFor('松塔调查独立练习 HTML 下载', async () => downloaded().length > beforePineHtml.length, 8000);
    const pineFile = downloaded().find((name) => !beforePineHtml.includes(name) && name.endsWith('.html'));
    if (!pineFile) throw new Error('未找到松塔调查独立练习 HTML 下载文件');
    const pineHtml = fs.readFileSync(path.join(downloadDir, pineFile), 'utf8');
    if (
      !pineHtml.includes('Content-Security-Policy') ||
      !pineHtml.includes("default-src 'none'") ||
      /\beval\s*\(/.test(pineHtml) ||
      /new\s+Function\b/.test(pineHtml) ||
      /https?:\/\//i.test(pineHtml) ||
      /<script[^>]+src=/i.test(pineHtml) ||
      pineHtml.includes('\uFFFD') ||
      !pineHtml.includes('data-exercise-omission') ||
      !pineHtml.includes('31%')
    ) {
      throw new Error('松塔调查独立练习 HTML 安全或回读检查失败');
    }
    const pineExportAudit = await auditExerciseHtml(pineHtml, '松塔调查导出 HTML');
    assertExerciseAudit(pineExportAudit, '松塔调查导出 HTML', {
      expectSingle: true,
      expectNoRatio: true,
      omissionIncludes: ['31%', '未作为观测值'],
      forbidPromptPercents: ['0%', '31%'],
      checkNumeric: false,
    });
    if (auditSignature(pinePreviewAudit) !== auditSignature(pineExportAudit)) {
      throw new Error('松塔调查预览与导出 HTML 的显示文字/逐项判分/缺口说明不一致');
    }
    ok(
      '松塔调查：空白本仅导入合成资料后，预览与真实下载 HTML 断网重开逐项选择一致，单选显示文字唯一、31% 不入题并给出资料缺口',
      pineFile,
    );

    if (guard.violations.length > 0) throw new Error(`出现非本机或违规请求：${JSON.stringify(guard.violations)}`);
    if (pageErrors.length > 0) throw new Error(`页面异常：${JSON.stringify(pageErrors)}`);
    console.log(`[R7-3 冒烟] 全部通过：${steps.length} 组真实界面操作；违规外联 0；页面异常 0；脚本弹窗 0`);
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
  console.error(`[R7-3 冒烟] 失败：${err?.message || err}`);
  process.exitCode = 1;
});
