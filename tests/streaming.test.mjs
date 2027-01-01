// R3-4 同源文本流纯逻辑测试：用本地隔离流覆盖分片、乱序、断线、超时、取消后迟到与半帧丢弃
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ChatStreamAccumulator,
  SseFrameParser,
  consumeChatStream,
} from '../src/lib/chatStream.ts';

const encoder = new TextEncoder();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sseFrame(payload) {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function normalizeChunks(chunks) {
  return chunks.map((chunk) => {
    if (chunk && chunk.__throw) return chunk;
    if (chunk && chunk.__delay) return chunk;
    return typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
  });
}

function makeReader(rawChunks) {
  const chunks = normalizeChunks(rawChunks);
  let index = 0;
  let cancelled = false;
  return {
    get cancelCount() {
      return cancelled ? 1 : 0;
    },
    async read() {
      if (index >= chunks.length) return { done: true };
      const chunk = chunks[index++];
      if (chunk && chunk.__delay) {
        await sleep(chunk.__delay);
        return this.read();
      }
      if (chunk && chunk.__throw) throw chunk.__throw;
      return { done: false, value: chunk };
    },
    cancel() {
      cancelled = true;
    },
  };
}

test('R3-4 分片：字节级切块与中文多字节被拆开，仍按空行重组完整增量与结束事件', async () => {
  const full =
    sseFrame({ type: 'delta', seq: 1, text: '命中率复核：' }) +
    sseFrame({ type: 'delta', seq: 2, text: '分母为 0 时条件未定义。' }) +
    sseFrame({ type: 'done', seq: 3, model: 'local-mock-model' }) +
    'data: [DONE]\n\n';
  const bytes = encoder.encode(full);
  // 每 2 字节切一刀：把中文 UTF-8 与 JSON 帧都拆到多个分片里
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 2) chunks.push(bytes.slice(i, i + 2));
  const progress = [];
  const outcome = await consumeChatStream(makeReader(chunks), {
    onDelta: (text) => progress.push(text),
  });
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, '命中率复核：分母为 0 时条件未定义。');
  assert.equal(outcome.model, 'local-mock-model');
  assert.ok(progress.length >= 1);
  assert.equal(progress[progress.length - 1], outcome.text);
});

test('R3-4 乱序：按 seq 重排后应用，重复/过期序号忽略，缺号不误判完成', async () => {
  const frame = (payload) => encoder.encode(sseFrame(payload));
  const ordered = makeReader([
    frame({ type: 'delta', seq: 2, text: '后半段' }),
    frame({ type: 'delta', seq: 1, text: '前半段' }),
    frame({ type: 'delta', seq: 1, text: '前半段' }),
    frame({ type: 'done', seq: 3, model: 'local-mock-model' }),
    encoder.encode('data: [DONE]\n\n'),
  ]);
  const outcome = await consumeChatStream(ordered);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.text, '前半段后半段');
  assert.equal(outcome.model, 'local-mock-model');

  // 缺号：直接来 seq 2 后断流，不能把缓冲内容当完成
  const missing = makeReader([
    frame({ type: 'delta', seq: 2, text: '孤立分片' }),
    frame({ type: 'done', seq: 3 }),
  ]);
  const broken = await consumeChatStream(missing);
  assert.equal(broken.status, 'interrupted');
  assert.equal(broken.code, 'stream_incomplete');
  assert.equal(broken.text, '');
});

