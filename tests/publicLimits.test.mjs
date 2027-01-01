// 全部请求只到本机服务的临时端口。使用合成会话、文档和文档示例网段，不访问真实模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { buildOutgoingPlan, sendAfterConsent } from '../src/lib/qaOutgoing.ts';
import { buildLocalAnswer } from '../src/lib/qaModes.ts';

const host = '127.0.0.1';
const normal = { messages: [{ role: 'user', content: '限流试验专用资料' }] };
async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function setup(t, config = {}) {
  let calls = 0;
  const mock = http.createServer(async (req, res) => {
    for await (const _ of req) { /* 仅读完合成请求，绝不回显 */ }
    calls++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '限流桩答复' } }] }));
  });
  const mockPort = await listen(mock);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://' + host + ':' + port;
  // V2.7 有可信代理时，未登录状态禁用生成。用真实邀请会话检验同一套限流规则。
  const protectedProxy = Number(config.XUNYE_TRUSTED_PROXY_HOPS) > 0;
  let grant = '';
  const child = spawn(process.execPath, ['server/index.mjs'], {
    env: {
      HOST: host, PORT: String(port), XUNYE_LLM_MODEL: 'test-model', XUNYE_LLM_API_KEY: 'synthetic',
      XUNYE_LLM_BASE_URL: 'http://' + host + ':' + mockPort,
      ...(protectedProxy ? { XUNYE_INVITE_CODES: 'local-probe' } : {}),
      ...config,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let leaked = false;
  const detect = data => {
    if (/192\.0\.2\.|198\.51\.100\.|2001:db8|限流试验专用资料|限流桩答复|xunye_sid|synthetic/i.test(data.toString())) leaked = true;
  };
  child.stdout.on('data', detect);
  child.stderr.on('data', detect);
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    mock.closeAllConnections();
    await new Promise(resolve => mock.close(resolve));
    assert.equal(leaked, false, '来源、请求、答复或会话标识进入了日志');
  });
  for (let n = 0; n < 80; n++) {
    if (child.exitCode !== null) throw new Error('服务提前退出');
    const res = await fetch(base + '/api/status', { signal: AbortSignal.timeout(750) }).catch(() => null);
    if (res?.ok) {
      const status = await res.json();
      if (protectedProxy) {
        assert.equal(status.connected,false);
        const response=await fetch(base+'/api/access',{method:'POST',
          headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:'local-probe'})});
        assert.equal(response.status,200);
        grant=response.headers.get('set-cookie').split(';')[0];
        const approved=await fetch(base+'/api/status',{headers:{Cookie:grant}});
        assert.ok((await approved.json()).connected);
        break;
      }
      if(status.connected)break;
    }
    if (n === 79) throw new Error('服务启动超时');
    await delay(50);
  }
  async function send(session, forwarded, body = normal, route = '/api/chat', headers = {}) {
    return fetch(base + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Origin: base,
        ...(session || grant ? { Cookie: [grant,session ? 'xunye_sid=' + session.toString(16).padStart(32, '0') : ''].filter(Boolean).join('; ') } : {}),
        ...(forwarded == null ? {} : { 'X-Forwarded-For': forwarded }), ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
  }
  return { send, calls: () => calls };
}

async function limited(response, scope) {
  assert.equal(response.status, 429);
  const data = await response.json();
  assert.equal(data.error, 'rate_limited');
  assert.equal(data.rateScope, scope);
  assert.ok(Number.isInteger(data.retryAfterSec) && data.retryAfterSec > 0 && data.retryAfterSec <= 60);
  assert.equal(response.headers.get('retry-after'), String(data.retryAfterSec));
}

test('P0 默认不信任转发头，换会话仍共用来源上限，三条生成路径共用限流', async t => {
  const { send, calls } = await setup(t, { XUNYE_IP_RATE_LIMIT_PER_MIN: '2' });
  assert.equal((await send(1, '192.0.2.1')).status, 200);
  assert.equal((await send(2, '192.0.2.2')).status, 200);
  await limited(await send(3, '192.0.2.3', normal, '/api/chat/stream'), 'source');
  await limited(await send(4, '192.0.2.4', normal, '/api/audio/synthesize'), 'source');
  assert.equal(calls(), 2);
});

