// R7-6 新用户首次打开：预制示例真实生成、问答/音频缺口、预制与陌生资料分离、
// 匿名流量/单会话预算/请求大小/启动时间/无凭据降级。仅本机回环与本地工程文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDemoSeeds, buildDemoCsv, buildReviewSample } from '../src/lib/demo.ts';
import {
  PRESET_AUDIO_GAP,
  PRESET_DEMO_DOC_IDS,
  PRESET_QA_GAP,
  applyPresetDemoBundle,
  buildPresetDemoBundle,
  partitionDocsByOrigin,
  presetProvenanceText,
} from '../src/lib/firstOpen.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { formatDate } from '../src/lib/provenance.ts';
import { inspectHandoutOfflineExport, inspectInfographicOfflineExport } from '../src/lib/handout.ts';
import { inspectVideoStoryboardExport, serializeVideoTimelineMarkdown } from '../src/lib/videoOverview.ts';
import { serializeControlledExerciseMarkdown } from '../src/lib/controlledExercise.ts';
import { serializeReport } from '../src/lib/export.ts';
import { serializeCompareCsv } from '../src/lib/export.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.mjs');
const NOW = new Date('2026-12-20T10:00:00+08:00').getTime();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TERM_CANDIDATES = [
  '命中样例',
  '误报样例',
  '漏提醒样例',
  '命中率',
  '召回率',
  '命中',
  '误报',
  '漏提醒',
  '未提醒',
  '条件未定义',
  '假设推演',
  '复原',
  '先定口径',
  '再看分布',
  '最后改条件',
  '还原现场',
  '对照依据',
  '换一道题',
  '风险分',
  '命中数',
  '提醒总数',
  '真实问题',
];

function buildDemoChunks(seed) {
  const out = [];
  let cursor = 0;
  if (seed.type === 'csv') {
    const text = seed.text;
    out.push({
      id: `${seed.key}-c1`,
      docId: seed.key,
      order: 0,
      heading: '抽检记录原始表',
      text,
      start: 0,
      end: text.length,
      terms: ['风险分', '真实问题', '规则提醒', '命中', '误报', '漏提醒'],
      tableHeaders: text.split('\n')[0].split(','),
    });
    return out;
  }
  const paragraphs = seed.text.split(/\n{2,}/);
  let heading = seed.title;
  paragraphs.forEach((rawParagraph, index) => {
    const paragraph = rawParagraph.trim();
    if (!paragraph) return;
    if (/^#{1,3}\s+/.test(paragraph) && !paragraph.includes('\n')) {
      heading = paragraph.replace(/^#{1,3}\s+/, '').trim();
    }
    const start = seed.text.indexOf(rawParagraph, cursor);
    const safeStart = start >= 0 ? start : cursor;
    cursor = safeStart + rawParagraph.length;
    const terms = TERM_CANDIDATES.filter((term) => paragraph.includes(term));
    out.push({
      id: `${seed.key}-c${index + 1}`,
      docId: seed.key,
      order: out.length,
      heading,
      text: paragraph,
      start: safeStart,
      end: safeStart + rawParagraph.length,
      terms,
    });
  });
  return out;
}

async function buildDemoFixture() {
  const seeds = getDemoSeeds();
  const docs = [];
  const chunks = [];
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const seedChunks = buildDemoChunks(seed);
    docs.push({
      id: seed.key,
      title: seed.title,
      type: seed.type,
      size: Buffer.byteLength(seed.text, 'utf8'),
      addedAt: NOW + i,
      source: 'demo',
      readerText: seed.text,
      blocks: [{ type: 'p', text: seed.text, start: 0, end: seed.text.length }],
      chunkCount: seedChunks.length,
      charCount: seed.text.length,
      rawText: seed.type === 'csv' ? seed.text : undefined,
    });
    chunks.push(...seedChunks);
  }
  return { docs, chunks };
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

async function startServer(overrides = {}) {
  const port = await getFreePort();
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('XUNYE_')) continue;
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, { HOST: '127.0.0.1', PORT: String(port) }, overrides);
  const startedAt = Date.now();
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = false;
  proc.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  proc.once('exit', () => {
    exited = true;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  let readyMs = -1;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`服务提前退出：${stderr || stdout}`);
    try {
      const res = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1000) });
      if (res.ok && readyMs < 0) {
        readyMs = Date.now() - startedAt;
        break;
      }
    } catch {
      // 继续等待
    }
    await sleep(30);
  }
  if (readyMs < 0) {
    proc.kill();
    throw new Error(`服务启动超时：${stderr || stdout}`);
  }
  return {
    baseUrl,
    readyMs,
    stdout: () => stdout,
    stderr: () => stderr,
    async stop() {
      if (exited) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill();
      });
    },
  };
}

