// R7-1 独立发现与研究区：本地合成夹具测试，不联网、不读取仓外材料、不执行任何实际抓取
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let discoveryPromise;
async function D() {
  discoveryPromise ??= import('../src/lib/discovery.ts');
  return discoveryPromise;
}

function fixtureOf(fixtures, predicate) {
  const found = fixtures.find(predicate);
  assert.ok(found, '缺少对应的本地合成夹具');
  return found;
}

test('R7-1 本地合成夹具：候选完整展示出处、日期、论点、反例、可访问性且不含外网地址', async () => {
  const mod = await D();
  const fixtures = mod.getDiscoveryFixtures();
  assert.ok(fixtures.length >= 5, '至少覆盖网页快照、授权音频与三类失败/受限场景');
  assert.equal(mod.DISCOVERY_FIXTURE_SCHEME, 'local-fixture://');
  const statuses = new Set(fixtures.map((item) => item.accessibility.status));
  for (const status of ['full_text', 'restricted', 'link_failed', 'missing_subtitles']) {
    assert.ok(statuses.has(status), `夹具应覆盖可访问性状态：${status}`);
  }
  for (const item of fixtures) {
    assert.equal(item.fixture, true, '夹具必须显式标记为本地合成夹具');
    assert.ok(item.sourceName.trim(), '候选缺出处');
    assert.ok(Number.isFinite(item.publishedAt) && item.publishedAt > 0, '候选缺发布日期');
    assert.ok(Number.isFinite(item.capturedAt) && item.capturedAt > 0, '候选缺抓取时间');
    assert.ok(item.thesis.trim(), '候选缺论点');
    assert.ok(item.counterexample.trim(), '候选缺反例');
    assert.ok(item.accessibility.label.trim(), '候选缺可访问性说明');
    assert.ok(item.sourceUrl.startsWith('local-fixture://'), '夹具地址必须使用本地协议');
  }
  const json = JSON.stringify(fixtures);
  assert.doesNotMatch(json, /https?:\/\//, '夹具中不得出现任何真实外网地址');
});

test('R7-1 问答准入：未读全文或未主动勾选均不得进入学习本问答，受限候选永远不准入', async () => {
  const mod = await D();
  const fixtures = mod.getDiscoveryFixtures();
  const web = fixtureOf(fixtures, (x) => x.accessibility.status === 'full_text' && x.fullTextAvailable !== false);
  const restricted = fixtureOf(fixtures, (x) => x.accessibility.status === 'restricted');
  const progress = { checked: false };

  assert.equal(mod.canCandidateEnterQa(web, progress), false, '未读未勾不得进入');
  assert.ok(mod.candidateQaBlockers(web, progress).length >= 2);

  const readOnly = mod.markCandidateFullTextRead(mod.createEmptyDiscoveryState(), web, 1000);
  assert.equal(readOnly.progress[web.id]?.fullTextReadAt, 1000);
  assert.equal(mod.canCandidateEnterQa(web, readOnly.progress[web.id]), false, '仅读全文未勾选不得进入');

  const checkedOnly = mod.toggleCandidateChecked(mod.createEmptyDiscoveryState(), web.id, true);
  assert.equal(checkedOnly.progress[web.id]?.checked, true);
  assert.equal(mod.canCandidateEnterQa(web, checkedOnly.progress[web.id]), false, '仅勾选未读全文不得进入');

  const both = mod.markCandidateFullTextRead(checkedOnly, web, 2000);
  assert.equal(mod.canCandidateEnterQa(web, both.progress[web.id]), true, '已读全文且主动勾选才可纳入');
  assert.deepEqual(mod.candidateQaBlockers(web, both.progress[web.id]), []);

  const blockedAdmit = mod.admitCandidateToNotebook(web, { checked: true }, { notebookId: 'nb-1', now: 3000 });
  assert.equal(blockedAdmit.ok, false, '未读全文时拒绝纳入');
  assert.ok(blockedAdmit.blockers.some((text) => text.includes('全文')));
  assert.equal(blockedAdmit.doc, undefined);

  const admitted = mod.admitCandidateToNotebook(web, both.progress[web.id], { notebookId: 'nb-1', now: 3000 });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.doc.id, mod.buildDiscoveryDocId(web.id));
  assert.equal(admitted.doc.source, 'discovery');
  assert.equal(admitted.doc.readerText, web.fullText);
  assert.ok(admitted.chunks.length >= 1);
  assert.ok(admitted.chunks.every((chunk) => chunk.docId === admitted.doc.id && chunk.text.trim()));

  // 受限候选即使被强行带上读过和勾选标记，也不得进入问答
  const forced = { checked: true, fullTextReadAt: 4000 };
  assert.equal(mod.canCandidateEnterQa(restricted, forced), false);
  const restrictedAdmit = mod.admitCandidateToNotebook(restricted, forced, { notebookId: 'nb-1', now: 4000 });
  assert.equal(restrictedAdmit.ok, false);
  assert.equal(restrictedAdmit.doc, undefined);
});

