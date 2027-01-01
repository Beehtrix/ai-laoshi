import type {CourseInput, CoursePreview} from './coursePack.ts';
import type {Notebook, QuizQuestion, QaTurn, Doc, Chunk} from './types.ts';
import {revisionIdForText} from './sourceAnchor.ts';
import {freezeQuestionScope} from './scope.ts';
import {lessonHits} from './guideCheck.ts';
import {boardSections,hasBoard} from './board.ts';
import {buildGroundedAnswer} from './groundedAnswer.ts';
import {normalizeStudy, type GuideNode, type Study} from './guide.ts';
import {GUIDE_NODE_LIMIT} from './guideLimits.ts';
import {createArchiveEntry, isSameArchiveRevision} from './noteProvenance.ts';
import {normalizeSourceTree} from './sourceTree.ts';
import {sourceContentHash} from './contentHash.ts';

export const COURSE_UPDATED = '课包已更新至新版，原有进度与笔记已保留';

type Book = CourseInput & { notebook: Notebook };

const reviewRevision=new Map<string,Readonly<Record<number,string>>>();
export function canRefreshTeaching(pack:Study['pack']){return !!pack?.ptpack}
export function needsTeachingRefresh(previous:Study['pack'],current:Study['pack']){
  return !!(previous?.ptpack && current?.ptpack && previous.id===current.id && current.rev>previous.rev)
}

function refreshTeaching(turn:QaTurn, prior:GuideNode, node:GuideNode,
  docs:Doc[],chunks:Chunk[],book:string):QaTurn {
  const old=prior.lesson, lesson=node.lesson;
  if(!old || !lesson || turn.aborted || turn.guide?.custom)return turn;
  const prev=old.drill, next=lesson.drill, active=turn.drill?.drill;
  if(prev?.stem!==next?.stem || prev?.answer!==next?.answer)return turn;
  if(!active && turn.answer!==old.text && !turn.check)return turn;
  // 已打开的主练保留整个作答容器。同节换数题只更新沿用的示范，绝不切回主练。
  let drill=active;
  if(active){
    if(!prev||!next)return turn;
    if(active.stem===prev.stem && active.answer===prev.answer)drill=next;
    else if(active.example===prev.example)drill={...active,example:next.example};
    else return turn;
  }
  const hits=lessonHits(node,docs,chunks,book);
  if(hits.length!==node.spans.length)throw Error('新版讲义出处不完整，已保留原学习本');
  const answer=drill?.example??lesson.text;
  const lead=drill?boardSections(answer)[0]:undefined;
  const frozen=freezeQuestionScope({
    notebookId:book,docIds:hits.map(h=>h.docId),docs,question:turn.question,
    jobId:turn.scope?.jobId??turn.requestId??turn.id,version:turn.scope?.version??0,
    now:turn.scope?.createdAt??turn.createdAt,scopeId:turn.scope?.scopeId??turn.id+'-lesson',
    queryId:turn.id+'-query',
  });
  const resolvedQuestion=[drill&&!drill.own?hits.map(h=>h.text).join('\n'):undefined,
    lead&&!lead.kind?lead.text:undefined].filter(Boolean).join('\n')||undefined;
  const {cleanAnswer,verification}=buildGroundedAnswer({question:turn.question,
    resolvedQuestion,answer,hits,docs,scope:frozen.scope,
    board:hasBoard(answer)||turn.board?'lesson':undefined});
  return {...turn,answer:cleanAnswer,hits,verification,
    ...(turn.scope?{scope:frozen.scope,scopeSummary:frozen.summary}:{}),
    ...(turn.drill&&drill?{drill:{...turn.drill,drill}}:{}),
    ...(turn.check && lesson.check && turn.check.question.id===old.check?.id
      ? {check:{...turn.check,question:lesson.check}}:{}),
  };
}

// 升级事务与旧标签续答共用此路径。只刷新同一学习本中的课程讲解，个人追问和已合入的新回合不动。
export function refreshCourseTurns(before:CourseInput['workspace'], after:CourseInput['workspace'],
  docs:Doc[],chunks:Chunk[],book:string,alreadyCurrent?:Set<QaTurn>){
  const g=before.guide,updated=after.guide;
  if(!g||!updated||g.id!==updated.id||!needsTeachingRefresh(before.study?.pack,after.study?.pack))return after.qaTurns;
  const prior=new Map(g.nodes.map(n=>[n.id,n])),refreshed=new Map(updated.nodes.map(n=>[n.id,n]));
  return after.qaTurns.map(turn=>{
    const ref=turn.guide;
    if(alreadyCurrent?.has(turn)||!ref?.fromPack||ref.role!=='teach'||ref.guideId!==g.id)return turn;
    const prev=prior.get(ref.nodeId),node=refreshed.get(ref.nodeId);
    return prev && node ? refreshTeaching(turn,prev,node,docs,chunks,book) : turn;
  });
}

