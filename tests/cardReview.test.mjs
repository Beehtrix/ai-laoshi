// R5-4 三箱错卡复习：改前复现 + 正反例测试（本地临时测试库与纯函数，不联网）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCards, buildCardsFromOutlineSection } from '../src/lib/generators.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { NotebookStore } from '../src/lib/db.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import {
  CARD_BOX_INTERVALS,
  CARD_CSV_HEADERS,
  addLocalDays,
  attachWrongAnswerCards,
  buildAnswerCard,
  buildWrongAnswerCard,
  cardBoxLabel,
  cardBoxOf,
  cardDueAtOf,
  countCardBoxes,
  evidenceFromCitation,
  evidenceFromNoteSourceRef,
  formatCardDueDate,
  getRatingSchedulePreview,
  importCardsCsv,
  isWrongCard,
  mergeCardsForImport,
  nextDueAtForRating,
  parseCardsCsv,
  rateCard,
  serializeCardsCsv,
  shuffleCards,
  startOfLocalDay,
  upgradeDefinitionCards,
  upgradeOutlineCards,
} from '../src/lib/cardReview.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R5-4 改前复现：旧闪卡没有三箱/到期日/出处锚点/复习历史，提纲与旧卡链路也未带新字段', () => {
  const doc = {
    id: 'doc-a',
    title: '热压工艺记录',
    type: 'md',
    size: 500,
    addedAt: 1000,
    source: 'user',
    readerText: '良率：良品数除以投入总数再乘以 100% 得到的比例。',
    blocks: [{ type: 'p', text: '良率：良品数除以投入总数再乘以 100% 得到的比例。', start: 0, end: 26 }],
    chunkCount: 1,
    charCount: 500,
  };
  const chunk = {
    id: 'chunk-a-1',
    docId: doc.id,
    order: 0,
    heading: '前提与公式',
    text: '良率：良品数除以投入总数再乘以 100% 得到的比例。',
    start: 0,
    end: 26,
    terms: ['良率'],
  };
  const generated = buildCards([doc], [chunk], [doc.id], 'local_compose', 100);
  assert.equal(generated.length, 1);
  const outlineCard = buildCardsFromOutlineSection(
    {
      heading: '前提与公式',
      docTitle: doc.title,
      docId: doc.id,
      points: [
        {
          text: '良率：良品数除以投入总数再乘以 100% 得到的比例。',
          citation: {
            index: 1,
            chunkId: chunk.id,
            docId: doc.id,
            docTitle: doc.title,
            heading: chunk.heading,
            text: chunk.text,
            revisionNo: 1,
            snapshot: {
              docId: doc.id,
              chunkId: chunk.id,
              docTitle: doc.title,
              heading: chunk.heading,
              revisionId: 'rev-a-1',
              revisionNo: 1,
              quote: chunk.text,
            },
          },
        },
      ],
    },
    { now: 200, existingFronts: [], provenance: 'local_compose' },
  )[0];
  // 预热旧卡：只有旧字段与旧状态，任何新复习字段都不存在
  const legacyCard = {
    id: 'card-legacy-1',
    front: '良率',
    back: '良品数除以投入总数再乘以 100%',
    docId: doc.id,
    docTitle: doc.title,
    chunkId: chunk.id,
    status: 'review',
    createdAt: 100,
    provenance: 'local_compose',
  };
  for (const field of [
    'box',
    'dueAt',
    'dueDate',
    'lastReviewedAt',
    'reviewHistory',
    'origin',
    'anchor',
    'sourceQuote',
    'evidence',
  ]) {
    assert.equal(field in generated[0], false, `旧生成闪卡不应已有 ${field}`);
    assert.equal(field in legacyCard, false, `旧闪卡不应已有 ${field}`);
  }
  assert.ok(outlineCard);
  // 旧实现按状态覆盖，没有分箱排期与历史
  const oldStatusUpdate = { ...legacyCard, status: 'known' };
  assert.equal('dueAt' in oldStatusUpdate, false);
  assert.equal('reviewHistory' in oldStatusUpdate, false);
  // 旧导出模块没有带到期日/出处的闪卡 CSV 能力
  const oldExport = read('src/lib/export.ts');
  assert.equal(oldExport.includes('reviewHistory'), false);
  assert.equal(oldExport.includes('到期日'), false);
});

const NOW = new Date(2026, 11, 18, 10, 30, 0).getTime();