test('R7-1 授权网页快照：来源、抓取时间、授权校验与版本差异', async () => {
  const mod = await D();
  const fixtures = mod.getDiscoveryFixtures();
  const web = fixtureOf(fixtures, (x) => Boolean(x.snapshot) && x.snapshot.versions.length >= 2);
  assert.equal(mod.isValidDiscoveryAuthorization(web.snapshot.authorization), true);
  assert.ok(web.snapshot.sourceName.trim());
  assert.ok(web.snapshot.capturedAt > 0);
  assert.ok(web.snapshot.versions.every((v) => v.capturedAt > 0 && v.authorization));

  const view = mod.getAuthorizedSnapshot(web);
  assert.equal(view.ok, true);
  assert.equal(view.snapshot.snapshotId, web.snapshot.snapshotId);

  const unauthorized = {
    ...web,
    snapshot: {
      ...web.snapshot,
      authorization: { ...web.snapshot.authorization, authorized: false, basis: '' },
    },
  };
  const denied = mod.getAuthorizedSnapshot(unauthorized);
  assert.equal(denied.ok, false);
  assert.equal(denied.snapshot, null, '未授权快照不得展示正文');

  const oldVersion = web.snapshot.versions[0];
  const newVersion = web.snapshot.versions[web.snapshot.versions.length - 1];
  const diff = mod.diffSnapshotVersions(oldVersion, newVersion);
  assert.equal(diff.fromVersion, oldVersion.versionNo);
  assert.equal(diff.toVersion, newVersion.versionNo);
  assert.ok(diff.summary.changed + diff.summary.added + diff.summary.removed >= 1, '版本差异不能为空');
  assert.ok(diff.entries.some((entry) => entry.kind === 'changed' || entry.kind === 'removed'));
  assert.ok(diff.entries.some((entry) => entry.kind === 'added' || entry.kind === 'changed'));
  const candidateDiff = mod.getSnapshotDiff(web);
  assert.equal(candidateDiff.ok, true);
  assert.ok(candidateDiff.diff.summary.added + candidateDiff.diff.summary.removed + candidateDiff.diff.summary.changed > 0);
});

test('R7-1 授权音频定位与合法伴随字幕：可定位真实位置，缺失或未授权字幕不伪造', async () => {
  const mod = await D();
  const fixtures = mod.getDiscoveryFixtures();
  const av = fixtureOf(fixtures, (x) => x.audio && x.subtitles && x.accessibility.status === 'full_text');
  assert.equal(mod.isValidDiscoveryAuthorization(av.audio.authorization), true);
  const subtitleStatus = mod.getSubtitleStatus(av);
  assert.equal(subtitleStatus.status, 'legal');
  assert.equal(subtitleStatus.canShow, true);
  assert.ok(subtitleStatus.cues.length >= 2);

  const position = av.audio.positions[1];
  const resolved = mod.resolveAuthorizedAudioPosition(av, position.id);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.position.id, position.id);
  assert.equal(resolved.position.startSec, position.startSec);
  assert.ok(resolved.position.endSec > resolved.position.startSec);
  assert.ok(resolved.subtitleCue, '授权音频定位应带出对应合法字幕');
  assert.ok(resolved.subtitleCue.startSec <= position.startSec + 4);
  const bySec = mod.resolveAuthorizedAudioPosition(av, (position.startSec + position.endSec) / 2);
  assert.equal(bySec.ok, true);
  assert.equal(bySec.position.id, position.id);

  const deniedAudio = {
    ...av,
    audio: { ...av.audio, authorization: { ...av.audio.authorization, authorized: false, license: '' } },
  };
  const denied = mod.resolveAuthorizedAudioPosition(deniedAudio, position.id);
  assert.equal(denied.ok, false);
  assert.equal(denied.position, null);
  assert.equal(denied.subtitleCue, null);

  const badSubtitles = {
    ...av,
    subtitles: { ...av.subtitles, authorization: { ...av.subtitles.authorization, authorized: false } },
  };
  const badStatus = mod.getSubtitleStatus(badSubtitles);
  assert.equal(badStatus.status, 'unauthorized');
  assert.equal(badStatus.canShow, false);
  assert.deepEqual(badStatus.cues, [], '未授权字幕不得泄露任何字幕文本');
  const badResolved = mod.resolveAuthorizedAudioPosition(badSubtitles, position.id);
  assert.equal(badResolved.ok, true, '音频授权仍可定位');
  assert.equal(badResolved.subtitleCue, null, '但不显示未授权字幕');

  const noSubs = fixtureOf(fixtures, (x) => x.accessibility.status === 'missing_subtitles');
  const missingStatus = mod.getSubtitleStatus(noSubs);
  assert.equal(missingStatus.status, 'missing');
  assert.equal(missingStatus.canShow, false);
  assert.deepEqual(missingStatus.cues, []);
  assert.match(missingStatus.reason, /字幕/);
  const missingResolved = mod.resolveAuthorizedAudioPosition(noSubs, noSubs.audio.positions[0].id);
  assert.equal(missingResolved.ok, true);
  assert.equal(missingResolved.subtitleCue, null);
  assert.equal(missingResolved.subtitleStatus.status, 'missing');
});