async function startMockUpstream() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ url: req.url, headers: req.headers, body, raw });
      if (req.url === '/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body?.model || 'test-model',
            choices: [{ message: { content: '本地回环测试回答' } }],
          }),
        );
        return;
      }
      if (req.url === '/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from([1, 2, 3, 4]));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function chatPayload(text = '请只根据已勾选资料回答') {
  return {
    model: 'test-model',
    messages: [{ role: 'user', content: text }],
  };
}

test('R7-6 首次打开：用四份原创演示资料真实生成预制产物，标明预制身份/日期/出处', async () => {
  const { docs, chunks } = await buildDemoFixture();
  const bundle = buildPresetDemoBundle(docs, chunks, NOW);
  assert.deepEqual(bundle.checkedDocIds, [...PRESET_DEMO_DOC_IDS]);
  assert.ok(bundle.outline && bundle.lecture && bundle.cards.length > 0);
  assert.ok(bundle.handouts.length === 1 && bundle.infographics.length === 1);
  assert.ok(bundle.videoOverviews.length === 1 && bundle.controlledExercises.length === 1);
  assert.equal(bundle.reports.length, 4);
  assert.ok(bundle.artifacts.length >= 8, '应覆盖可本地真实生成的既有产物');
  for (const kind of ['outline', 'lecture', 'cards', 'compare', 'handout', 'infographic', 'video', 'exercise', 'report']) {
    assert.ok(bundle.artifacts.some((item) => item.kind === kind), `缺少预制产物类型：${kind}`);
  }
  assert.equal(bundle.outline.provenance, 'preset');
  assert.equal(bundle.outline.createdAt, NOW);
  assert.equal(bundle.lecture.provenance, 'preset');
  assert.equal(bundle.lecture.createdAt, NOW);
  assert.ok(bundle.cards.every((card) => card.provenance === 'preset' && card.createdAt === NOW));
  for (const artifact of [
    ...bundle.handouts,
    ...bundle.infographics,
    ...bundle.videoOverviews,
    ...bundle.controlledExercises,
    ...bundle.reports,
  ]) {
    assert.equal(artifact.provenance, 'preset');
    assert.equal(artifact.createdAt, NOW);
  }
  assert.equal(bundle.compare.provenance, 'preset');
  assert.equal(bundle.compare.createdAt, NOW);

  assert.equal(bundle.manifest.seededAt, NOW);
  assert.deepEqual(bundle.manifest.sourceDocIds, [...PRESET_DEMO_DOC_IDS]);
  assert.deepEqual(bundle.manifest.sourceTitles, docs.map((doc) => doc.title));
  assert.deepEqual(bundle.manifest.gaps, [PRESET_QA_GAP, PRESET_AUDIO_GAP]);

  for (const meta of bundle.artifacts) {
    assert.equal(meta.provenance, 'preset');
    assert.equal(meta.createdAt, NOW);
    assert.deepEqual(meta.sourceTitles, docs.map((doc) => doc.title));
  }
  const provenanceText = presetProvenanceText(bundle.manifest);
  assert.ok(provenanceText.includes('预制演示'));
  assert.ok(provenanceText.includes(formatDate(NOW)));
  for (const title of docs.map((doc) => doc.title)) {
    assert.ok(provenanceText.includes(`《${title}》`));
  }

  // 演示资料本身保持原创合成来源，不混入任何外部材料
  assert.equal(docs.length, 4);
  assert.deepEqual(
    docs.map((doc) => doc.source),
    ['demo', 'demo', 'demo', 'demo'],
  );
});