function legacyCard(id = 'card-legacy') {
  return {
    id,
    front: '良率',
    back: '良品数除以投入总数再乘以 100% 得到的比例。',
    docId: 'doc-a',
    docTitle: '热压工艺记录',
    chunkId: 'chunk-a-1',
    status: 'review',
    createdAt: 100,
    provenance: 'local_compose',
    revisionId: 'rev-a-2',
    revisionNo: 2,
  };
}

function reviewDoc() {
  const sentence = '良率：良品数除以投入总数再乘以 100% 得到的比例。';
  const second = '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。';
  const readerText = `前提与公式\n\n${sentence}\n\n${second}`;
  const firstStart = readerText.indexOf(sentence);
  const secondStart = readerText.indexOf(second);
  return {
    doc: {
      id: 'doc-a',
      title: '热压工艺记录',
      type: 'md',
      size: readerText.length,
      addedAt: 10,
      source: 'user',
      readerText,
      blocks: [
        { type: 'h', text: '前提与公式', start: 0, end: 5 },
        { type: 'p', text: sentence, start: firstStart, end: firstStart + sentence.length },
        { type: 'p', text: second, start: secondStart, end: secondStart + second.length },
      ],
      chunkCount: 1,
      charCount: readerText.length,
      revisionId: 'rev-a-2',
      revisionNo: 2,
    },
    chunk: {
      id: 'chunk-a-1',
      docId: 'doc-a',
      order: 0,
      heading: '前提与公式',
      text: `${sentence}${second}`,
      start: firstStart,
      end: secondStart + second.length,
      terms: ['良率', '条件未定义'],
    },
    sentence,
    second,
  };
}

test('R5-4 三箱排期与旧卡兼容：会/模糊/不会排到不同日期，评分保留旧字段并追加历史', () => {
  const preview = getRatingSchedulePreview(NOW);
  assert.deepEqual(
    preview.map((item) => item.label),
    ['会', '模糊', '不会'],
  );
  const dates = preview.map((item) => item.dueDate);
  assert.equal(new Set(dates).size, 3, '三箱到期日必须彼此不同');
  assert.deepEqual(
    preview.map((item) => item.intervalDays),
    [7, 3, 1],
  );
  assert.equal(CARD_BOX_INTERVALS.known, 7);
  assert.equal(formatCardDueDate(nextDueAtForRating('known', NOW)), formatCardDueDate(addLocalDays(NOW, 7)));
  assert.equal(formatCardDueDate(nextDueAtForRating('fuzzy', NOW)), formatCardDueDate(addLocalDays(NOW, 3)));
  assert.equal(formatCardDueDate(nextDueAtForRating('unknown', NOW)), formatCardDueDate(addLocalDays(NOW, 1)));

  const legacy = legacyCard();
  assert.equal(cardBoxOf(legacy), 'unknown');
  assert.equal(cardDueAtOf(legacy, NOW), startOfLocalDay(legacy.createdAt));
  assert.equal(isWrongCard(legacy), true, '旧待复习卡保留错卡筛选资格');
  assert.equal(isWrongCard({ ...legacy, status: 'new' }), false);
  assert.equal(cardBoxLabel(legacy), '不会');
  const freshCard = { ...legacy, status: 'new' };
  assert.equal(cardBoxLabel(freshCard), '未学习');

  const known = rateCard(legacy, 'known', NOW);
  assert.equal(known.status, 'known');
  assert.equal(known.box, 'known');
  assert.equal(known.dueAt, addLocalDays(NOW, 7));
  assert.equal(known.lastReviewedAt, NOW);
  assert.equal(known.reviewHistory.length, 1);
  assert.equal(known.reviewHistory[0].rating, 'known');
  assert.equal(known.front, legacy.front);
  assert.equal(known.back, legacy.back);
  assert.equal(known.docId, legacy.docId);
  assert.equal(known.chunkId, legacy.chunkId);
  assert.equal(known.revisionId, legacy.revisionId);
  assert.equal(known.createdAt, legacy.createdAt);
  assert.equal('reviewHistory' in legacy, false, '评分不得原地修改旧卡');

  const fuzzy = rateCard(legacy, 'fuzzy', NOW);
  assert.equal(fuzzy.status, 'review');
  assert.equal(fuzzy.box, 'fuzzy');
  assert.equal(fuzzy.dueAt, addLocalDays(NOW, 3));
  const unknown = rateCard(legacy, 'unknown', NOW);
  assert.equal(unknown.box, 'unknown');
  assert.equal(unknown.dueAt, addLocalDays(NOW, 1));
  assert.equal(cardBoxOf(rateCard(known, 'unknown', NOW + 1000)), 'unknown');
  const twice = rateCard(known, 'fuzzy', NOW + 1000);
  assert.equal(twice.reviewHistory.length, 2, '已有历史必须保留并追加');
  assert.equal(twice.reviewHistory[0].id, known.reviewHistory[0].id);
  assert.equal(twice.reviewHistory[1].rating, 'fuzzy');
  assert.equal(twice.reviewHistory[1].previousBox, 'known');
  assert.deepEqual(countCardBoxes([legacy, known, fuzzy, unknown]), {
    unknown: 2,
    fuzzy: 1,
    known: 1,
  });
});