test('R7-1 受限网页、缺字幕、链接失败均给出明确恢复路径，不绕过限制', async () => {
  const mod = await D();
  const fixtures = mod.getDiscoveryFixtures();
  const restricted = fixtureOf(fixtures, (x) => x.accessibility.status === 'restricted');
  const missingSubs = fixtureOf(fixtures, (x) => x.accessibility.status === 'missing_subtitles');
  const linkFailed = fixtureOf(fixtures, (x) => x.accessibility.status === 'link_failed');

  const restrictedActions = mod.recoveryActionsFor(restricted);
  assert.ok(restrictedActions.some((a) => a.kind === 'request_authorization'));
  assert.ok(restrictedActions.length >= 2);
  assert.ok(!restrictedActions.some((a) => /绕过|破解|绕过限制/.test(`${a.label}${a.detail}`)));

  const subActions = mod.recoveryActionsFor(missingSubs);
  assert.ok(subActions.some((a) => a.kind === 'open_transcript'));
  assert.ok(subActions.every((a) => !/自动生成字幕|抓取字幕/.test(`${a.label}${a.detail}`)));

  const linkActions = mod.recoveryActionsFor(linkFailed);
  assert.ok(linkActions.some((a) => a.kind === 'retry_with_consent'));
  assert.ok(linkActions.some((a) => a.kind === 'open_snapshot' || a.kind === 'manual_import'));
});

test('R7-1 外部检索：必须先确认查询词与接收方；取消零请求；未连接时如实返回恢复路径', async () => {
  const mod = await D();
  const empty = mod.createExternalSearchRequest('   ', 100);
  assert.equal(empty.ok, false);
  assert.equal(empty.request, null);

  const created = mod.createExternalSearchRequest('  热压 良率  误报 ', 100);
  assert.equal(created.ok, true);
  assert.equal(created.request.state, 'awaiting_confirmation');
  assert.equal(created.request.query, '热压 良率 误报');
  assert.deepEqual(created.request.queryTerms, ['热压', '良率', '误报']);
  assert.ok(created.request.recipient.name.trim());
  assert.ok(created.request.recipient.endpoint.trim());
  assert.equal(created.request.purpose.includes('候选'), true);

  const cancelled = mod.cancelExternalSearch(created.request, 200);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.sent, false);
  const afterCancel = mod.confirmExternalSearch(cancelled, { now: 300 });
  assert.equal(afterCancel.sent, false);
  assert.equal(afterCancel.requestCount, 0);
  assert.match(afterCancel.message, /取消|未发出/);

  // 无可用服务时，确认也不得声称已检索，且给出本地恢复路径
  const unavailable = mod.confirmExternalSearch(created.request, { now: 400 });
  assert.equal(unavailable.sent, false);
  assert.equal(unavailable.requestCount, 0);
  assert.equal(unavailable.request.state, 'unavailable');
  assert.match(unavailable.message, /未连接|未配置/);
  assert.match(unavailable.message, /未发出/);
  assert.ok(unavailable.recovery.some((item) => item.kind === 'local_fixture'));
  assert.ok(unavailable.recovery.some((item) => item.kind === 'manual_import'));

  // 本地测试桩只允许在用户确认后收到精确查询词与接收方，不触网
  const calls = [];
  const transport = (payload) => {
    calls.push(payload);
    return [{ title: '本地测试检索结果', sourceName: '本地回环测试桩' }];
  };
  assert.equal(calls.length, 0, '准备阶段不得调用检索接收方');
  mod.cancelExternalSearch(created.request, 210);
  assert.equal(calls.length, 0, '取消阶段不得调用检索接收方');
  const confirmed = mod.confirmExternalSearch(created.request, { now: 500, transport });
  assert.equal(confirmed.sent, true);
  assert.equal(confirmed.requestCount, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, '热压 良率 误报');
  assert.deepEqual(calls[0].queryTerms, ['热压', '良率', '误报']);
  assert.deepEqual(calls[0].recipient, created.request.recipient);
  assert.equal(confirmed.results.length, 1);
});