test('R7-6 问答与音频保持诚实缺口：空问答、无音频字节、无假波形；导出带预制标识与日期', async () => {
  const { docs, chunks } = await buildDemoFixture();
  const bundle = buildPresetDemoBundle(docs, chunks, NOW);
  const ws = applyPresetDemoBundle(createDefaultWorkspace(NOW), docs, chunks, NOW);
  assert.equal(ws.qaTurns.length, 0);
  assert.equal(ws.outline.provenance, 'preset');
  assert.equal(ws.lecture.provenance, 'preset');
  assert.equal(ws.seededAt, NOW);
  assert.equal(ws.preset.seededAt, NOW);
  assert.ok(ws.artifacts.every((meta) => meta.provenance === 'preset' && meta.createdAt === NOW));
  assert.ok(ws.preset.gaps.some((gap) => gap.kind === 'qa' && gap.reason.includes('绝不手填冒充')));
  assert.ok(ws.preset.gaps.some((gap) => gap.kind === 'audio' && gap.reason.includes('假波形')));

  const video = bundle.videoOverviews[0];
  assert.equal(video.status, 'storyboard_draft');
  assert.equal(video.narration, undefined);
  assert.equal(video.video, undefined);
  assert.ok(!JSON.stringify(video).includes('data:audio'));
  assert.ok(!JSON.stringify(video).includes('base64'));

  const handout = bundle.handouts[0];
  const handoutCheck = inspectHandoutOfflineExport(handout);
  assert.equal(handoutCheck.ok, true, handoutCheck.issues.join('；'));
  const handoutHtml = JSON.stringify(handout);
  assert.ok(handoutHtml.includes(formatDate(NOW)) || handout.createdAt === NOW);
  const infoCheck = inspectInfographicOfflineExport(bundle.infographics[0]);
  assert.equal(infoCheck.ok, true, infoCheck.issues.join('；'));
  const videoCheck = inspectVideoStoryboardExport(video);
  assert.equal(videoCheck.ok, true, videoCheck.issues.join('；'));
  assert.ok(serializeVideoTimelineMarkdown(video).includes('预制演示'));
  const exerciseMd = serializeControlledExerciseMarkdown(bundle.controlledExercises[0]);
  assert.ok(exerciseMd.includes('预制演示'));
  assert.ok(exerciseMd.includes(formatDate(NOW)));
  for (const report of bundle.reports) {
    const md = serializeReport(report);
    assert.ok(md.includes('预制演示'));
    assert.ok(md.includes(formatDate(NOW)));
  }
  const compareCsv = serializeCompareCsv(bundle.compare, docs);
  assert.ok(compareCsv.includes('预制演示'));
  assert.ok(compareCsv.includes(formatDate(NOW)));
  // 演示资料原文未被篡改
  assert.equal(getDemoSeeds()[2].text, buildDemoCsv());
  assert.equal(getDemoSeeds()[3].text, buildReviewSample());
});

test('R7-6 预制与陌生资料分离：陌生资料只进单列分组，不混入预制引用范围', async () => {
  const { docs, chunks } = await buildDemoFixture();
  const stranger = {
    id: 'user-stranger-note',
    title: '陌生资料：外部错题摘录',
    type: 'txt',
    size: 120,
    addedAt: NOW + 99,
    source: 'user',
    readerText: '陌生资料里的命中率需要另行核对。',
    blocks: [{ type: 'p', text: '陌生资料里的命中率需要另行核对。', start: 0, end: 18 }],
    chunkCount: 1,
    charCount: 18,
  };
  const allDocs = [...docs, stranger];
  const strangerChunk = {
    id: 'user-stranger-note-c1',
    docId: stranger.id,
    order: 0,
    heading: '陌生资料',
    text: stranger.readerText,
    start: 0,
    end: stranger.readerText.length,
    terms: ['命中率'],
  };
  const allChunks = [...chunks, strangerChunk];
  const bundle = buildPresetDemoBundle(allDocs, allChunks, NOW);
  assert.deepEqual(bundle.checkedDocIds, [...PRESET_DEMO_DOC_IDS]);
  assert.ok(bundle.artifacts.every((item) => !item.sourceTitles.includes(stranger.title)));
  const bundleJson = JSON.stringify(bundle);
  assert.ok(!bundleJson.includes(stranger.id));
  assert.ok(!bundleJson.includes(stranger.title));

  const partition = partitionDocsByOrigin(allDocs);
  assert.equal(partition.presetDocs.length, 4);
  assert.equal(partition.otherDocs.length, 1);
  assert.equal(partition.otherDocs[0].id, stranger.id);

  // 陌生资料追加到既有学习本时：预制产物清单与预览不受影响，仍只引用原创演示资料
  const wsBefore = applyPresetDemoBundle(createDefaultWorkspace(NOW), docs, chunks, NOW);
  const wsAfterImport = {
    ...wsBefore,
    checkedDocIds: [...wsBefore.checkedDocIds, stranger.id],
  };
  assert.equal(wsAfterImport.preset.sourceDocIds.length, 4);
  assert.ok(wsAfterImport.artifacts.every((item) => item.provenance === 'preset'));
  assert.ok(wsAfterImport.artifacts.every((item) => !item.sourceTitles.includes(stranger.title)));
  assert.deepEqual(partitionDocsByOrigin([...docs, stranger]).otherDocs.map((d) => d.id), [stranger.id]);
});