test('R5-4 乱序与前后切换基础：同种子顺序稳定、是原数组全排列且不修改原数组', () => {
  const cards = Array.from({ length: 6 }, (_, index) => ({ id: `card-${index}`, front: `正面 ${index}` }));
  const before = JSON.stringify(cards);
  const a = shuffleCards(cards, 42);
  const b = shuffleCards(cards, 42);
  assert.deepEqual(a.map((card) => card.id), b.map((card) => card.id));
  assert.equal(a.length, cards.length);
  assert.deepEqual(a.map((card) => card.id).sort(), cards.map((card) => card.id).sort());
  assert.equal(JSON.stringify(cards), before, '乱序不得修改原卡序');
  assert.notDeepEqual(a.map((card) => card.id), cards.map((card) => card.id));
  const c = shuffleCards(cards, 77);
  assert.deepEqual(c.map((card) => card.id).sort(), cards.map((card) => card.id).sort());
  assert.equal(shuffleCards([], 1).length, 0);
});

test('R5-4 接入错题：写错题卡、保留旧卡字段与历史，重复接入不重复建卡', () => {
  const docInfo = reviewDoc();
  const record = {
    id: 'att-1:q-wrong',
    notebookId: 'nb-1',
    attemptId: 'att-1',
    questionId: 'q-wrong',
    createdAt: 500,
    reviewKey: 'nb-1|doc-a|rev-a-2|良率|quote',
    concept: '良率',
    docId: 'doc-a',
    docTitle: '热压工艺记录',
    revisionId: 'rev-a-2',
    revisionNo: 2,
    chunkId: 'chunk-a-1',
    heading: '前提与公式',
    questionType: 'single',
    stem: '关于良率的定义，哪一项正确？',
    explanation: '良率是良品数除以投入总数再乘以 100%。',
    userAnswer: 1,
    userChoiceLabel: 'B. 投入总数除以良品数得到的比例',
    standardAnswer: 0,
    standardAnswerLabel: 'A. 良品数除以投入总数再乘以 100% 得到的比例',
    cause: {
      kind: 'concept',
      label: '概念错因',
      shortLabel: '概念',
      detail: '概念定义或相近概念辨析出现偏差。',
    },
    quote: docInfo.sentence,
    sentenceStart: docInfo.doc.readerText.indexOf(docInfo.sentence),
    sentenceEnd: docInfo.doc.readerText.indexOf(docInfo.sentence) + docInfo.sentence.length,
    paragraphNo: 1,
    anchor: {
      notebookId: 'nb-1',
      sourceId: 'doc-a',
      revisionId: 'rev-a-2',
      start: docInfo.doc.readerText.indexOf(docInfo.sentence),
      end: docInfo.doc.readerText.indexOf(docInfo.sentence) + docInfo.sentence.length,
      quote: docInfo.sentence,
    },
    sameRevision: true,
    valid: true,
    locator: '《热压工艺记录》v2 · 第 1 段',
    consecutiveWrong: 2,
  };

  const oldCard = {
    ...legacyCard('card-old'),
    origin: 'definition',
    box: 'known',
    dueAt: addLocalDays(NOW, 7),
    lastReviewedAt: NOW - 5000,
    reviewHistory: [
      {
        id: 'old-rev',
        at: NOW - 5000,
        rating: 'known',
        box: 'known',
        dueAt: addLocalDays(NOW, 7),
      },
    ],
  };
  const otherCard = { ...legacyCard('card-other'), chunkId: 'chunk-other', status: 'new' };
  const result = attachWrongAnswerCards([oldCard, otherCard], [record], 500);
  assert.equal(result.created, 1);
  assert.equal(result.marked, 1);
  assert.equal(result.cards.length, 3);
  const preserved = result.cards.find((card) => card.id === 'card-old');
  assert.equal(preserved.front, oldCard.front);
  assert.equal(preserved.back, oldCard.back);
  assert.equal(preserved.createdAt, oldCard.createdAt);
  assert.equal(preserved.status, 'review');
  assert.equal(preserved.box, 'unknown');
  assert.equal(preserved.dueAt, startOfLocalDay(500));
  assert.equal(preserved.wrong, true);
  assert.deepEqual(preserved.reviewHistory, oldCard.reviewHistory, '旧史不得被覆盖');
  const untouched = result.cards.find((card) => card.id === 'card-other');
  assert.equal(untouched.status, 'new');
  assert.equal(untouched.dueAt, undefined);

  const wrongCard = result.cards.find((card) => card.origin === 'wrong');
  assert.ok(wrongCard);
  assert.equal(wrongCard.status, 'review');
  assert.equal(wrongCard.box, 'unknown');
  assert.equal(wrongCard.wrong, true);
  assert.equal(wrongCard.sourceQuote, docInfo.sentence);
  assert.equal(wrongCard.anchor.sourceId, 'doc-a');
  assert.equal(wrongCard.anchor.revisionId, 'rev-a-2');
  assert.equal(wrongCard.questionId, 'q-wrong');
  assert.equal(wrongCard.attemptId, 'att-1');
  assert.ok(wrongCard.front.includes('良率'));
  assert.ok(wrongCard.front.includes('关于良率的定义'));
  assert.ok(wrongCard.back.includes('标准答案：A. 良品数除以投入总数再乘以 100% 得到的比例'));
  assert.ok(wrongCard.back.includes('你的选择：B. 投入总数除以良品数得到的比例'));
  assert.ok(wrongCard.back.includes('概念错因'));
  assert.ok(wrongCard.back.includes(docInfo.sentence));
  assert.ok(wrongCard.evidence.length === 1);
  assert.equal(wrongCard.evidence[0].quote, docInfo.sentence);
  assert.equal(isWrongCard(wrongCard), true);

  // 再次接入同一错题：不重复建卡，保留已有复习历史，只刷新为待复习
  const rated = rateCard(wrongCard, 'known', NOW);
  const again = attachWrongAnswerCards(result.cards.map((card) => (card.id === rated.id ? rated : card)), [record], 600);
  assert.equal(again.created, 0, '同题重复接入不重复写卡');
  assert.equal(again.cards.filter((card) => card.origin === 'wrong').length, 1);
  const refreshed = again.cards.find((card) => card.origin === 'wrong');
  assert.equal(refreshed.status, 'review');
  assert.equal(refreshed.box, 'unknown');
  assert.equal(refreshed.dueAt, startOfLocalDay(600));
  assert.equal(refreshed.reviewHistory.length, 1, '已有复习历史保留');
  assert.equal(refreshed.reviewHistory[0].id, rated.reviewHistory[0].id);
});

