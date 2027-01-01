// 纯字符串验证冒烟 URL 守卫：不发起任何网络请求
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequestUrl, createRequestGuard } from '../scripts/smoke-test.mjs';

test('URL 守卫：本机回环地址通过且不记违规', () => {
  const guard = createRequestGuard();
  const localUrls = [
    'http://127.0.0.1:4173/',
    'http://localhost:8787/api/status',
    'http://[::1]:5173/',
    'http://127.0.0.2:80/assets/index.js',
    'ws://127.0.0.1:5173/socket',
  ];
  for (const raw of localUrls) {
    const verdict = guard.check(raw);
    assert.equal(verdict.allowed, true, raw);
    assert.equal(verdict.reason, 'local', raw);
  }
  assert.equal(guard.violations.length, 0);
});

test('URL 守卫：非本机地址能被记为违规', () => {
  const guard = createRequestGuard();
  const remoteUrls = [
    'https://example.com/a.js',
    'http://10.0.0.8:8787/api/chat',
    'http://127.0.0.1.evil.test/',
    'ws://example.org/socket',
  ];
  for (const raw of remoteUrls) {
    const verdict = guard.check(raw);
    assert.equal(verdict.allowed, false, raw);
    assert.equal(verdict.reason, 'non_local', raw);
  }
  assert.equal(guard.violations.length, remoteUrls.length);
  assert.deepEqual(
    guard.violations.map((item) => item.url),
    remoteUrls,
  );
});

test('URL 守卫：无效输入不会静默放过', () => {
  const guard = createRequestGuard();
  const invalidInputs = ['', '   ', 'not a url', 'http://', 'javascript:alert(1)', 'ftp://127.0.0.1/file', null];
  for (const raw of invalidInputs) {
    const verdict = guard.check(raw);
    assert.equal(verdict.allowed, false, String(raw));
    assert.equal(verdict.reason, 'invalid', String(raw));
  }
  assert.equal(guard.violations.length, invalidInputs.length);
  assert.equal(classifyRequestUrl('http://127.0.0.1:4173/').allowed, true);
});
