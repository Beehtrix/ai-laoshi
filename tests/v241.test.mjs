// V2.4.1：登录有效期、解析线程加载失败、题图编解码。真浏览器场景在 scripts/v25-smoke.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { photoBytes, photoUrl } from '../src/lib/photoStore.ts';
import { XunyeWorkerClient } from '../src/worker/client.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('V241-01 口令登录管 30 天', async t => {
  const probe = http.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { HOST: '127.0.0.1', PORT: String(port), XUNYE_LLM_API_KEY: 'fake-key', XUNYE_INVITE_CODES: 'shared-code' } });
  t.after(() => child.kill());
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; ; i++) { try { await fetch(base + '/api/status'); break; } catch { assert.ok(i < 100); await new Promise(r => setTimeout(r, 30)); } }
  const res = await fetch(base + '/api/access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'shared-code' }) });
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /Max-Age=2592000/);
  const until = Number(cookie.match(/\.(\d{13})\./)?.[1]);
  assert.ok(Math.abs(until - Date.now() - 30 * 86400e3) < 10_000, '签名里的到期时间也要改');
});

test('V241-02 解析线程没加载出来时，先发和后发的请求都会报错，不会一直等', async t => {
  let worker; const old = globalThis.Worker;
  globalThis.Worker = class { constructor() { worker = this; } postMessage() {} terminate() {} };
  t.after(() => { globalThis.Worker = old; });
  const boundary = { notebookId: 'nb', version: 1, jobId: 'j' };
  const before = new XunyeWorkerClient(), waiting = before.indexRemoveNotebook(boundary);
  worker.onerror(); await assert.rejects(waiting);
  const after = new XunyeWorkerClient(); worker.onerror();
  globalThis.Worker = class { constructor() { throw new DOMException('blocked','SecurityError'); } };
  const blocked = new XunyeWorkerClient();
  await assert.rejects(blocked.indexRemoveNotebook(boundary));
  blocked.terminate();
  const slow = new Promise(r => setTimeout(r, 500, '一直等'));
  assert.notEqual(await Promise.race([after.indexRemoveNotebook(boundary).catch(() => '已报错'), slow]), '一直等');
});

test('V241-03 题图存取逐字节相同，非 JPEG 不存', () => {
  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251), url = 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64');
  assert.equal(photoUrl({ type: 'image/jpeg', bytes: photoBytes(url) }), url);
  assert.equal(photoBytes('data:image/png;base64,AAAA'), null);
});

test('V241-04 移除共享口令再启动，旧登录不能再用', async () => {
  const { serve }=await import('../scripts/v25-rig.mjs');
  const env={ XUNYE_LLM_API_KEY:'local-test-only', XUNYE_INVITE_CODES:'before' };
  const first=await serve(env);
  let cookie;
  const access=async s=>(await (await fetch(s.base+'/api/status',{headers:{cookie}})).json()).accessGranted;
  try {
    const res=await fetch(first.base+'/api/access',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:'before'})});
    assert.equal(res.status,200);
    cookie=res.headers.get('set-cookie').split(';')[0];
    assert.equal(await access(first),true);
  } finally {await first.stop()}
  const second=await serve({...env,XUNYE_INVITE_CODES:'after'},first.port);
  try {assert.equal(await access(second),false)} finally {await second.stop()}
});