test('P0 单会话限流不会消耗其他会话的份额，共用出口默认有五倍容量', async t => {
  const { send, calls } = await setup(t, { XUNYE_RATE_LIMIT_PER_MIN: '1' });
  assert.equal((await send(1)).status, 200);
  await limited(await send(1), 'session');
  for (let n = 2; n <= 5; n++) assert.equal((await send(n)).status, 200);
  await limited(await send(6), 'source');
  assert.equal(calls(), 5);
});

test('P0 一层可信代理取最右项，改左侧不换桶，不同来源独立，同一会话跨地址仍限流', async t => {
  const { send } = await setup(t, {
    XUNYE_TRUSTED_PROXY_HOPS: '1', XUNYE_RATE_LIMIT_PER_MIN: '1', XUNYE_IP_RATE_LIMIT_PER_MIN: '1',
  });
  assert.equal((await send(1, '192.0.2.5, 198.51.100.1:4123')).status, 200);
  await limited(await send(2, '192.0.2.99, 198.51.100.1'), 'source');
  await limited(await send(1, '198.51.100.2'), 'session');
  assert.equal((await send(2, '198.51.100.2')).status, 200);
  await limited(await send(3, '::ffff:198.51.100.2'), 'source');
  await limited(await send(4, '[::ffff:c633:6402]:8443'), 'source');
});

test('P0 多层按右数取值，空项、非法地址、非法端口、链路不够时退回连接地址', async t => {
  const { send } = await setup(t, { XUNYE_TRUSTED_PROXY_HOPS: '2', XUNYE_IP_RATE_LIMIT_PER_MIN: '1' });
  assert.equal((await send(1, '192.0.2.10, 198.51.100.8, 192.0.2.7')).status, 200);
  await limited(await send(2, '198.51.100.8, 192.0.2.9'), 'source');
  assert.equal((await send(3, '198.51.100.9, 192.0.2.9')).status, 200);
  assert.equal((await send(4)).status, 200);
  for (const value of ['198.51.100.5', 'bad, 192.0.2.7', '198.51.100.5, , 192.0.2.7',
    '192.0.2.3:89000, 192.0.2.7', '2001:db8::1%bad, 192.0.2.7']) {
    await limited(await send(5, value), 'source');
  }
});

test('P0 IPv6 压缩、展开、带端口和同一 /64 下的不同临时地址共用来源额度', async t => {
  const { send } = await setup(t, { XUNYE_TRUSTED_PROXY_HOPS: '1', XUNYE_IP_RATE_LIMIT_PER_MIN: '1' });
  assert.equal((await send(1, '[2001:db8:5:7::1]:443')).status, 200);
  await limited(await send(2, '2001:0DB8:0005:0007:1234:abcd:0000:0002'), 'source');
  assert.equal((await send(3, '2001:db8:5:8::1')).status, 200);
  assert.equal((await send(4, '2001:db8::2')).status, 200);
  await limited(await send(5, '2001:0db8:0:0:0:0:0:3'), 'source');
});

test('P0 非法代理配置保持不信任转发头，跨源拒绝不得占用限流名额', async t => {
  const { send } = await setup(t, { XUNYE_TRUSTED_PROXY_HOPS: '-1', XUNYE_IP_RATE_LIMIT_PER_MIN: '1' });
  const denied = await send(1, '198.51.100.4', normal, '/api/chat', { Origin: 'https://other.invalid' });
  assert.equal(denied.status, 403);
  assert.equal((await send(1, '198.51.100.4')).status, 200);
  await limited(await send(2, '198.51.100.5'), 'source');
});

test('P0 站点与会话预算各自提示，限额恢复时间同时进响应头与新客户端响应体', async t => {
  const { send, calls } = await setup(t, { XUNYE_DAILY_BUDGET: '2', XUNYE_SESSION_BUDGET: '1' });
  assert.equal((await send(1)).status, 200);
  for (const [id, error] of [[1, 'session_budget_exceeded'], [2, 'budget_exceeded']]) {
    if (id === 2) assert.equal((await send(id)).status, 200);
    const res = await send(id, null, normal, '/api/chat/stream', { 'X-Xunye-Quota-Details': '1' });
    assert.equal(res.status, 429);
    const quota = await res.json();
    assert.equal(quota.error, error);
    assert.ok(quota.retryAfterSec > 0 && quota.retryAfterSec <= 86400);
    assert.equal(res.headers.get('retry-after'), String(quota.retryAfterSec));
  }
  const legacy = await send(3);
  assert.deepEqual(await legacy.json(), { error: 'budget_exceeded' });
  assert.ok(Number(legacy.headers.get('retry-after')) > 0);
  assert.equal(calls(), 2);
});