test('R3-4 断线：自然结束缺 done 或读取抛错均保留已核部分并标中断，不伪造完成', async () => {
  const frame = (payload) => encoder.encode(sseFrame(payload));
  const ended = await consumeChatStream(
    makeReader([frame({ type: 'delta', seq: 1, text: '已核开头' })]),
  );
  assert.equal(ended.status, 'interrupted');
  assert.equal(ended.text, '已核开头');
  assert.equal(ended.code, 'stream_incomplete');

  const thrown = await consumeChatStream(
    makeReader([
      frame({ type: 'delta', seq: 1, text: '已核一半' }),
      { __throw: new TypeError('socket reset') },
    ]),
  );
  assert.equal(thrown.status, 'interrupted');
  assert.equal(thrown.text, '已核一半');
  assert.equal(thrown.code, 'stream_disconnected');

  // 半帧：没有空行收尾的数据不能当正文
  const half = await consumeChatStream(
    makeReader([encoder.encode('data: {"type":"delta","seq":1,"text":"半截')]),
  );
  assert.equal(half.status, 'interrupted');
  assert.equal(half.text, '');
  assert.equal(half.code, 'stream_incomplete');
});

test('R3-4 超时：服务端 timeout 错误事件保留已核部分且不产生完成态', async () => {
  const frame = (payload) => encoder.encode(sseFrame(payload));
  const outcome = await consumeChatStream(
    makeReader([
      frame({ type: 'delta', seq: 1, text: '超时前已核部分' }),
      frame({ type: 'error', seq: 2, code: 'timeout' }),
    ]),
  );
  assert.equal(outcome.status, 'interrupted');
  assert.equal(outcome.text, '超时前已核部分');
  assert.equal(outcome.code, 'timeout');
  assert.equal(outcome.status === 'completed', false);
});

test('R3-4 取消后迟到：中止立即返回已核部分，迟到分片与结束帧均不再应用', async () => {
  const frame = (payload) => encoder.encode(sseFrame(payload));
  const first = frame({ type: 'delta', seq: 1, text: '已核开头' });
  let releaseLate = null;
  let readCalls = 0;
  let cancelCalls = 0;
  const reader = {
    async read() {
      readCalls += 1;
      if (readCalls === 1) return { done: false, value: first };
      return await new Promise((resolve) => {
        releaseLate = () =>
          resolve({
            done: false,
            value: frame({ type: 'delta', seq: 2, text: '取消后迟到内容' }),
          });
      });
    },
    cancel() {
      cancelCalls += 1;
    },
  };
  const controller = new AbortController();
  let markFirst;
  const firstSeen = new Promise((resolve) => {
    markFirst = resolve;
  });
  const running = consumeChatStream(reader, {
    signal: controller.signal,
    onDelta: (text) => {
      if (text === '已核开头') markFirst();
    },
  });
  await firstSeen;
  controller.abort();
  const outcome = await running;
  assert.equal(outcome.status, 'aborted');
  assert.equal(outcome.text, '已核开头');
  assert.equal(outcome.code, 'aborted');
  assert.ok(cancelCalls >= 1);
  // 模拟底层忽略取消、迟到才返回分片：结果不得被污染
  if (releaseLate) releaseLate();
  await sleep(10);
  assert.equal(outcome.text, '已核开头');
  assert.ok(!outcome.text.includes('取消后迟到'));

  // 累加器本身在 closed 后也拒绝迟到事件
  const acc = new ChatStreamAccumulator();
  acc.push({ type: 'delta', seq: 1, text: '已核' });
  acc.abort();
  const late = acc.push({ type: 'delta', seq: 2, text: '迟到' });
  assert.equal(late.applied, false);
  assert.equal(acc.text, '已核');
  assert.equal(acc.finish().completed, false);
});

test('R3-4 分帧器：错误帧转成 error 事件，[DONE] 结束，注释与非 data 行忽略', () => {
  const events = [];
  const parser = new SseFrameParser((event) => events.push(event));
  parser.push(': keep-alive\n\nevent: message\n');
  parser.push('data: {"type":"delta","seq":1,"text":"正常"}\n\n');
  parser.push('data: {bad json}\n\n');
  parser.push('data: [DONE]\n\n');
  parser.end();
  assert.deepEqual(events, [
    { type: 'delta', seq: 1, text: '正常' },
    { type: 'error', code: 'bad_frame' },
    { type: 'done' },
  ]);
});