test('R7-6 无凭据降级、启动时间与匿名洪泛限流（本机回环）', async () => {
  const server = await startServer({ XUNYE_RATE_LIMIT_PER_MIN: '3' });
  try {
    assert.ok(server.readyMs >= 0 && server.readyMs < 5000, `服务启动过慢：${server.readyMs}ms`);
    const statusRes = await fetch(`${server.baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.connected, false);
    assert.equal(status.textAvailable, false);
    assert.equal(status.audioAvailable, false);
    assert.equal(typeof status.budgetRemaining, 'number');
    assert.equal(typeof status.sessionBudgetRemaining, 'number');
    assert.equal(typeof status.sessionBudget, 'number');
    const setCookie = statusRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /xunye_sid=[a-f0-9]{32}/);
    assert.match(setCookie, /HttpOnly/i);

    for (const endpoint of ['/api/chat', '/api/chat/stream', '/api/audio/synthesize']) {
      const res = await fetch(`${server.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好', messages: [{ role: 'user', content: '你好' }] }),
      });
      assert.equal(res.status, 503, `${endpoint} 应诚实返回 503`);
      const data = await res.json();
      assert.equal(data.error, 'not_connected');
    }
    // 同一匿名来源继续发请求：超过每分钟限流后明确 429，不进入任何上游
    const limited = await fetch(`${server.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatPayload()),
    });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error, 'rate_limited');
  } finally {
    await server.stop();
  }
});

test('R7-6 单会话预算与匿名 cookie 会话互不串账，日志不泄露提示词或凭据', async () => {
  const mock = await startMockUpstream();
  const server = await startServer({
    XUNYE_LLM_API_KEY: 'test-key-secret-r76',
    XUNYE_LLM_BASE_URL: mock.url,
    XUNYE_LLM_MODEL: 'test-model',
    XUNYE_ALLOW_SESSION_KEY: '1',
    XUNYE_SESSION_BUDGET: '2',
    XUNYE_DAILY_BUDGET: '10',
    XUNYE_RATE_LIMIT_PER_MIN: '100',
  });
  try {
    const post = (sessionKey, text) =>
      fetch(`${server.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionKey ? { 'x-xunye-session-key': sessionKey } : {}),
        },
        body: JSON.stringify(chatPayload(text)),
      });
    assert.equal((await post('alpha-session-key-0001', '匿名流量日志泄露测试文本一')).status, 200);
    assert.equal((await post('alpha-session-key-0001', '匿名流量日志泄露测试文本二')).status, 200);
    const third = await post('alpha-session-key-0001', '第三次应被会话预算拒绝');
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error, 'session_budget_exceeded');
    assert.equal((await post('beta-session-key-0002', '另一会话仍可用')).status, 200);

    const statusA = await (
      await fetch(`${server.baseUrl}/api/status`, {
        headers: { 'x-xunye-session-key': 'alpha-session-key-0001' },
      })
    ).json();
    const statusB = await (
      await fetch(`${server.baseUrl}/api/status`, {
        headers: { 'x-xunye-session-key': 'beta-session-key-0002' },
      })
    ).json();
    assert.equal(statusA.sessionBudget, 2);
    assert.equal(statusA.sessionBudgetRemaining, 0);
    assert.equal(statusB.sessionBudgetRemaining, 1);
    assert.equal(statusA.budgetRemaining, 7);
    assert.equal(mock.requests.length, 3);

    // 匿名 cookie 会话：未携带会话键也按独立会话计数
    const anon = await startServer({
      XUNYE_LLM_API_KEY: 'test-key-secret-r76',
      XUNYE_LLM_BASE_URL: mock.url,
      XUNYE_LLM_MODEL: 'test-model',
      XUNYE_SESSION_BUDGET: '1',
      XUNYE_DAILY_BUDGET: '10',
      XUNYE_RATE_LIMIT_PER_MIN: '100',
    });
    try {
      const first = await fetch(`${anon.baseUrl}/api/status`);
      const cookie = (first.headers.get('set-cookie') || '').split(';')[0];
      assert.match(cookie, /^xunye_sid=[a-f0-9]{32}$/);
      const sendAnon = (cookieHeader) =>
        fetch(`${anon.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
          body: JSON.stringify(chatPayload('匿名会话预算测试')),
        });
      assert.equal((await sendAnon(cookie)).status, 200);
      const blocked = await sendAnon(cookie);
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error, 'session_budget_exceeded');
      const fresh = await fetch(`${anon.baseUrl}/api/status`);
      const freshCookie = (fresh.headers.get('set-cookie') || '').split(';')[0];
      assert.notEqual(freshCookie, cookie);
      assert.equal((await sendAnon(freshCookie)).status, 200);
      const anonStatus = await (await fetch(`${anon.baseUrl}/api/status`, { headers: { Cookie: freshCookie } })).json();
      assert.equal(anonStatus.sessionBudgetRemaining, 0);
    } finally {
      await anon.stop();
    }

    const logs = server.stdout();
    assert.ok(!logs.includes('匿名流量日志泄露测试文本'));
    assert.ok(!logs.includes('alpha-session-key-0001'));
    assert.ok(!logs.includes('test-key-secret-r76'));
  } finally {
    await server.stop();
    await mock.close();
  }
});

test('R7-6 请求体上限 128KB：超限返回 413 且不触达上游', async () => {
  const mock = await startMockUpstream();
  const server = await startServer({
    XUNYE_LLM_API_KEY: 'test-key',
    XUNYE_LLM_BASE_URL: mock.url,
    XUNYE_LLM_MODEL: 'test-model',
    XUNYE_AUDIO_API_KEY: 'test-audio-key',
    XUNYE_AUDIO_BASE_URL: mock.url,
    XUNYE_AUDIO_MODEL: 'test-audio-model',
    XUNYE_RATE_LIMIT_PER_MIN: '100',
    XUNYE_SESSION_BUDGET: '20',
    XUNYE_DAILY_BUDGET: '20',
  });
  try {
    const huge = { model: 'test-model', messages: [{ role: 'user', content: 'x'.repeat(132 * 1024) }] };
    for (const endpoint of ['/api/chat', '/api/chat/stream', '/api/audio/synthesize']) {
      const res = await fetch(`${server.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(endpoint === '/api/audio/synthesize' ? { model: 'test-model', text: huge.messages[0].content } : huge),
      });
      assert.equal(res.status, 413, `${endpoint} 超限应 413`);
      assert.equal((await res.json()).error, 'payload_too_large');
    }
    assert.equal(mock.requests.length, 0);
  } finally {
    await server.stop();
    await mock.close();
  }
});

