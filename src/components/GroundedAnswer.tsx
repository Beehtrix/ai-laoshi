import { useId, type ReactNode } from 'react';
import { citationFromEvidence } from '../lib/citation';
import type { AnswerClaim, Citation, TurnVerification } from '../lib/types';
import { useXunye } from '../state/XunyeContext';
import { CitationChip } from './CitationChip';
import { BoardAnswer } from './BoardAnswer';
import { hasBoard } from '../lib/board';
import { MathText } from './MathText';
import { visibleClaims } from '../lib/groundedAnswer';
import { currentPractice } from '../lib/practiceLog';
import { mathSpans, protectMath } from '../lib/mathText';

function summaryText(items: AnswerClaim[]) {
  const labels = new Map<string, number>();
  let count = 0;
  for (const item of items) {
    if (!item.statusLabel) continue;
    count++;
    const name = item.status === 'withdrawn' ? '已撤回' :
      item.statusLabel === '附原句可对照' ? '附原句' : item.statusLabel;
    labels.set(name, (labels.get(name) ?? 0) + 1);
  }
  if (!count) return '';
  if (labels.get('附原句') === count) return '每句都附了原句，点角标对照。';
  return [count + ' 句', ...Array.from(labels, ([label, n]) => n + ' 句' + label)].join(' · ');
}

function Sentence({ item, hits }: { item: AnswerClaim; hits: Citation[] }) {
  const { openCitation } = useXunye();
  let occurrence = 0;
  const { masked, restore } = protectMath(item.text);
  const tokens = masked.split(/(\[\d+\]|\*\*)/g);
  const nodes: ReactNode[] = [];
  let bold: ReactNode[] | undefined;
  const indices = hits.map(hit => hit.index);
  function chip(token: string, key: number) {
    // 一个编号可以重复出现，必须按当前句中出现的顺序取证据。
    const ev = item.evidence[occurrence++];
    const hit = ev && hits.find(h => h.index === Number(token.slice(1, -1)) && h.index === ev.index && h.docId === ev.docId);
    if (!hit) return token;
    const citation = ev.quote ? citationFromEvidence(hit, ev) ?? hit : hit;
    return <CitationChip key={key} citation={citation} validIndices={indices}
      label={`引用 ${ev.index}，${hit.docTitle}，${ev.quote || '原句待对照'}`}
      onJump={c => openCitation(c, { validIndices: indices, returnToQa: true })} />;
  }
  const isChip = (s: string) => /^\[\d+\]$/.test(s);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token === '**') {
      if (bold) {
        nodes.push(<strong key={i}>{bold}</strong>);
        bold = undefined;
      } else bold = [];
      continue;
    }
    const target = bold ?? nodes;
    if (isChip(token)) {
      target.push(chip(token, i));
      continue;
    }
    const value = restore(token);
    const last = mathSpans(value).at(-1);
    if (last?.display && !value.slice(last.end).trim() && isChip(tokens[i + 1])) {
      const before = value.slice(0, last.start);
      if (before) target.push(<MathText key={i} text={before} />);
      const refs: ReactNode[] = [];
      const id = i;
      while (isChip(tokens[i + 1])) {
        i++;
        refs.push(chip(tokens[i], i));
        if (!tokens[i + 1] && isChip(tokens[i + 2])) i++;
      }
      const tail = tokens[i + 1]?.match(/^[。？！,.，；;!?]+/)?.[0] ?? '';
      if (tail) tokens[i + 1] = tokens[i + 1].slice(tail.length);
      target.push(
        <span key={'eq-' + id} className="grounded-equation">
          <MathText text={value.slice(last.start, last.end)} />
          <span className="grounded-equation-refs">{refs}{tail}</span>
        </span>,
      );
    } else {
      target.push(<MathText key={i} text={value} />);
    }
  }
  if (bold) nodes.push('**', ...bold);
  const showLabel = item.status === 'withdrawn' || item.statusLabel === '原句待对照';
  return (
    <span className="grounded-sentence" data-claim-id={item.id} data-claim-kind={item.kind} data-claim-status={item.status}
      data-no-source={item.statusLabel === '未标出处' || undefined}>
      {item.kind==='supplement' && <span className="grounded-label">AI 补充 · 不在你的资料里 </span>}
      {nodes}
      {showLabel && <span className="grounded-label">{item.status === 'withdrawn' && item.statusLabel !== '算式不符' ? '已撤回，' : ''}{item.statusLabel}</span>}
      {item.note && item.refs.length > 0 && <span className="grounded-label grounded-number">{item.note}</span>}
    </span>
  );
}