test('R5-4 接入提纲与问答依据：新卡带来源出处/锚点/原句，版本不一致不伪造锚点', () => {
  const docInfo = reviewDoc();
  const legacy = legacyCard('card-outline-raw');
  const outlineSection = {
    heading: '前提与公式',
    docTitle: docInfo.doc.title,
    docId: docInfo.doc.id,
    points: [
      {
        text: `良率：${docInfo.sentence}`,
        citation: {
          index: 1,
          chunkId: docInfo.chunk.id,
          docId: docInfo.doc.id,
          docTitle: docInfo.doc.title,
          heading: '前提与公式',
          text: docInfo.chunk.text,
          revisionNo: 2,
          snapshot: {
            docId: docInfo.doc.id,
            chunkId: docInfo.chunk.id,
            docTitle: docInfo.doc.title,
            heading: '前提与公式',
            revisionId: 'rev-a-2',
            revisionNo: 2,
            quote: docInfo.sentence,
          },
        },
      },
    ],
  };
  const outlineCards = upgradeOutlineCards(
    [{ ...legacy, front: '良率', back: `良率：${docInfo.sentence}` }],
    outlineSection,
    [docInfo.doc],
    'nb-1',
    NOW,
  );
  assert.equal(outlineCards[0].origin, 'outline');
  assert.equal(outlineCards[0].box, 'unknown');
  assert.equal(outlineCards[0].dueAt, startOfLocalDay(outlineCards[0].createdAt));
  assert.equal(outlineCards[0].sourceQuote, docInfo.sentence);
  assert.equal(outlineCards[0].anchor.revisionId, 'rev-a-2');
  assert.equal(outlineCards[0].anchor.sourceId, 'doc-a');
  assert.equal(outlineCards[0].evidence[0].quote, docInfo.sentence);
  assert.equal(outlineCards[0].front, legacy.front, '升级不得改旧卡正反面');
  assert.equal(outlineCards[0].createdAt, legacy.createdAt);

  const rawDefinition = buildCards([docInfo.doc], [docInfo.chunk], [docInfo.doc.id], 'local_compose', 300)[0];
  const definitionCards = upgradeDefinitionCards(
    [rawDefinition],
    [docInfo.doc],
    [docInfo.chunk],
    'nb-1',
    NOW,
  );
  assert.equal(definitionCards[0].origin, 'definition');
  assert.equal(definitionCards[0].evidence.length, 1);
  assert.equal(definitionCards[0].anchor.revisionId, 'rev-a-2');
  assert.equal(isWrongCard(definitionCards[0]), false);

  // 问答依据：多来源引用保留出处证据与锚点
  const qaEvidence = evidenceFromNoteSourceRef({
    notebookId: 'nb-1',
    sourceId: 'doc-a',
    docTitle: docInfo.doc.title,
    revisionId: 'rev-a-2',
    revisionNo: 2,
    chunkId: 'chunk-a-1',
    quote: docInfo.second,
    anchor: {
      notebookId: 'nb-1',
      sourceId: 'doc-a',
      revisionId: 'rev-a-2',
      start: docInfo.doc.readerText.indexOf(docInfo.second),
      end: docInfo.doc.readerText.indexOf(docInfo.second) + docInfo.second.length,
      quote: docInfo.second,
    },
  });
  assert.equal(qaEvidence.docTitle, docInfo.doc.title);
  assert.equal(qaEvidence.quote, docInfo.second);
  assert.equal(qaEvidence.anchor.revisionId, 'rev-a-2');

  // 反例：引用快照是旧版本 rev-a-1，当前资料已 rev-a-2，不生成指向新版的锚点
  const staleCitation = outlineSection.points[0].citation;
  const staleEvidence = evidenceFromCitation(
    {
      ...staleCitation,
      anchor: undefined,
      snapshot: { ...staleCitation.snapshot, revisionId: 'rev-a-1', revisionNo: 1 },
    },
    docInfo.doc,
    'nb-1',
  );
  assert.equal(staleEvidence.anchor, undefined);
  assert.equal(staleEvidence.revisionId, 'rev-a-1');
  assert.equal(staleEvidence.quote, docInfo.sentence);
});

