import { useContext, useId, useState, useSyncExternalStore } from 'react';
import { StudyPrefsContext } from '../state/StudyPrefsContext';
import { readScoreTier, setScoreTier, subscribeScoreTier, tierCounts, type ScoreTier, type TierNode } from '../lib/scoreTier';
import '../styles/v27TierHighlight.css';

const choices = [
  ['pass', '保及格'],
  ['high', '冲高分'],
  ['ace', '冲满绩'],
] as const;

export function useScoreTier(packId: string | undefined): ScoreTier {
  const book = useContext(StudyPrefsContext);
  return useSyncExternalStore(subscribeScoreTier, () => readScoreTier(packId, book), () => 'ace' as const);
}

interface ScoreTierSwitchProps {
  packId: string;
  /** 始终传完整目录，避免切换时把已筛选的列表当作总数。 */
  nodes: readonly TierNode[];
  onChange?: (tier: ScoreTier) => void;
}

export function ScoreTierSwitch({ packId, nodes, onChange }: ScoreTierSwitchProps) {
  const name = useId();
  const book = useContext(StudyPrefsContext);
  const tier = useScoreTier(packId);
  const counts = tierCounts(nodes, packId);
  const [failed, setFailed] = useState<string>();
  function select(next: ScoreTier) {
    if (!setScoreTier(packId, next, book)) {
      setFailed(packId);
      return;
    }
    setFailed(undefined);
    onChange?.(next);
  }

  return (
    <div className="xunye-tier">
      <div className="xunye-tier-heading">
        <strong id={name}>分数目标</strong>
        <span aria-live="polite" aria-atomic="true">当前聚焦 {counts[tier]} / 总计 {counts.ace} 节</span>
      </div>
      <div className="xunye-tier-options" role="radiogroup" aria-labelledby={name}>
        {choices.map(([value, label]) => (
          <label key={value}>
            <input type="radio" name={name} value={value} aria-label={label}
              checked={tier === value} onChange={() => select(value)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {failed === packId && <div role="alert" className="xunye-local-error">未能保存目标，请检查浏览器本地存储。</div>}
    </div>
  );
}