function prose(items: AnswerClaim[], hits: Citation[]) {
  const lines = new Map<number, AnswerClaim[]>();
  for (const item of items) {
    const line = item.block?.line ?? item.order;
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line)!.push(item);
  }
  const result: ReactNode[] = [];
  let list: ReactNode[] = [];
  let listKind: 'ol' | 'ul' | undefined;
  function endList() {
    if (listKind) {
      const List = listKind;
      result.push(<List key={'list-' + result.length}>{list}</List>);
      listKind = undefined;
      list = [];
    }
  }
  for (const [line, group] of lines) {
    const kind = group[0].block?.kind;
    const content = group.map(item => <Sentence key={item.id} item={item} hits={hits} />);
    if (kind !== listKind) endList();
    if (kind === 'ul' || kind === 'ol') {
      listKind = kind;
      list.push(<li key={line}>{content}</li>);
    } else if (kind === 'h') {
      result.push(<h4 key={line}>{content}</h4>);
    } else {
      const text = group.map(item => item.text).join('').replace(/\[\d+\]|\*\*/g, '').trim();
      const lead = result.length === 0 && group.length === 1 && Array.from(text).length <= 60;
      const style = group[0].kind === 'missing' ? 'grounded-gap' : lead ? 'answer-lead' : undefined;
      result.push(<p key={line} className={style}>{content}</p>);
    }
  }
  endList();
  return result;
}

export function GroundedAnswer({ verification, hits, board, showUncited = false }: {
  board?: string;
  verification: TurnVerification; hits: Citation[]; showUncited?: boolean;
}) {
  const answerId = useId();
  const items = visibleClaims(verification.items, !!currentPractice(useXunye().ws));
  return (
    <div className="grounded" data-qa-verification="true" data-engine="grounded-v2">
      {verification.refusal && <p className="notice" data-qa-refusal="true">{verification.refusalText}</p>}
      <div className="qa-answer t-body" id={answerId} data-show-uncited={showUncited}>
        {board && hasBoard(board)
          ? <BoardAnswer text={board} items={items} render={item=><Sentence key={item.id} item={item} hits={hits}/>}/>
          : prose(items, hits)}
      </div>
    </div>
  );
}

export function GroundedDetails({ verification }: { verification: TurnVerification }) {
  const items = visibleClaims(verification.items, !!currentPractice(useXunye().ws));
  return (
    <details className="grounded-details">
      <summary>逐句对照</summary>
      <p className="t-meta" data-verification-summary="true">{summaryText(items)}</p>
      <ol>
        {items.map(item => (
          <li key={item.id}>
            <div><MathText text={item.text} /> {item.statusLabel && <span>（{item.statusLabel}）</span>}{item.note && item.refs.length > 0 && <span>（{item.note}）</span>}</div>
            {item.evidence.map((ev, i) => (
              <div key={i} className="grounded-source">
                [{ev.index}] 《{ev.docTitle}》{ev.revisionNo && ` v${ev.revisionNo}`}
                {ev.locator && ` · ${ev.locator}`} {ev.quote ? <>“<MathText text={ev.quote} />”</> : '原句待对照'}
              </div>
            ))}
          </li>
        ))}
      </ol>
    </details>
  );
}
