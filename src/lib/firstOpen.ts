// R7-6 首次打开：用本应用内的本地编排规则，从四份原创演示资料真实生成预制产物。
// 不联网、不调用模型、不伪造问答或音频；未生成项只记录缺口。
import {
  REPORT_DEFINITIONS,
  buildCards,
  buildCompare,
  buildLecture,
  buildOutline,
  buildReport,
} from './generators.ts';
import { buildHandoutArtifact, buildInfographicArtifact } from './handout.ts';
import { buildVideoOverviewArtifact } from './videoOverview.ts';
import { buildControlledExerciseArtifact } from './controlledExercise.ts';
import { provenanceLabel, uid } from './provenance.ts';
import type {
  ArtifactKind,
  ArtifactMeta,
  Card,
  Chunk,
  CompareArtifact,
  ControlledExerciseArtifact,
  Doc,
  HandoutArtifact,
  InfographicArtifact,
  LectureArtifact,
  OutlineArtifact,
  PresetGap,
  PresetManifest,
  ReportArtifact,
  VideoOverviewArtifact,
  WorkspaceState,
} from './types.ts';

export const PRESET_DEMO_DOC_IDS = [
  'demo-note',
  'demo-rework',
  'demo-grid',
  'demo-review',
] as const;

export const PRESET_QA_GAP: PresetGap = {
  kind: 'qa',
  label: '预制问答未生成',
  reason: '未连接生成服务，没有预置任何问答回合；自由提问只返回本地原文检索，绝不手填冒充 AI 回答。',
};

export const PRESET_AUDIO_GAP: PresetGap = {
  kind: 'audio',
  label: '预制音频未生成',
  reason: '未接入获准语音服务，没有放入任何音频字节或假波形；听讲音频只能在本机按需请求。',
};

export interface PresetDemoBundle {
  checkedDocIds: string[];
  outline: OutlineArtifact | null;
  lecture: LectureArtifact | null;
  cards: Card[];
  compare: CompareArtifact | null;
  reports: ReportArtifact[];
  handouts: HandoutArtifact[];
  infographics: InfographicArtifact[];
  videoOverviews: VideoOverviewArtifact[];
  controlledExercises: ControlledExerciseArtifact[];
  artifacts: ArtifactMeta[];
  manifest: PresetManifest;
}

export function partitionDocsByOrigin(docs: Doc[]): { presetDocs: Doc[]; otherDocs: Doc[] } {
  const presetDocs: Doc[] = [];
  const otherDocs: Doc[] = [];
  for (const doc of docs) {
    if (doc.source === 'demo') presetDocs.push(doc);
    else otherDocs.push(doc);
  }
  return { presetDocs, otherDocs };
}