test('R5-4 CSV 导出回读：带到期日与出处，含引号/逗号/换行与历史也可无损回读', () => {
  const base = legacyCard('card-csv-1');
  const known = rateCard(
    {
      ...base,
      front: '带,逗号与"引号"的正面',
      back: '第一行背面\n第二行反面,含逗号与"引号"',
      origin: 'outline',
      sourceQuote: '原句一：带引号“条件未定义”，且含逗号。',
      anchor: {
        notebookId: 'nb-1',
        sourceId: 'doc-a',
        revisionId: 'rev-a-2',
        start: 4,
        end: 22,
        quote: '原句一：带引号“条件未定义”，且含逗号。',
      },
      evidence: [
        {
          docId: 'doc-a',
          docTitle: '热压工艺记录',
          chunkId: 'chunk-a-1',
          heading: '前提与公式',
          quote: '原句一：带引号“条件未定义”，且含逗号。',
          anchor: {
            notebookId: 'nb-1',
            sourceId: 'doc-a',
            revisionId: 'rev-a-2',
            start: 4,
            end: 22,
          },
          revisionId: 'rev-a-2',
          revisionNo: 2,
        },
      ],
      questionId: 'q-1',
      attemptId: 'att-1',
      paragraphNo: 2,
      wrong: true,
    },
    'known',
    NOW,
  );
  const fuzzy = rateCard({ ...base, id: 'card-csv-2', status: 'new', origin: 'qa' }, 'fuzzy', NOW);
  const legacyRaw = legacyCard('card-csv-3');
  const csv = serializeCardsCsv([known, fuzzy, legacyRaw], NOW);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV 应带 BOM 便于本地表格软件打开');
  assert.ok(CARD_CSV_HEADERS.includes('到期日'));
  assert.ok(CARD_CSV_HEADERS.includes('出处'));
  assert.ok(csv.includes('到期日'));
  assert.ok(csv.includes('出处'));
  assert.ok(csv.includes(formatCardDueDate(known.dueAt)));
  assert.ok(csv.includes('热压工艺记录'));
  assert.ok(csv.includes('提纲'));

  const parsed = parseCardsCsv(csv);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], known, '新卡导出回读所有字段不丢失');
  assert.deepEqual(parsed[1], fuzzy, '模糊箱排期与历史回读不丢失');
  assert.equal(parsed[2].id, legacyRaw.id);
  assert.equal(parsed[2].front, legacyRaw.front);
  assert.equal(parsed[2].back, legacyRaw.back);
  assert.equal(parsed[2].status, legacyRaw.status);
  assert.equal(parsed[2].box, undefined);
  assert.equal(parsed[2].provenance, legacyRaw.provenance);
  assert.equal(cardDueAtOf(parsed[2], NOW), startOfLocalDay(legacyRaw.createdAt));

  const emptyReadback = parseCardsCsv(serializeCardsCsv([], NOW));
  assert.equal(emptyReadback.length, 0);
  assert.equal(parseCardsCsv('非CSV内容').length, 0);
});