test('P0 额度触发的本地简答不暗示生成服务已断开', () => {
  const text = '要约邀请是希望对方发出要约的表示。';
  const answer = buildLocalAnswer('brief', '要约邀请是什么？', [
    { index: 1, docId: 'd', docTitle: '讲义', text, heading: '要约邀请', chunkId: 'c' },
  ]);
  assert.equal(answer.lines[0].text, text);
  assert.match(answer.note, /不一定直接回答问题/);
  assert.doesNotMatch(answer.note, /未连接生成服务/);
});

function plan(text, patch = {}) {
  return buildOutgoingPlan({
    requestId: 'request-id-example', model: 'test-model', mode: 'brief',
    originalQuestion: '这是测试', sendQuestion: '这是测试', hits: [],
    checkedDocs: [{ id: 'x', title: '讲义', type: 'txt', readerText: text, revisionNo: 1 }],
    includeWholeBook: true, ...patch,
  });
}

test('P0 3.3 万字整本被前端阻止，计入提问、清单与系统提示后恰好 30000 可以发，多一个不可发', async () => {
  const whole = plan('例'.repeat(33000));
  assert.ok(whole.bytes < 120000);
  assert.equal(whole.tooLarge, true);
  assert.equal(whole.contentChars, whole.payload.reduce((n, msg) => n + msg.content.length, 0));
  assert.equal(whole.excessChars, whole.contentChars - 30000);
  const cap = 30000 - plan('').payload.reduce((n, msg) => n + msg.content.length, 0);
  const exact = plan('例'.repeat(cap));
  assert.equal(exact.contentChars, 30000);
  assert.equal(exact.tooLarge, false);
  assert.equal(plan('例'.repeat(cap + 1)).excessChars, 1);
  assert.equal(plan('例'.repeat(cap + 1)).tooLarge, true);
  const outline = plan('例'.repeat(20000), { kind: 'outline', systemPrompt: 'a'.repeat(10100) });
  assert.ok(outline.tooLarge && outline.excessChars > 0);
  const outcome = await sendAfterConsent({ requestConsent: async () => whole, signal: new AbortController().signal,
    send: async () => assert.fail('不应提交超限请求') });
  assert.equal(outcome.status, 'cancelled');
});

test('P0 字节数包含请求号、模型名和 JSON 转义，超过 120000 字节时即使字符数充足也不能发', () => {
  const large = plan('\u0001'.repeat(21000));
  const wire = JSON.stringify({ requestId: 'request-id-example', model: 'test-model', messages: large.payload });
  assert.equal(large.bytes, Buffer.byteLength(wire));
  assert.ok(large.contentChars < 30000 && large.tooLarge);
  assert.equal(large.excessBytes, Buffer.byteLength(wire) - 120000);
  const budget = 120000 - plan('').bytes;
  const boundary = '\u0001'.repeat(Math.floor(budget / 6)) + 'a'.repeat(budget % 6);
  const exact = plan(boundary);
  assert.equal(exact.bytes, 120000);
  assert.equal(exact.excessBytes, 0);
  assert.equal(exact.tooLarge, false);
  const over = plan(boundary + 'a');
  assert.equal(over.excessBytes, 1);
  assert.equal(over.tooLarge, true);
});

test('P0 服务端两个文本入口同限 120000 字节及 30000 字符，边界内可用，超限不触达桩', async t => {
  const { send, calls } = await setup(t);
  const small = JSON.stringify(normal);
  const bytes = small + ' '.repeat(120000 - Buffer.byteLength(small));
  const exact = { messages: [{ role: 'system', content: 'a'.repeat(200) }, { role: 'user', content: '例'.repeat(29800) }] };
  for (const route of ['/api/chat', '/api/chat/stream']) {
    const post = body => send(1, null, body, route);
    for (const allowed of [exact, bytes]) {
      const res = await post(allowed);
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.equal((await post(bytes + ' ')).status, 413);
    assert.equal((await post({ messages: [...exact.messages, { role: 'user', content: 'a' }] })).status, 400);
  }
  assert.equal(calls(), 4);
});