export function buildPresetDemoBundle(
  allDocs: Doc[],
  allChunks: Chunk[],
  now: number,
): PresetDemoBundle {
  const presetKeySet = new Set<string>(PRESET_DEMO_DOC_IDS);
  const docs = allDocs.filter((doc) => doc.source === 'demo' && presetKeySet.has(doc.id));
  const docIds = new Set(docs.map((doc) => doc.id));
  const chunks = allChunks.filter((chunk) => docIds.has(chunk.docId));
  const checked = docs.map((doc) => doc.id);
  const sourceTitles = docs.map((doc) => doc.title);

  const outline = buildOutline(docs, chunks, checked, 'preset', now);
  const lecture = buildLecture(docs, chunks, checked, 'preset', now);
  const cards = buildCards(docs, chunks, checked, 'preset', now);
  const compare = buildCompare(docs, chunks, checked, now, { provenance: 'preset' });
  const handouts = (() => {
    const built = buildHandoutArtifact(docs, chunks, checked, {
      now,
      provenance: 'preset',
      title: '逐页讲义 · 演示复盘合辑',
    });
    return built ? [built] : [];
  })();
  const handout = handouts[0] ?? null;
  const infographics = (() => {
    const built = buildInfographicArtifact(docs, chunks, checked, {
      now,
      provenance: 'preset',
      title: '单页信息图 · 演示复盘合辑',
    });
    return built ? [built] : [];
  })();
  const videoOverviews = (() => {
    const built = buildVideoOverviewArtifact(docs, chunks, checked, {
      now,
      handout,
      provenance: 'preset',
      title: '视频概览 · 演示复盘合辑分镜草稿',
    });
    return built ? [built] : [];
  })();
  const controlledExercises = (() => {
    const built = buildControlledExerciseArtifact(docs, chunks, checked, {
      now,
      handout,
      provenance: 'preset',
      title: '受控交互练习 · 演示复盘合辑',
    });
    return built ? [built] : [];
  })();
  const reports: ReportArtifact[] = [];
  for (const def of REPORT_DEFINITIONS) {
    const built = buildReport(def.kind, docs, chunks, checked, 'preset', now);
    if (built) reports.push(built);
  }

  const artifacts: ArtifactMeta[] = [];
  const pushMeta = (
    kind: ArtifactKind,
    id: string,
    title: string,
    summary: string,
    refId?: string,
  ) => {
    artifacts.push({
      id,
      kind,
      title,
      createdAt: now,
      provenance: 'preset',
      summary,
      ...(refId ? { refId } : {}),
      sourceTitles,
    });
  };
  if (outline) {
    pushMeta('outline', outline.id, outline.title, '预制复习提纲 · 前提/公式辨析/缺口', outline.id);
  }
  if (lecture) {
    pushMeta('lecture', lecture.id, lecture.title, `预制朗读串讲稿 · ${lecture.lines.length} 句`, lecture.id);
  }
  if (cards.length > 0) {
    pushMeta('cards', uid('art-cards'), `闪卡 · ${cards.length} 张`, '预制术语闪卡', 'cards');
  }
  if (compare) {
    pushMeta(
      'compare',
      compare.id,
      compare.title,
      '预制对照表 · 证据维度与关键词',
      compare.id,
    );
  }
  for (const item of handouts) {
    pushMeta('handout', item.id, item.title, `预制逐页讲义 · ${item.pages.length} 页 · 证据索引`, item.id);
  }
  for (const item of infographics) {
    pushMeta('infographic', item.id, item.title, `预制单页信息图 · ${item.metrics.length} 指标`, item.id);
  }
  for (const item of videoOverviews) {
    pushMeta(
      'video',
      item.id,
      item.title,
      '预制视频分镜草稿 · 视频合成未过 · 无预制音频',
      item.id,
    );
  }
  for (const item of controlledExercises) {
    pushMeta('exercise', item.id, item.title, `预制受控练习 · ${item.items.length} 题`, item.id);
  }
  for (const item of reports) {
    pushMeta('report', item.id, item.title, `预制报告 · ${item.summary ?? item.kind}`, item.id);
  }

  const generatedKinds = Array.from(new Set(artifacts.map((item) => item.kind)));
  const manifest: PresetManifest = {
    seededAt: now,
    sourceDocIds: checked,
    sourceTitles,
    generatedKinds,
    gaps: [PRESET_QA_GAP, PRESET_AUDIO_GAP],
  };

  return {
    checkedDocIds: checked,
    outline,
    lecture,
    cards,
    compare,
    reports,
    handouts,
    infographics,
    videoOverviews,
    controlledExercises,
    artifacts,
    manifest,
  };
}

export function applyPresetDemoBundle(
  base: WorkspaceState,
  docs: Doc[],
  chunks: Chunk[],
  now: number,
): WorkspaceState {
  const bundle = buildPresetDemoBundle(docs, chunks, now);
  return {
    ...base,
    checkedDocIds: bundle.checkedDocIds,
    seededAt: now,
    preset: bundle.manifest,
    outline: bundle.outline,
    lecture: bundle.lecture,
    cards: bundle.cards,
    compare: bundle.compare,
    reports: bundle.reports,
    activeReportId: bundle.reports[0]?.id ?? null,
    handouts: bundle.handouts,
    activeHandoutId: bundle.handouts[0]?.id ?? null,
    infographics: bundle.infographics,
    activeInfographicId: bundle.infographics[0]?.id ?? null,
    videoOverviews: bundle.videoOverviews,
    activeVideoId: bundle.videoOverviews[0]?.id ?? null,
    controlledExercises: bundle.controlledExercises,
    activeExerciseId: bundle.controlledExercises[0]?.id ?? null,
    artifacts: bundle.artifacts,
  };
}

export function presetProvenanceText(manifest: PresetManifest | null | undefined): string {
  if (!manifest) return '';
  return `${provenanceLabel('preset', { createdAt: manifest.seededAt })} · 出处：${manifest.sourceTitles.map((title) => `《${title}》`).join('、')}`;
}