test('R5-4 CSV 回读合并：保留库内旧卡与较新进度，历史取并集，不丢未出现在 CSV 的旧卡', () => {
  const oldCard = legacyCard('card-old-only');
  const local = rateCard(legacyCard('card-shared'), 'known', NOW + 5000);
  const incoming = rateCard(legacyCard('card-shared'), 'fuzzy', NOW);
  const incomingNew = rateCard({ ...legacyCard('card-new'), origin: 'wrong', wrong: true }, 'unknown', NOW);
  const csv = serializeCardsCsv([incoming, incomingNew], NOW);

  const result = importCardsCsv(csv, [oldCard, local], NOW + 9000);
  assert.equal(result.added, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.cards.length, 3);
  assert.deepEqual(result.cards.find((card) => card.id === 'card-old-only'), oldCard);
  const merged = result.cards.find((card) => card.id === 'card-shared');
  assert.equal(merged.status, 'known', '本地较新复习状态不被旧 CSV 覆盖');
  assert.equal(merged.box, 'known');
  assert.equal(merged.dueAt, local.dueAt);
  assert.equal(merged.lastReviewedAt, local.lastReviewedAt);
  assert.equal(merged.reviewHistory.length, 2, '两边历史合并保留');
  assert.deepEqual(merged.reviewHistory.map((event) => event.rating), ['fuzzy', 'known']);
  const added = result.cards.find((card) => card.id === 'card-new');
  assert.equal(added.origin, 'wrong');
  assert.equal(added.wrong, true);

  // 同一卡片重复合并保持历史不重复膨胀
  const mergedAgain = mergeCardsForImport(result.cards, parseCardsCsv(csv));
  const sharedAgain = mergedAgain.find((card) => card.id === 'card-shared');
  assert.equal(sharedAgain.reviewHistory.length, 2);
});

test('R5-4 临时测试库：三箱排期写入 IndexedDB 后回读不丢失，旧卡与历史原样保留', async () => {
  const dbName = 'xunye-r54-cards-temp';
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: dbName, factory });
  await store.createNotebook('闪卡排期测试本', { id: 'nb-cards', now: 10 });
  const legacy = legacyCard('card-legacy-persist');
  const known = rateCard({ ...legacyCard('card-known-persist'), status: 'new' }, 'known', NOW);
  const fuzzy = rateCard({ ...legacyCard('card-fuzzy-persist'), status: 'new' }, 'fuzzy', NOW);
  const unknown = rateCard({ ...legacyCard('card-unknown-persist'), status: 'new' }, 'unknown', NOW);
  const ws = createDefaultWorkspace(10);
  ws.cards = [legacy, known, fuzzy, unknown];
  ws.tabStates['tab-cards'] = { cardsIndex: 2, cardsReduceMotion: true };
  await store.saveWorkspace(ws, 'nb-cards');

  // 模拟重新打开页面：用同库新实例回读
  const reopened = new NotebookStore({ name: dbName, factory });
  const loaded = await reopened.loadWorkspace('nb-cards');
  assert.ok(loaded);
  assert.equal(loaded.cards.length, 4);
  assert.deepEqual(loaded.cards.find((card) => card.id === legacy.id), legacy, '旧卡字段与旧历史不丢');
  const loadedKnown = loaded.cards.find((card) => card.id === known.id);
  const loadedFuzzy = loaded.cards.find((card) => card.id === fuzzy.id);
  const loadedUnknown = loaded.cards.find((card) => card.id === unknown.id);
  assert.equal(loadedKnown.box, 'known');
  assert.equal(loadedFuzzy.box, 'fuzzy');
  assert.equal(loadedUnknown.box, 'unknown');
  assert.equal(loadedKnown.dueAt, addLocalDays(NOW, 7));
  assert.equal(loadedFuzzy.dueAt, addLocalDays(NOW, 3));
  assert.equal(loadedUnknown.dueAt, addLocalDays(NOW, 1));
  assert.equal(new Set([loadedKnown.dueAt, loadedFuzzy.dueAt, loadedUnknown.dueAt]).size, 3);
  assert.equal(loadedKnown.reviewHistory.length, 1);
  assert.equal(loadedKnown.reviewHistory[0].rating, 'known');
  assert.equal(loaded.tabStates['tab-cards'].cardsReduceMotion, true);
  assert.equal(loaded.tabStates['tab-cards'].cardsIndex, 2);

  // 在回读卡上继续评分并写回，历史继续累积
  const reviewedAgain = rateCard(loadedKnown, 'fuzzy', NOW + 86400000);
  loaded.cards = loaded.cards.map((card) => (card.id === reviewedAgain.id ? reviewedAgain : card));
  await reopened.saveWorkspace(loaded, 'nb-cards');
  const finalLoaded = await store.loadWorkspace('nb-cards');
  const finalCard = finalLoaded.cards.find((card) => card.id === reviewedAgain.id);
  assert.equal(finalCard.box, 'fuzzy');
  assert.equal(finalCard.reviewHistory.length, 2);
  assert.deepEqual(finalCard.reviewHistory.map((event) => event.rating), ['known', 'fuzzy']);
  assert.equal(finalCard.front, legacy.front);
});

