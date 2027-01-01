import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useXunye } from '../state/XunyeContext';
import { MAX_OUTGOING_BYTES, MAX_OUTGOING_CHARS } from '../lib/qaOutgoing';

import { MathText } from './MathText';
import { QaImageStrip } from './QaImageStrip';
import { MISTAKE_HEADING } from '../lib/mistakes';
import { readSettings } from '../lib/settings';
import { readGrants, bookKey, includesNotes } from '../lib/sendGrants';
import type { QaOutgoingPlan } from '../lib/qaOutgoing';

export function recipient(plan:QaOutgoingPlan) {
  return '浏览器直连 → '+(plan.model?.trim() || '当前模型');
}

export function Excerpts({plan}:{plan:QaOutgoingPlan}) {
  return <div className="qa-consent-excerpts">
    {plan.excerpts.map(e=><section key={e.index}>
      <b>《{e.docTitle}》</b>
      {[e.tableHeader,e.prevSentence,e.text,e.nextSentence].map((s,i)=>s&&<p key={i}><MathText text={s}/></p>)}
    </section>)}
  </div>;
}

export function QaConsentDialog() {
  const { qaConsent, removeConsentImage, server, activeNotebookId, setQaConsentWholeBook, confirmQaConsent, cancelQaConsent } = useXunye();
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = Boolean(qaConsent);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!visible || !element) return;
    element.showModal();
    element.querySelector<HTMLButtonElement>('.qa-consent-cancel')?.focus();
    return () => element.close();
  }, [visible]);

  if (!qaConsent) return null;
  const organize = qaConsent.kind === 'organize';
  const outline = qaConsent.kind !== 'qa';
  const whole = qaConsent.includeWholeBook;
  const count = qaConsent.excerptCount;
  const subject = outline ? '提纲要求' : '你的问题';
  const mode=readSettings().sendMode;
  const remember=mode==='book' && !outline && !whole && !qaConsent.confirmDraft;
  const first=remember && !readGrants().books.includes(bookKey(activeNotebookId,qaConsent.model??''));
  const purpose=qaConsent.purpose.startsWith('仅用于依据下列')
    ? (outline?'仅用于整理复习提纲。':whole?'仅用于依据整份资料整理本次回答。':'仅用于依据所列原文整理本次回答。') : qaConsent.purpose;

  return (
    <dialog
      ref={dialog}
      className="qa-consent popover"
      aria-modal="true"
      aria-labelledby="send-title"
      aria-describedby="send-summary"
      data-qa-consent={qaConsent.kind}
      data-payload-chars={qaConsent.contentChars}
      data-payload-bytes={qaConsent.bytes}
      onCancel={event => {
        event.preventDefault();
        cancelQaConsent();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom) cancelQaConsent();
      }}
    >
      <h2 id="send-title" className="t-section">{qaConsent.draft?'发给 AI 核对这张草稿？':first?'第一次把这本的内容发给 AI':organize?'发给 AI 建议归类？':outline ? '发给 AI 整理提纲？' : '发给 AI 整理回答？'}</h2>
      <div className="consent-body">
        <p id="send-summary" className="t-ui" data-consent-brief="true" aria-live="polite">
          {qaConsent.draft?purpose:qaConsent.images?.length && !qaConsent.problem && !qaConsent.previewOnly
            ? <>会发送{qaConsent.images.length===1?'这张题图':'这两张题图'}、你写的文字{count>0?'和 '+count+' 段相关原文':''}。</>
            : qaConsent.images?.length || qaConsent.lesson ? purpose : organize ? <>会发送 {count} 份资料的标题和每份最多 6 个小标题，不发送正文。</> : whole
            ? <>会发送{subject}和已勾选的 {count} 份资料全文。<strong>本次发送整份资料。</strong></>
            : qaConsent.step ? <>会把题干、当前步骤和 {count} 段相关原文发给 AI，不发整份资料。</>
            : <>会发送{subject}{count>0?'和 '+count+' 段相关原文':''}，不发整份资料。</>}
          {includesNotes(qaConsent) && ' 含你选中的笔记。'}
          {!!qaConsent.background?.length && " 还会发送选中的 AI 上文。"}
          {qaConsent.thinking && <strong> 本次使用深度思考，扣 1 次。</strong>}
          {first && !qaConsent.lesson && ' 这本以后直接发，设置里可以改回每次问。'}
        </p>
        {!!qaConsent.mistakes?.length && <p className="t-meta">附上本学习本的 {qaConsent.mistakes.length} 条未掌握错因，可在「看内容」中核对。</p>}
        {qaConsent.images?.length ? <QaImageStrip images={qaConsent.images} remove={removeConsentImage} consent count={0}/> : null}
        {!!qaConsent.sourceTitles?.length && <div className="qa-consent-scope">
          {qaConsent.sourceTitles.map((title,i)=><span key={i}>《{title}》</span>)}
        </div>}
        {qaConsent.tooLarge && (
          <div className="notice qa-consent-limit" role="alert" data-consent-limit="true">
            {qaConsent.excessChars > 0 &&
              `含问题与系统提示共 ${qaConsent.contentChars} 个字符，超过 ${MAX_OUTGOING_CHARS} 字符上限 ${qaConsent.excessChars} 个字符。`}
            {qaConsent.excessBytes > 0 &&
              `共 ${qaConsent.bytes} 字节，超过 ${MAX_OUTGOING_BYTES} 字节上限 ${qaConsent.excessBytes} 字节。`}
            {whole ? '取消勾选“发送整份资料”就能改回相关片段。' : '请缩短问题、减少勾选的资料，或只看原文。'}
          </div>
        )}
        <details data-consent-details="true">
          <summary>看内容</summary>
          <dl className="qa-consent-fields">
            <div className="qa-consent-field">
              <dt className="t-meta">将发送的问题</dt>
              <dd className="qa-consent-question" data-consent-question="true">
                <MathText text={qaConsent.sendQuestion}/>
                {qaConsent.resolved && qaConsent.originalQuestion !== qaConsent.sendQuestion && (
                  <span className="t-meta qa-consent-original">
                    （原问：{qaConsent.originalQuestion}）
                  </span>
                )}
              </dd>
            </div>
            <div className="qa-consent-field">
              <dt className="t-meta">发送数量</dt>
              <dd data-consent-summary="true">
                <span className="mono" data-consent-count="true">
                  {qaConsent.excerptCount}
                </span>{' '}
                {qaConsent.includeWholeBook ? '份资料全文' : '个具体片段'}，合计 <span className="mono">{qaConsent.totalChars}</span> 字
                {!qaConsent.includeWholeBook && '（含正文、邻句与补充表头）'}
                {!outline && `，问法为${qaConsent.modeLabel}`}
              </dd>
            </div>
            <div className="qa-consent-field">
              <dt className="t-meta">接收方</dt>
              <dd data-consent-recipient="true">{recipient(qaConsent)}</dd>
            </div>
            <div className="qa-consent-field">
              <dt className="t-meta">用途</dt>
              <dd data-consent-purpose="true">{purpose}</dd>
            </div>
          </dl>
          {!!qaConsent.mistakes?.length && <div className="qa-consent-scope" data-mistakes><b>{MISTAKE_HEADING}</b>
            {qaConsent.mistakes.map((wrong,i)=><p key={i}><MathText text={wrong}/></p>)}</div>}
          {!!qaConsent.requirements?.length && <div className="qa-consent-scope">
            <b>学法{qaConsent.previewOnly?'（仅在解答时发送）':''}</b>
            {qaConsent.requirements.map((value,i)=><p key={i}>{value}</p>)}</div>}
          {qaConsent.problem && <div className="qa-consent-scope">
            <b>题面与作答</b><p><MathText text={qaConsent.problem}/></p>
          </div>}
          {qaConsent.step && <div className="qa-consent-scope" data-consent-step="true">
            <b>当前题目与步骤</b><p><MathText text={qaConsent.step}/></p>
          </div>}
          {qaConsent.background?.map((text,i)=><div key={i} data-ai-background>
            <b>用户选中的上文，AI 生成，不是依据</b><p>{text}</p></div>)}
          {!!qaConsent.checkedDocCount && <label className="qa-consent-whole">
            <input type="checkbox" data-consent-whole="true" checked={whole}
              disabled={!qaConsent.checkedDocCount}
              onChange={event => {
                setQaConsentWholeBook(event.target.checked);
              }} />
            <span>发送整份资料
              <span className="t-meta qa-consent-original">仅限这一问的资料范围。下次发送全文仍会询问。</span>
            </span>
          </label>}
          <div className="qa-consent-excerpts">
            <div className="t-meta">
              {qaConsent.includeWholeBook ? '整份资料清单' : organize?'要发送的标题':'要发送的原文'}（共 <span className="mono">{qaConsent.excerptCount}</span> {qaConsent.includeWholeBook ? '份' : '个'}）
            </div>
            <ol className="qa-consent-list">
              {qaConsent.excerpts.map((item) => (
                <li
                  key={`${item.index}-${item.docId}`}
                  className="qa-consent-excerpt"
                  data-consent-excerpt={item.index}
                  data-consent-chars={item.chars}
                  data-consent-markers={JSON.stringify(item.markers)}
                >
                  {item.docId.startsWith("note-src-") && <span>〔用户笔记〕</span>}
                  <div className="t-meta qa-consent-excerpt-head">
                    <span className="mono">[{item.index}]</span> 《{item.docTitle}》
                    {item.heading ? ` · ${item.heading}` : ''}
                    {item.locator && !qaConsent.includeWholeBook ? ` · ${item.locator}` : ''}
                    {item.docType ? ` · ${item.docTitle}.${item.docType}` : ''}
                    {typeof item.revisionNo === 'number' ? ` · v${item.revisionNo}` : ''}
                    {' · '}
                    <span className="mono">{item.chars}</span> 字
                  </div>
                  <div className="qa-consent-quote t-meta">短引句：<MathText text={item.quote}/></div>
                  {item.tableHeader && (
                    <div className="qa-consent-extra t-meta" data-consent-table-header="true">
                      补充表头：<span data-consent-header-text="true"><MathText text={item.tableHeader}/></span>
                    </div>
                  )}
                  {item.prevSentence && (
                    <div className="qa-consent-extra t-meta" data-consent-neighbor="prev">
                      上文邻句：<span data-consent-neighbor-text="prev"><MathText text={item.prevSentence}/></span>
                    </div>
                  )}
                  {item.nextSentence && (
                    <div className="qa-consent-extra t-meta" data-consent-neighbor="next">
                      下文邻句：<span data-consent-neighbor-text="next"><MathText text={item.nextSentence}/></span>
                    </div>
                  )}
                  <div className="qa-consent-text"><MathText text={item.text}/></div>
                </li>
              ))}
            </ol>
          </div>
          <p className="t-meta">另附艾老师固定的讲解规则。</p>
        </details>
      </div>
      <div className="qa-consent-actions">
        <button type="button" className="btn qa-consent-cancel" onClick={cancelQaConsent}>
          {mode==='always'?'取消':'先不发'}
        </button>
        {mode==='always' && !outline && !qaConsent.confirmDraft && !qaConsent.lesson && server.model && !whole && !qaConsent.tooLarge &&
          <button type="button" className="btn" data-consent-book data-tip="记在这台设备上，可在设置中收回"
            onClick={()=>confirmQaConsent(true)}>发送，这本不再问</button>}
        <button type="button" className="btn btn-primary qa-consent-confirm"
          disabled={qaConsent.tooLarge} onClick={() => confirmQaConsent(remember)}>
          发送
        </button>
      </div>
    </dialog>
  );
}