test('R7-6 首次打开界面入口与预制分离静态守卫', async () => {
  const switcher = await fs.readFile(path.join(ROOT, 'src/components/NotebookSwitcher.tsx'), 'utf8');
  const left = await fs.readFile(path.join(ROOT, 'src/components/LeftPanel.tsx'), 'utf8');
  const right = await fs.readFile(path.join(ROOT, 'src/components/RightPanel.tsx'), 'utf8');
  const contextSrc = await fs.readFile(path.join(ROOT, 'src/state/XunyeContext.tsx'), 'utf8');
  const topbar = await fs.readFile(path.join(ROOT, 'src/components/TopBar.tsx'), 'utf8');
  const qaTab = await fs.readFile(path.join(ROOT, 'src/components/tabs/QaTab.tsx'), 'utf8');
  const css = await fs.readFile(path.join(ROOT, 'src/styles/app.css'), 'utf8');
  const server = await fs.readFile(SERVER_ENTRY, 'utf8');

  assert.ok(switcher.includes('新建干净示例本'));
  assert.ok(switcher.includes('data-create-demo-notebook'));
  assert.ok(contextSrc.includes('createDemoNotebook'));
  assert.ok(contextSrc.includes('applyPresetDemoBundle'));
  const treeComponent = await fs.readFile(path.join(ROOT,'src/components/SourceTree.tsx'),'utf8');
  assert.ok(left.includes('<SourceTree'));
  assert.ok(treeComponent.includes('data-doc-group="preset"'));
  assert.ok(treeComponent.includes('data-doc-group="other"'));
  assert.ok(right.includes('data-artifact-group="preset"'));
  assert.ok(right.includes('data-preset-gap="qa"'));
  assert.ok(right.includes('data-preset-gap="audio"'));
  assert.ok(topbar.includes('本会话剩余额度'));
  assert.ok(qaTab.includes('data-qa-offline="true"') && qaTab.includes("turn.notice === 'not_connected'"));
  assert.ok(qaTab.includes('AI 暂时没连上，先看原文里最相关的几句') && topbar.includes('AI 暂时没连上'));
  assert.ok(server.includes('MAX_BODY_BYTES = 128 * 1024'));
  assert.ok(server.includes('SESSION_BUDGET'));
  assert.ok(server.includes('session_budget_exceeded'));

  const start = css.indexOf('/* ============ R7-6 首次打开');
  assert.ok(start > 0, '缺少 R7-6 CSS 区块');
  const block = css.slice(start);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), 'R7-6 样式禁止硬编码颜色');
  assert.ok(!/linear-gradient|radial-gradient|backdrop-filter/i.test(block));
  assert.ok(!/font-size\s*:\s*(?:[0-9]|1[01])(?:\.\d+)?px/.test(block));
  const radii = [...block.matchAll(/border-radius\s*:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(radii.every((value) => value <= 10));
});