test('R5-4 问答依据制卡：保留真实生成身份与多来源证据，无来源时不伪造锚点', () => {
  const qaCard = buildAnswerCard({
    id: 'card-qa-1',
    question: '为什么投入总数为 0 时不能写 0%？',
    answerText: '分母为 0 时条件未定义，不能写成 0%。',
    provenance: 'local_retrieval',
    now: NOW,
    refs: [
      {
        notebookId: 'nb-1',
        sourceId: 'doc-a',
        docTitle: '热压工艺记录',
        revisionId: 'rev-a-2',
        revisionNo: 2,
        chunkId: 'chunk-a-1',
        locator: '前提与公式',
        quote: '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。',
        anchor: {
          notebookId: 'nb-1',
          sourceId: 'doc-a',
          revisionId: 'rev-a-2',
          start: 26,
          end: 49,
          quote: '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。',
        },
        paragraphNo: 2,
      },
    ],
  });
  assert.equal(qaCard.origin, 'qa');
  assert.equal(qaCard.box, 'unknown');
  assert.equal(qaCard.dueAt, startOfLocalDay(NOW));
  assert.equal(qaCard.provenance, 'local_retrieval');
  assert.ok(qaCard.front.includes('为什么投入总数为 0 时不能写 0%？'));
  assert.ok(qaCard.back.includes('条件未定义'));
  assert.equal(qaCard.sourceQuote, '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。');
  assert.equal(qaCard.anchor.revisionId, 'rev-a-2');
  assert.equal(qaCard.evidence.length, 1);
  assert.equal(qaCard.evidence[0].docTitle, '热压工艺记录');
  assert.equal(qaCard.paragraphNo, 2);
  assert.equal(isWrongCard(qaCard), false);

  const aiCard = buildAnswerCard({
    id: 'card-qa-ai',
    question: '用一句话概括良率',
    answerText: '良品数占投入总数的百分比。',
    provenance: 'live_ai',
    now: NOW,
    refs: [],
  });
  assert.equal(aiCard.provenance, 'live_ai', 'AI 生成身份不得被改写为本地合成');
  assert.equal(aiCard.anchor, undefined);
  assert.equal(aiCard.sourceQuote, undefined);
  assert.equal(aiCard.evidence, undefined);
  assert.equal(aiCard.docId, '');
  assert.equal(isWrongCard(aiCard), false);
});

test('R5-4 CSV 反例：缺列、坏 JSON 不崩溃，仍保留可读字段且不伪造历史或锚点', () => {
  const csv = [
    '\uFEFF卡片ID,正面,背面,出处,到期日,到期时间戳,复习历史,锚点位置',
    'card-bad,旧卡,旧背面,旧出处,2026-12-25,,{bad json},{bad json}',
    ',缺ID,不应收录,旧出处,2026-12-25,,,',
    'card-no-front,,,,2026-12-26,,,',
  ].join('\r\n');
  const parsed = parseCardsCsv(csv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'card-bad');
  assert.equal(parsed[0].front, '旧卡');
  assert.equal(parsed[0].back, '旧背面');
  assert.equal(parsed[0].dueAt, new Date(2026, 11, 25).getTime());
  assert.equal(parsed[0].box, undefined);
  assert.equal(parsed[0].reviewHistory, undefined);
  assert.equal(parsed[0].anchor, undefined);
  assert.equal(parsed[0].status, 'new');
  assert.equal(cardDueAtOf(parsed[0], NOW), new Date(2026, 11, 25).getTime());
  assert.deepEqual(parseCardsCsv('卡片ID,正面,背面\r\n'), []);
  assert.deepEqual(parseCardsCsv(''), []);
  assert.deepEqual(parseCardsCsv('随便一段不是 CSV 的文字'), []);
});