// readCoursePack 为预览临时生成本号、题号和时间。两台设备从同一本升级时不能把这些随机值带进签名。
function rebind(q: QuizQuestion, old: QuizQuestion | undefined, book: string, key: string): QuizQuestion {
  const same = old?.stem === q.stem && old.answerText === q.answerText &&
    JSON.stringify(old.options) === JSON.stringify(q.options);
  const {citation} = q;
  return {...q, id: same ? old.id : 'guide-q-' + sourceContentHash(key),
    citation: citation.anchor ? {...citation,anchor:{...citation.anchor,notebookId:book}} : citation};
}

function updateLesson(node: GuideNode, old: GuideNode | undefined, book: string, edition: string): GuideNode {
  const result: GuideNode = {id: node.id, title: node.title, spans: node.spans};
  if (old?.mark !== undefined) result.mark = old.mark;
  if (old?.doneAt !== undefined) result.doneAt = old.doneAt;
  if (old?.laterDoneAt !== undefined) result.laterDoneAt = old.laterDoneAt;
  if (node.later) result.later = rebind(node.later, old?.later, book, edition + node.id + '/later');
  if (node.lesson) {
    result.lesson = node.lesson.check
      ? {...node.lesson, check: rebind(node.lesson.check, old?.lesson?.check, book, edition + node.id + '/check')}
      : node.lesson;
  }
  return result;
}

/** 仅接收已通过站内索引、字节校验和读包器的课包。仅替换课程内容，保留用户数据及内存笔迹索引。 */
export function upgradeCourse<T extends Book>(current: T, view: CoursePreview): T {
  const {workspace:ws,notebook} = current;
  const old = ws.study?.pack, next = view.workspace.study?.pack;
  if (!old || !next || old.id !== next.id || !(next.rev > old.rev)) return current;
  const g = ws.guide, route = view.workspace.guide;
  if (!g || !route || view.warnings.length || route.nodes.length > GUIDE_NODE_LIMIT)
    throw Error('课包未通过更新校验，原学习本已保留');
  const prior = new Map(g.nodes.map(n=>[n.id,n]));
  const ids = new Set(route.nodes.map(n=>n.id));
  if (ids.size !== route.nodes.length || g.nodes.some(n=>!ids.has(n.id)))
    throw Error('目录含自定义章节，已保留当前学习本');
  const nodes = route.nodes.map(n=>updateLesson(n,prior.get(n.id),notebook.id,next.id+'/'+next.rev+'/'));
  const sources = new Map(current.docs.map(d=>[d.id,d]));
  const official = new Set(view.docs.map(d=>d.id));
  const before = new Map(g.nodes.flatMap(n=>n.spans.map(s=>[s.docId,s.revisionId] as const)));
  const archive = [...(ws.sourceArchive??[])];
  const docs = view.docs.map(doc=>{
    const previous = sources.get(doc.id);
    if (previous && previous.readerText !== doc.readerText) {
      // 同名个人资料、改写过的章节不自动覆盖。旧引文仍可按原修订号回查。
      const knownBooklet=doc.id==='concept-review-'+old.id && needsTeachingRefresh(old,next)
        && reviewRevision.get(old.id)?.[old.rev]===previous.revisionId && !!previous.revisionId;
      if ((!knownBooklet && (!before.has(doc.id) || before.get(doc.id)!==previous.revisionId)) ||
          revisionIdForText(previous.id,previous.readerText)!==previous.revisionId)
        throw Error('资料已在本机改写，已保留当前学习本');
      const entry = createArchiveEntry(previous,notebook.id,notebook.updatedAt??notebook.createdAt,'课包更新',notebook.name);
      if (!archive.some(a=>isSameArchiveRevision(a,entry))) archive.push(entry);
    }
    return {...doc,addedAt:previous?.addedAt??notebook.createdAt};
  });
  docs.push(...current.docs.filter(d=>!official.has(d.id)));
  const chunks = [...view.chunks,...current.chunks.filter(c=>!official.has(c.docId))];
  const tree = normalizeSourceTree(ws.sourceTree);
  const fresh = normalizeSourceTree(view.workspace.sourceTree);
  const folders = [...tree.folders,...fresh.folders.filter(f=>!tree.folders.some(old=>old.id===f.id))];
  const place = {...tree.place};
  for (const [id,folder] of Object.entries(fresh.place)) if (!sources.has(id)) place[id]=folder;
  const checkedDocIds = [...ws.checkedDocIds];
  for (const id of official) if (!sources.has(id) && !checkedDocIds.includes(id)) checkedDocIds.push(id);
  const workspace = {...ws,checkedDocIds,guide:{...g,nodes},
    study:{...ws.study,pack:next,tip:view.workspace.study?.tip??ws.study?.tip},
    sourceTree:{...tree,folders,place},...(archive.length?{sourceArchive:archive}:{})};
  workspace.guide=normalizeStudy({...workspace,qaTurns:[]}).guide??workspace.guide;
  workspace.qaTurns=refreshCourseTurns(ws,workspace,docs,chunks,notebook.id);
  return {...current,docs,chunks,workspace};
}