import { isFirstVisit, shouldStartTour, takeInviteCode, redeemInvite } from '../src/lib/publicReady.ts';

test('公测 仅全新浏览器自动引导，自动化、恢复学习本、已有记录和完成或跳过均不重弹', () => {
  const ws = createDefaultWorkspace();
  assert.equal(isFirstVisit(ws, true, true, 1), true);
  for (const args of [[false,true,1],[true,false,1],[true,true,2]]) {
    assert.equal(isFirstVisit(ws, ...args), false);
  }
  for (const data of [{notes:[{}]}, {qaDraft:'草稿'}, {cards:[{}]}, {qaTurns:[{}]}, {seededAt:1}]) {
    assert.equal(isFirstVisit({...ws,...data},true,true,1),false);
  }
  const browser = { webdriver: false, userAgent: 'Mozilla/5.0 Chrome/159.0' };
  assert.equal(shouldStartTour(true, browser, null), true);
  assert.equal(shouldStartTour(true, { ...browser, userAgent: 'Mozilla/5.0 HeadlessChrome/159.0' }, null), false);
  assert.equal(shouldStartTour(true, { ...browser, webdriver: true }, null), false);
  assert.equal(shouldStartTour(false, browser, null), false);
  for (const marker of ['skipped','done']) assert.equal(shouldStartTour(true,browser,marker),false);
});

test('公测 链接移除所有口令，保留原历史状态、路径、其他参数与锚点，第二次不重复核销', () => {
  const state = {tab:'qa'};
  let calls = 0;
  const location = { href: 'https://local.invalid//page?keep=1&code=a%2Bb%20&code=ignored&keep=2#note' };
  const history = { state, replaceState(prev, title, href) {
    calls++;
    assert.equal(prev, state);
    location.href = href;
  }};
  assert.equal(takeInviteCode({location,history}), 'a+b');
  assert.equal(location.href, 'https://local.invalid//page?keep=1&keep=2#note');
  assert.equal(takeInviteCode({location,history}), '');
  assert.equal(calls, 1);
});

test('公测 核销仅发同源 POST，区分错误、限速和离线', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url,'/api/access');
    assert.equal(init.method,'POST');
    assert.equal(init.referrerPolicy,'no-referrer');
    assert.equal(init.credentials,'same-origin');
    assert.equal(init.redirect,'error');
    assert.deepEqual(JSON.parse(init.body), {code:'test-invite'});
    return Response.json({accessGranted:true});
  });
  assert.equal(await redeemInvite('test-invite'),'granted');
  fetch.mock.mockImplementation(async () => new Response('',{status:403}));
  assert.equal(await redeemInvite('x'),'invalid');
  fetch.mock.mockImplementation(async () => new Response('',{status:403,headers:{'Retry-After':'9'}}));
  assert.equal(await redeemInvite('x'),'limited');
  fetch.mock.mockImplementation(async () => { throw new Error('offline'); });
  assert.equal(await redeemInvite('x'),'unavailable');
});
