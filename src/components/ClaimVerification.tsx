import { MathText } from './MathText';
import { studyNotice } from '../lib/studyCopy';
import type {
  Citation,
  ClaimCheckResult,
  ClaimEvidenceRef,
  AnswerClaimStatus as ClaimStatus,
  TurnVerification,
  AnswerClaim as VerifiedClaim,
} from '../lib/types';
import { citationFromEvidence } from '../lib/citation';
import { CitationChip } from './CitationChip';

// 旧档只读展示，直接使用当时保存的计数。
function verificationSummaryText(verification: TurnVerification): string {
  const { verified, checking, conflict, withdrawn } = verification.counts;
  return `已核对 ${verified} · 核对中 ${checking} · 证据冲突 ${conflict} · 已撤回 ${withdrawn}`;
}

function statusTagClass(status: ClaimStatus): string {
  if (status === 'verified') return 'tag tag-ok';
  if (status === 'conflict') return 'tag tag-mark';
  if (status === 'withdrawn') return 'tag tag-weak';
  return 'tag tag-sunken';
}

function checkStatusLabel(status: ClaimCheckResult): string {
  if (status === 'pass') return '通过';
  if (status === 'fail') return '未通过';
  if (status === 'checking') return '核对中';
  return '未涉及';
}

function MissingAndFix({ item }: { item: VerifiedClaim }) {
  if (item.missing.length === 0 && item.howToFix.length === 0) return null;
  return (
    <div className="claim-missing" data-claim-missing="true">
      {item.missing.length > 0 && (
        <div className="claim-missing-row">
          <span className="t-meta claim-missing-label">缺什么：</span>
          <span className="claim-missing-text">{item.missing.join('；')}</span>
        </div>
      )}
      {item.howToFix.length > 0 && (
        <div className="claim-missing-row">
          <span className="t-meta claim-missing-label">补齐办法：</span>
          <span className="claim-missing-text">{item.howToFix.join('；')}</span>
        </div>
      )}
    </div>
  );
}

function ConflictSourceRow({
  ev,
  role,
  hits,
}: {
  ev: ClaimEvidenceRef;
  role: 'support' | 'oppose';
  hits?: Citation[];
}) {
  const baseCitation = hits?.find((hit) => hit.index === ev.index);
  const citation = citationFromEvidence(baseCitation, ev);
  const validIndices = hits
    ?.map((hit) => hit.index)
    .filter((index): index is number => typeof index === 'number');
  const docType = ev.docType ?? baseCitation?.docType ?? baseCitation?.snapshot?.docType;
  const docLabel =
    docType && !ev.docTitle.toLowerCase().endsWith(`.${docType.toLowerCase()}`)
      ? `${ev.docTitle}.${docType}`
      : ev.docTitle;
  return (
    <div
      className="claim-source"
      data-conflict-role={role}
      data-conflict-source-index={ev.index}
    >
      <div className="claim-source-head">
        <span className="t-meta">
          {role === 'support' ? '支持方' : '反对方'} [{ev.index}] 《{docLabel}》
          {ev.heading ? ` · ${ev.heading}` : ''}
          {ev.locator ? ` · ${ev.locator}` : ''}
          {typeof ev.revisionNo === 'number' ? ` · v${ev.revisionNo}` : ''}
        </span>
        {citation && (
          <span className="claim-source-cite" data-conflict-source-cite={ev.index}>
            <CitationChip citation={citation} validIndices={validIndices} />
          </span>
        )}
      </div>
      <p className="claim-source-quote">“<MathText text={ev.quote}/>”</p>
    </div>
  );
}

