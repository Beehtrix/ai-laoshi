import { useContext, useId, useLayoutEffect, useState } from 'react';
import { StudyPrefsContext } from '../state/StudyPrefsContext';
import {
  computeCustomPace, isPaceSettings, readCustomPace, resetCustomPace, saveCustomPace,
  type PaceSettings, type RemainingLessons,
} from '../lib/customPace';
import '../styles/v27PaceConcept.css';

export interface CustomPacePanelProps extends RemainingLessons {
  packId: string;
  children?: React.ReactNode;
  summary?: string;
  onChange?: (settings: PaceSettings | null) => void;
}

const labels = { comfortable: '按每题 12 分钟估', tight: '偏紧', overload: '超载' };
const draft = { targetDays: 7, dailyHours: 1 };

function StepField({ label, min, max, step, value, hint, onInput }: {
  label: string; min: number; max: number; step: number; value: string;
  hint: string; onInput: (value: string) => void;
}) {
  const id = useId();
  const n = Number(value);
  const valid = n >= min && n <= max && Number.isInteger(n / step);
  function shift(sign: number) {
    const next = (sign > 0 ? Math.floor(n / step) + 1 : Math.ceil(n / step) - 1) * step;
    onInput(String(Math.min(max, Math.max(min, next))));
  }
  return (
    <div className="v27-field">
      <label htmlFor={id}>{label}</label>
      <div className="v27-stepper">
        <button type="button" aria-label={'减少' + label} disabled={valid && n === min} onClick={() => shift(-1)}>−</button>
        <input id={id} type="number" required min={min} max={max} step={step} value={value}
          inputMode={step === 1 ? 'numeric' : 'decimal'} aria-invalid={!valid} aria-describedby={hint}
          onChange={event => onInput(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
        <button type="button" aria-label={'增加' + label} disabled={valid && n === max} onClick={() => shift(1)}>+</button>
      </div>
    </div>
  );
}

function PaceEditor({ packId, remainingDrillCount, remainingConceptCount, onChange }: CustomPacePanelProps) {
  const id = useId();
  const book = useContext(StudyPrefsContext);
  const saved = readCustomPace(packId, book);
  const [days, setDays] = useState(String(saved?.targetDays ?? draft.targetDays));
  const [hours, setHours] = useState(String(saved?.dailyHours ?? draft.dailyHours));
  const [message, setMessage] = useState('');
  // 同一课包的副本和当前本的远端更新都可能在编辑器展开时到达。
  useLayoutEffect(() => {
    setDays(String(saved?.targetDays ?? draft.targetDays));
    setHours(String(saved?.dailyHours ?? draft.dailyHours));
  }, [book?.notebookId, saved?.targetDays, saved?.dailyHours]);
  const settings = { targetDays: Number(days), dailyHours: Number(hours) };
  const estimate = isPaceSettings(settings)
    ? computeCustomPace({ ...settings, remainingDrillCount, remainingConceptCount }) : null;
  const applied = saved && saved.targetDays === settings.targetDays && saved.dailyHours === settings.dailyHours
    && saved.totalRemaining === estimate?.totalRemaining;
  function save() {
    if (!estimate || applied) return;
    if (!saveCustomPace(packId, settings, estimate.totalRemaining, book)) {
      setMessage('此浏览器无法保存节奏，仍可在这里试算。');
      return;
    }
    setMessage('已为这门课保存节奏。');
    onChange?.(settings);
  }
  function reset() {
    if (!resetCustomPace(packId, book)) {
      setMessage('未能恢复默认，请检查浏览器的本地存储权限。');
      return;
    }
    setDays(String(draft.targetDays));
    setHours(String(draft.dailyHours));
    setMessage('这门课已恢复默认排程。');
    onChange?.(null);
  }
  return (
    <div className="v27-editor">
      <div className="v27-fields">
        <StepField label="几天过完" min={1} max={30} step={1} value={days} hint={id}
          onInput={v => { setDays(v); setMessage(''); }} />
        <StepField label="每天几小时" min={0.5} max={8} step={0.5} value={hours} hint={id}
          onInput={v => { setHours(v); setMessage(''); }} />
      </div>
      <p id={id} className="v27-range">1–30 天，每天 0.5–8 小时，每次调半小时。</p>
      <div aria-live="polite" aria-atomic="true">
        {estimate ? (
          <div className="v27-estimate" data-pace-status={estimate.status}>
            <span className="v27-status">{labels[estimate.status]}</span>
            <p>共剩 <b>{estimate.totalRemaining}</b> 节 → 每天需攻 <b>{estimate.dailySections}</b> 节</p>
            <p>每天约 <b>{estimate.dailyMinutes}</b> 分钟 · 共 {estimate.totalMinutes} 分钟</p>
            {estimate.suggestion && <p className="v27-suggestion">{estimate.suggestion}</p>}
          </div>
        ) : <p className="v27-invalid">请填写整数天数，小时数应是半小时的倍数，且在上述范围内。</p>}
      </div>
      <div className="v27-actions">
        <button type="button" onClick={reset}>恢复默认</button>
        <button type="button" className="v27-save" onClick={save} disabled={!estimate} aria-disabled={!!applied}>
          {applied ? '已应用' : '应用节奏'}
        </button>
      </div>
      <div role="status" className="v27-message">{message}</div>
    </div>
  );
}

export function CustomPacePanel(props: CustomPacePanelProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="v27-pace" aria-label="自定义复习节奏">
      <button type="button" className="v27-toggle" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}>{props.summary??'自定义节奏'} <span aria-hidden="true">{open ? '▴' : '▾'}</span></button>
      <div id={id} hidden={!open}>{open && <>{props.children}<PaceEditor key={props.packId} {...props} /></>}</div>
    </section>
  );
}