test('R5-4 界面与接线源码守卫：纸卡浮层、三箱并排日期、前后/乱序/只练错卡/减弱动态与 CSV 导出回读', () => {
  const cardsTab = read('src/components/tabs/CardsTab.tsx');
  const context = read('src/state/XunyeContext.tsx');
  const qaTab = read('src/components/tabs/QaTab.tsx');
  const css = read('src/styles/app.css');

  assert.ok(cardsTab.includes('serializeCardsCsv'));
  assert.ok(cardsTab.includes('importCardsFromCsv'));
  assert.ok(cardsTab.includes('shuffleCards'));
  assert.ok(cardsTab.includes('isWrongCard'));
  assert.ok(cardsTab.includes('getRatingSchedulePreview'));
  assert.ok(cardsTab.includes('data-card-rate'));
  assert.ok(cardsTab.includes('data-due-date'));
  assert.ok(cardsTab.includes('data-flashcard-overlay'));
  assert.ok(cardsTab.includes('data-flashcard-paper'));
  assert.ok(cardsTab.includes("e.code === 'Space'"));
  assert.ok(cardsTab.includes('onClick={() => setFlipped((f) => !f)}'));
  assert.ok(cardsTab.includes('data-card-open-source'));
  assert.ok(cardsTab.includes('openCardSource(target)'));
  assert.ok(cardsTab.includes('data-card-prev'));
  assert.ok(cardsTab.includes('data-card-next'));
  assert.ok(cardsTab.includes('data-cards-shuffle'));
  assert.ok(cardsTab.includes('data-cards-filter="wrong"'));
  assert.ok(cardsTab.includes('只练错卡'));
  assert.ok(cardsTab.includes('data-cards-reduce-motion'));
  assert.ok(cardsTab.includes('减弱动态'));
  assert.ok(cardsTab.includes('cardsReduceMotion'));
  assert.ok(cardsTab.includes('cards-reduce-motion'));
  assert.ok(cardsTab.includes('导出 CSV'));
  assert.ok(cardsTab.includes('回读 CSV'));
  assert.ok(cardsTab.includes('link.download'));
  assert.ok(cardsTab.includes('accept=".csv,text/csv"'));
  assert.ok(cardsTab.includes('cardsIndex'));
  assert.ok(cardsTab.includes('data-card-history'));

  assert.ok(context.includes('attachWrongAnswerCards('));
  assert.ok(context.includes('upgradeOutlineCards('));
  assert.ok(context.includes('upgradeDefinitionCards('));
  assert.ok(context.includes('buildAnswerCard('));
  assert.ok(context.includes('applyCardRating('));
  assert.ok(context.includes("excerpt.origin === 'answer' ? 'qa' : 'excerpt'"));
  assert.ok(context.includes('importCardsFromCsv'));
  assert.ok(context.includes('openCardSource'));
  assert.ok(qaTab.includes('data-qa-save-card'));
  assert.ok(qaTab.includes('saveAnswerToCard'));

  assert.ok(css.includes('.flashcard-overlay'));
  assert.ok(css.includes('.flashcard-paper'));
  assert.ok(css.includes('.card-rate--known'));
  assert.ok(css.includes('.card-rate--fuzzy'));
  assert.ok(css.includes('.card-rate--unknown'));
  assert.ok(css.includes('.cards-reduce-motion'));
  assert.ok(css.includes('transition: none !important'));
  assert.ok(css.includes('animation: none !important'));
  // 新样式块只能使用主题令牌颜色，不引入外链、渐变或硬编码色值
  const start = css.indexOf('/* R5-4 三箱错卡复习');
  const r54Css = css.slice(start);
  assert.ok(start > 0);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(r54Css), false, '新样式不得硬编码色值');
  assert.equal(/rgba?\(/.test(r54Css), false, '新样式不得硬编码 rgba');
  assert.equal(/gradient\(/.test(r54Css), false, '禁止背景渐变');
  assert.equal(/https?:\/\//.test(cardsTab), false, '不得引入外链资源');
  assert.equal(/\beval\s*\(|new Function\s*\(/.test(cardsTab), false, '不得执行动态代码');
});