function ClaimItem({ item, hits }: { item: VerifiedClaim; hits?: Citation[] }) {
  const hasConflict = item.status === 'conflict';
  return (
    <div
      className={`claim-item claim-item-${item.status}`}
      data-claim-id={item.id}
      data-claim-kind={item.kind}
      data-claim-status={item.status}
      data-claim-label={item.kindLabel}
    >
      <p className="claim-text"><MathText text={item.text}/></p>
      <div className="claim-tags">
        <span className="tag tag-outline">{item.kindLabel}</span>
        <span className={statusTagClass(item.status)} data-claim-status-tag="true">
          {studyNotice(item.statusLabel)}
        </span>
        {item.refs.length > 0 && (
          <span className="mono t-meta claim-refs">{item.refs.map((ref) => `[${ref}]`).join(' ')}</span>
        )}
      </div>
      {item.incomplete && (
        <div className="t-meta claim-note">核对中：文本流未结束或句子不完整，暂不当作结论。</div>
      )}
      {item.note && !item.incomplete && <div className="t-meta claim-note">{item.note}</div>}
      {hasConflict && (
        <div className="claim-conflict-sources" data-claim-conflict-sources="true">
          <div className="t-meta claim-subhead">冲突双方出处（均保留，可点回原文）</div>
          {item.evidence.map((ev) => (
            <ConflictSourceRow
              key={`support-${ev.index}-${ev.anchor?.start ?? ev.quote}`}
              ev={ev}
              role="support"
              hits={hits}
            />
          ))}
          {item.conflictEvidence.map((ev) => (
            <ConflictSourceRow
              key={`oppose-${ev.index}-${ev.anchor?.start ?? ev.quote}`}
              ev={ev}
              role="oppose"
              hits={hits}
            />
          ))}
        </div>
      )}
      {item.recomputed && item.recomputed.length > 0 && (
        <div className="claim-recomputed" data-claim-recomputed="true">
          {item.recomputed.map((entry, i) => (
            <div className="t-meta" key={i}>
              重新计算 {entry.label}：<span className="claim-recomputed-value">{entry.value}</span>（{studyNotice(entry.detail)}）
            </div>
          ))}
        </div>
      )}
      <MissingAndFix item={item} />
      {!hasConflict && item.evidence.length > 0 && (
        <div className="t-meta claim-evidence">
          依据：
          {item.evidence
            .map(
              (ev) =>
                `[${ev.index}] 《${ev.docTitle}》${ev.locator ? ` · ${ev.locator}` : ''}`,
            )
            .join('；')}
        </div>
      )}
      <details className="claim-checks">
        <summary className="t-meta">查看原句、对象、正反意思、单位、时间和计算过程</summary>
        <ul className="claim-check-list">
          {item.checks.map((check) => (
            <li
              key={check.key}
              className="claim-check-row"
              data-check-key={check.key}
              data-check-status={check.status}
            >
              <span className="claim-check-label">
                {studyNotice(check.label)}：{checkStatusLabel(check.status)}
              </span>
              <span className="t-meta claim-check-detail">{studyNotice(check.detail)}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

// 联网回答的逐句核验正文：保留完整原句，撤回项不混作可用结论，冲突双方出处同屏保留
export function VerifiedAnswer({
  verification,
  hits,
}: {
  verification: TurnVerification;
  hits?: Citation[];
}) {
  const usable = verification.items.filter((item) => item.status !== 'withdrawn');
  const withdrawn = verification.items.filter((item) => item.status === 'withdrawn');
  return (
    <div className="qa-verification" data-qa-verification="true">
      <div className="t-meta qa-verification-summary" data-verification-summary="true">
        逐句对照　{verificationSummaryText(verification)}
      </div>
      {verification.refusal && (
        <div className="notice notice-strong qa-refusal" data-qa-refusal="true">
          {verification.refusalText}
        </div>
      )}
      {verification.conflictNotice && (
        <div className="notice qa-conflict-notice" data-qa-conflict-notice="true">
          {verification.conflictNotice}
        </div>
      )}
      <div className="qa-answer t-body" data-qa-verified-answer="true">
        {usable.length > 0 && (
          <div className="claim-group" data-claim-group="usable">
            <div className="t-meta claim-group-title">可用结论（逐句核对）</div>
            {usable.map((item) => (
              <ClaimItem key={item.id} item={item} hits={hits} />
            ))}
          </div>
        )}
        {withdrawn.length > 0 && (
          <div className="claim-group claim-group-withdrawn" data-claim-group="withdrawn">
            <div className="t-meta claim-group-title">已撤回 · 不作为答案</div>
            {withdrawn.map((item) => (
              <ClaimItem key={item.id} item={item} hits={hits} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// 本地原文检索结果只做简短核验摘要；仅异常项展开明细，避免与摘录卡重复
export function LocalVerificationMeta({
  verification,
  hits,
}: {
  verification?: TurnVerification;
  hits?: Citation[];
}) {
  if (!verification || verification.items.length === 0) return null;
  const issues = verification.items.filter((item) => item.status !== 'verified');
  return (
    <div
      className="qa-local-verification"
      data-qa-local-verification="true"
      data-verification-summary="true"
    >
      <div className="t-meta">逐句对照　{verificationSummaryText(verification)}</div>
      {verification.refusal && (
        <div className="notice notice-strong" data-qa-refusal="true">
          {verification.refusalText}
        </div>
      )}
      {verification.conflictNotice && (
        <div className="notice qa-conflict-notice" data-qa-conflict-notice="true">
          {verification.conflictNotice}
        </div>
      )}
      {issues.map((item) => (
        <ClaimItem key={item.id} item={item} hits={hits} />
      ))}
    </div>
  );
}
