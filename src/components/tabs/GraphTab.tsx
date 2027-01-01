import { MathText } from '../MathText';
import { NetworkGraph } from '../NetworkGraph';
import type { NetNode } from '../../lib/conceptNetwork';
import { useCallback, useMemo, useRef, useState } from 'react';
import { studyNotice } from '../../lib/studyCopy';
import { createSourceAnchor } from '../../lib/sourceAnchor';
import {
  buildKnowledgeGraph, collectWeakRecords, layoutKnowledgeGraph, linkWeakRecordsToGraph,
} from '../../lib/knowledgeGraph';
import { downloadText, serializeGraphOutline } from '../../lib/export';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { buildVariantWeakSegment, linkWrongGroupsToGraph } from '../../lib/wrongReview';
import { useXunye } from '../../state/XunyeContext';
import { KnowledgeMap, type GraphSelection } from '../KnowledgeMap';
import type { GraphApi } from '../graphCamera';
import type { MapNode } from '../../lib/knowledgePoints';
import { exportGraphImage } from '../graphImage';
import { IconMore } from '../Icons';
import { useDismiss } from '../../lib/useDismiss';

export function GraphTab({ tabId }: {tabId:string}) {
  const { docs, chunks, ws, activeNotebookId, setTabState, setAllChecked, pickFiles, openReader,
    saveSelectionToNote, mutateWs, ensureTab, showToast, wrongAnswerIndex,
    openSourceAnchor, openVariantQuiz, checkConceptVariant } = useXunye();
  const phone = useMediaQuery('(max-width: 600px)');
  const mode = phone ? 'map' : ws.tabStates[tabId]?.graphMode ?? 'network';
  const switchTo = (next:'network'|'map') => {
    if(next===mode)return;
    setTabState(tabId,{graphMode:next});
    requestAnimationFrame(()=>page.current?.querySelector<HTMLElement>('.graph-viewport')?.focus({preventScroll:true}));
  };
  const page = useRef<HTMLDivElement>(null);
  const api = useRef<GraphApi>(null);
  const tools = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const dismiss = useCallback(()=>setMenu(false),[]);
  useDismiss(menu,tools,dismiss);
  const [selection, select] = useState<GraphSelection>();
  const [zoom, setZoom] = useState(1);
  const checkedSet = useMemo(() => new Set(ws.checkedDocIds), [ws.checkedDocIds]);
  const activeDocs = useMemo(
    () => docs.filter((doc) => checkedSet.has(doc.id)),
    [docs, checkedSet],
  );
  const activeChunks = useMemo(
    () => chunks.filter((chunk) => checkedSet.has(chunk.docId)),
    [chunks, checkedSet],
  );

  const model = useMemo(
    () => buildKnowledgeGraph(activeDocs, activeChunks, '已勾选资料'),
    [activeDocs, activeChunks],
  );
  const weakRecords = useMemo(() => collectWeakRecords(ws.qaTurns), [ws.qaTurns]);
  const weakLink = useMemo(
    () => linkWeakRecordsToGraph(model, weakRecords),
    [model, weakRecords],
  );
  const weakCountMap = useMemo(() => {
    const map: Record<string, number> = {};
    for (const node of model.nodes) {
      const count = weakLink.byNode[node.id]?.length ?? 0;
      if (count > 0) map[node.id] = count;
    }
    return map;
  }, [model, weakLink]);
  const handleExportOutline = () => {
    const layout = layoutKnowledgeGraph(model,{ weakCounts:weakCountMap });
    const weakByNode: Record<string, string[]> = {};
    for (const [nodeId, records] of Object.entries(weakLink.byNode)) {
      if (!records || records.length === 0) continue;
      weakByNode[nodeId] = records.map((record) => {
        const detail = record.detail ? `：${record.detail}` : '';
        return `${record.text}${record.statusLabel ? `（${record.statusLabel}${detail}）` : ''}`;
      });
    }
    const text = serializeGraphOutline(model, layout, {
      docs,
      chunks,
      weakByNode,
      now: Date.now(),
      provenance: 'local_compose',
    });
    downloadText('知识图谱_文字大纲.md', text);
    showToast('已导出图谱文字大纲（含来源版本索引与段外标记）');
  };


  const wrongLink = useMemo(()=>linkWrongGroupsToGraph(model.nodes, wrongAnswerIndex.activeGroups),[model, wrongAnswerIndex]);
  function records(node:MapNode) {
    const key = model.nodes.find(n=>n.chunkId && n.chunkId===node.chunkId && n.kind==='section')?.id;
    const match = node.kind==='doc' ? node.id : key ?? node.id;
    const wrong = wrongLink.byNode[match] ?? wrongAnswerIndex.activeGroups.filter(g=>g.docId===node.docId&&g.chunkId===node.chunkId);
    const weak = weakLink.byNode[match] ?? [];
    return {wrong,weak};
  }
  function weak(node:NetNode) {
    const key=model.nodes.find(n=>n.id===node.id || (node.chunkId && n.chunkId===node.chunkId && n.kind===node.kind))?.id ?? node.id;
    if(weakCountMap[key] || wrongLink.counts[key])return true;
    return wrongAnswerIndex.activeGroups.some(g=>node.kind==='term' ? g.concept===node.label
      : g.docId===node.docId && (node.kind==='doc' || node.label===g.heading || g.chunkId===node.chunkId));
  }
  function marker(node:MapNode) {
    const {wrong,weak}=records(node);
    const nodeWrong=wrong.length;
    return (nodeWrong||weak.length) ? <span className={phone?'tree-wrong-mark':'g-wrong-vline'}
      data-wrong-node={node.id} data-wrong-count={nodeWrong} aria-label={nodeWrong+' 条错题，'+weak.length+' 条薄弱记录'}>!</span> : null;
  }
  function actions(node:MapNode){
    const doc = activeDocs.find(d=>d.id===node.docId);
    const point = node.point;
    const pos = point && doc && doc.readerText.slice(point.start,point.end)===point.quote
      ? createSourceAnchor(doc,activeNotebookId,point.start,point.end) : null;
    const {wrong:selectedWrongGroups,weak:selectedWeakRecords}=records(node);
    const source=()=>{
      if(pos)openSourceAnchor(pos);
      else if(!point && doc)openReader(doc.id,node.chunkId);
      else showToast('资料已变化，请重新打开图谱');
    };
    const ask=()=>{
      const target=point?.title==='公式'?point.text:node.label;
      mutateWs(prev=>({...prev,qaDraft:'《'+doc?.title+'》里，“'+target+'”是什么意思？'}));
      ensureTab('qa');
      requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('.qa-textarea')?.focus());
    };
    return <>
      <div className="point-actions">
        <button className="btn-link" data-point-source onClick={source}>看原文</button>
        <button className="btn-link" data-point-ask onClick={ask}>去提问</button>
        {point && doc && <details><summary aria-label="更多知识点操作"><IconMore size={16}/></summary>
          <button type="button" className="btn-link" disabled={!pos} onClick={()=>
            saveSelectionToNote(doc.id,point.chunkId,point.quote,undefined,pos)}>存到笔记</button></details>}
      </div>
      {selectedWeakRecords.length > 0 && (
        <div className="graph-weak-panel" data-graph-weak-panel>
          <h3 className="graph-weak-title">与原句薄弱记录相连</h3>
          <ul className="graph-weak-list">
            {selectedWeakRecords.slice(0, 4).map((record) => (
              <li key={record.id} className="graph-weak-item">
                <span className="graph-weak-badge">原句薄弱</span>
                <span className="graph-weak-text">{record.text}</span>
                <span className="t-meta graph-weak-detail">
                  {studyNotice(record.statusLabel ?? '')}
                  {record.detail ? ` · ${studyNotice(record.detail)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {selectedWrongGroups.length > 0 && (
        <div className="graph-wrong-panel" data-graph-wrong-panel>
          <h3 className="graph-wrong-title">错题待复习 · 同版原句</h3>
          <ul className="graph-wrong-list">
            {selectedWrongGroups.slice(0, 4).map((group) => {
              const canVariant =
                buildVariantWeakSegment(group).enabled &&
                checkConceptVariant(group).enabled;
              const canOriginal = Boolean(
                group.valid && group.sameRevision && group.anchor,
              );
              return (
                <li
                  key={group.key}
                  className="graph-wrong-item"
                  data-wrong-cause={group.cause.kind}
                  data-consecutive-wrong={
                    group.consecutiveWrong >= 2
                      ? String(group.consecutiveWrong)
                      : undefined
                  }
                >
                  <div className="graph-wrong-item-head">
                    <span className="graph-wrong-badge" data-wrong-cause={group.cause.kind}>
                      {group.cause.label}
                    </span>
                    <span className="graph-wrong-concept">{group.concept}</span>
                    {group.consecutiveWrong >= 2 && (
                      <span className="tag tag-weak">
                        连续错 {group.consecutiveWrong} 次
                      </span>
                    )}
                    <span className="t-meta">待复习 {group.count}</span>
                  </div>
                  <p className="t-small graph-wrong-quote"><MathText text={group.quote}/></p>
                  <p className="t-meta">
                    标准答案：<MathText text={group.standardAnswerLabel}/> · 你的选择：
                    <MathText text={group.latest.userChoiceLabel}/>
                  </p>
                  <p className="t-meta">
                    同版原句：{group.docTitle} · v{group.revisionNo ?? '—'} · 第{' '}
                    {group.paragraphNo ?? '—'} 段
                  </p>
                  <div className="graph-wrong-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-wrong-action="original"
                      disabled={!canOriginal}
                      data-tip={
                        canOriginal
                          ? '在阅读器打开同版原句'
                          : group.invalidReason ?? '同版原句不可定位'
                      }
                      onClick={() => {
                        if (canOriginal && group.anchor) openSourceAnchor(group.anchor);
                      }}
                    >
                      看原句
                    </button>
                    {canVariant && (<button
                      type="button"
                      className="btn btn-sm"
                      data-wrong-action="variant"
                      disabled={!canVariant}
                      data-tip={
                        canVariant
                          ? '基于同一原句出变式题'
                          : group.invalidReason ?? '同版原句不可定位，变式入口已禁用'
                      }
                      onClick={() => {
                        if (canVariant) openVariantQuiz(group);
                      }}
                    >
                      换一道再试
                    </button>)}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

    </>;
  }
  async function savePng(){
    dismiss();
    try { await exportGraphImage(page.current!);showToast('已导出图谱 PNG'); }
    catch { showToast('图谱导出失败，请稍后重试'); }
  }
  const chart = {docs:activeDocs,chunks:activeChunks,phone,selection,select,onZoom:setZoom,marker,actions};
  if (!activeDocs.length) return <div className="graph-page emptystate">
    <p>{docs.length?'先选择要看的资料':'导入一份资料即可查看图谱'}</p>
    <button className="btn" onClick={()=>docs.length?setAllChecked(true):pickFiles()}>{docs.length?'选择全部':'添加资料'}</button>
  </div>;
  return <div ref={page} className="graph-page" data-selection={selection?.id} data-tab={tabId}>
    {mode==='network'
      ? <NetworkGraph key={'net:'+ws.checkedDocIds.join('|')} {...chart} ref={api} weak={weak} expand={()=>switchTo('map')}/>
      : <KnowledgeMap key={'map:'+ws.checkedDocIds.join('|')} {...chart} ref={api}/>}
    <div className="graph-controls" role="group" aria-label="图谱控件">
      {!phone && <button type="button" data-graph-mode="network" aria-pressed={mode==='network'} onClick={()=>switchTo('network')}>关系</button>}
      <button type="button" data-graph-mode="map" aria-pressed={mode==='map'} onClick={()=>switchTo('map')}>展开</button>
      <button type="button" aria-label="缩小" onClick={()=>api.current?.zoom(1/1.15)}>−</button>
      <span className="mono">{Math.round(zoom*100)}%</span>
      <button type="button" aria-label="放大" onClick={()=>api.current?.zoom(1.15)}>＋</button>
      <button type="button" onClick={()=>api.current?.fit()}>适应</button>
      <div className="graph-tools" ref={tools}>
        <button type="button" data-graph-menu aria-label="图谱选项" aria-expanded={menu} onClick={()=>setMenu(!menu)}><IconMore size={18}/></button>
        {menu && <div className="menu popover">
          <button type="button" className="menu-item" onClick={savePng}>导出 PNG</button>
          <button type="button" className="menu-item" onClick={()=>{dismiss();handleExportOutline()}}>导出文字大纲</button>
          <details><summary>颜色说明</summary><p className="t-small">深色代表资料，灰色代表章节和概念，红色代表错题或待核对的原句。</p></details>
        </div>}
      </div>
    </div>
  </div>;
}