test('R7-1 状态归一化：旧工作区无发现区字段时安全补全，不破坏既有数据', async () => {
  const mod = await D();
  const empty = mod.normalizeDiscoveryState(undefined);
  assert.equal(empty.queryDraft, '');
  assert.equal(empty.externalRequest, null);
  assert.deepEqual(empty.progress, {});
  assert.deepEqual(mod.normalizeDiscoveryState({ queryDraft: '热压', progress: 'bad', externalRequest: { broken: true } }).queryDraft, '热压');
  assert.deepEqual(mod.normalizeDiscoveryState({ progress: 'bad' }).progress, {});
  assert.equal(mod.normalizeDiscoveryState({ progress: 'bad' }).externalRequest, null);
});

test('R7-1 接线守卫：发现区独立成页、不触网、不读取全文或未勾选不得进入问答', () => {
  const discovery = read('src/lib/discovery.ts');
  const tab = read('src/components/tabs/DiscoverTab.tsx');
  for (const [name, source] of [
    ['discovery.ts', discovery],
    ['DiscoverTab.tsx', tab],
  ]) {
    for (const forbidden of [
      'fetch(',
      'XMLHttpRequest',
      'WebSocket',
      'sendBeacon',
      'window.open',
      'http://',
      'https://',
    ]) {
      assert.ok(!source.includes(forbidden), `${name} 不得包含网络或外链调用：${forbidden}`);
    }
  }
  assert.ok(discovery.includes("'local-fixture://'"));
  assert.ok(tab.includes('本地合成夹具'));
  for (const label of [
    '发现与研究',
    '出处',
    '发布日期',
    '论点',
    '反例',
    '可访问性',
    '授权网页快照',
    '抓取时间',
    '版本差异',
    '授权音频',
    '伴随字幕',
    '恢复路径',
    '外部检索',
    '查询词',
    '接收方',
    '阅读全文',
    '主动勾选',
    '纳入学习本',
  ]) {
    assert.ok(tab.includes(label), `发现区界面缺少关键明示：${label}`);
  }
  assert.ok(tab.includes('data-candidate-id'));
  assert.ok(tab.includes('data-discovery-external'));
  assert.ok(tab.includes('data-discovery-recovery'));
  assert.ok(tab.includes('candidateQaBlockers'));

  const ctx = read('src/state/XunyeContext.tsx');
  assert.ok(ctx.includes("from '../lib/discovery'"), '状态层应接入发现区纯逻辑');
  assert.ok(ctx.includes('candidateQaBlockers'), '纳入学习本前必须检查问答准入');
  assert.ok(ctx.includes('admitCandidateToNotebook') || ctx.includes('canCandidateEnterQa'));
  assert.ok(ctx.includes("source: 'discovery'"), '纳入后的来源应明确标为发现区转入');
  assert.ok(ctx.includes('markCandidateFullTextRead'));
  assert.ok(ctx.includes('admitDiscoveryCandidate'));

  const types = read('src/lib/types.ts');
  assert.ok(types.includes("'discover'"), '工作带应支持独立发现与研究标签');
  assert.ok(types.includes("| 'discovery'") || types.includes("'discovery'"), '资料类型应区分发现区转入');

  const workbench = read('src/lib/workbench.ts');
  assert.ok(workbench.includes("discover: 'tab-discover'"));

  const center = read('src/components/CenterWorkbench.tsx');
  assert.ok(center.includes('DiscoverTab'));
  assert.ok(center.includes("activeTab.kind === 'discover'"));

  const palette = read('src/components/CommandPalette.tsx');
  assert.ok(palette.includes("ensureTab('discover')"));

  const left = read('src/components/LeftPanel.tsx');
  assert.ok(!left.includes('data-open-discovery'));
  const review = read('src/components/RightPanel.tsx');
  assert.match(review, /<details [^>]*data-experiments[^>]*>[\s\S]*?data-open-discovery="true"[\s\S]*?ensureTab\('discover'\)/);

  const css = read('src/styles/app.css');
  const start = css.indexOf('/* ============ 独立发现与研究区 ============ */');
  assert.ok(start >= 0, '缺少独立发现与研究区样式区块');
  const block = css.slice(start);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, '发现区样式不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /font-size:\s*(?:[0-9]|1[01])(?:\.[0-9]+)?px/, '发现区文字不得小于 12px');
});
