import { PureComponent, createRef, useContext, useLayoutEffect, useState, type ContextType, type ReactNode } from 'react';
import { StudyPrefsContext } from '../state/StudyPrefsContext';
import {
  addHighlight, applyDomHighlights, captureDomHighlight, HIGHLIGHT_LIMIT,
  readHighlights, removeHighlight, subscribeHighlights, type HighlightScope,
} from '../lib/textHighlight';
import '../styles/v27TierHighlight.css';

const surfaces = new WeakMap<HTMLElement, HighlightScope>();
const storageError = '未能保存这次改动，请检查浏览器本地存储。';

type OverlayProps = HighlightScope & { children: ReactNode };

/** 包住一节已排版的只读正文或讲解。React 更新子树之前先恢复它原来持有的节点。 */
export class HighlightOverlay extends PureComponent<OverlayProps> {
  static contextType = StudyPrefsContext;
  declare context: ContextType<typeof StudyPrefsContext>;
  private root = createRef<HTMLDivElement>();
  private error = createRef<HTMLDivElement>();
  private dispose?: () => void;

  private bind() {
    const root = this.root.current;
    if (!root) return;
    const { packId, nodeId, surface } = this.props;
    const scope = { packId, nodeId, surface };
    const book = this.context;
    surfaces.set(root, scope);
    const paint = () => applyDomHighlights(root, readHighlights(scope, book), ids => {
      const ok = removeHighlight(scope, ids, book);
      if (this.error.current) this.error.current.textContent = ok ? '' : storageError;
    });
    let restore = paint();
    const stop = book ? undefined : subscribeHighlights(scope, () => { restore = paint(); });
    this.dispose = () => {
      stop?.();
      restore();
      surfaces.delete(root);
      if (this.error.current) this.error.current.textContent = '';
    };
  }

  componentDidMount() { this.bind(); }
  getSnapshotBeforeUpdate() { this.dispose?.(); return null; }
  componentDidUpdate() { this.bind(); }
  componentWillUnmount() { this.dispose?.(); }

  render() {
    return <>
      <div ref={this.root} data-xunye-hl-surface={this.props.surface}>{this.props.children}</div>
      <div role="alert" ref={this.error} className="xunye-local-error" />
    </>;
  }
}

function selected(book: ContextType<typeof StudyPrefsContext>) {
  const selection = typeof document !== 'undefined' ? document.getSelection() : null;
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const surfaceOf = (node: Node) => (node instanceof Element ? node : node.parentElement)
    ?.closest<HTMLElement>('[data-xunye-hl-surface]');
  const root = surfaceOf(range.startContainer);
  if (!root || root !== surfaceOf(range.endContainer)) return null;
  const scope = surfaces.get(root);
  if (!scope) return null;
  const pick = captureDomHighlight(root, range, readHighlights(scope, book));
  return pick && { ...pick, scope };
}

/** SelectionBar 的操作行里加入 <HighlightControls onDone={finish} /> 即可。 */
export function HighlightControls({ onDone }: { onDone?: () => void }) {
  const book = useContext(StudyPrefsContext);
  const [pick, setPick] = useState(() => selected(book));
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    function refresh() {
      setPick(selected(book));
      setError('');
    }
    document.addEventListener('selectionchange', refresh);
    return () => document.removeEventListener('selectionchange', refresh);
  }, [book]);
  if (!pick) return null;
  function toggle() {
    // 按下按钮时复查当前选区，避免切节后错用旧工具条。
    const current = selected(book);
    if (!current) return;
    const { scope, anchor, ids } = current;
    if (ids.length) {
      if (!removeHighlight(scope, ids, book)) return setError(storageError);
    } else {
      const result = addHighlight(scope, anchor, book);
      if (result === 'full') return setError('本节已标满 ' + HIGHLIGHT_LIMIT + ' 处，请先取消一处。');
      if (result !== 'added' && result !== 'duplicate') return setError(storageError);
    }
    document.getSelection()?.removeAllRanges();
    setPick(null);
    onDone?.();
  }
  return <>
    <button type="button" className="xunye-hl-action" onMouseDown={e => e.preventDefault()} onClick={toggle}>
      {pick.ids.length ? '取消高亮' : '高亮'}
    </button>
    {error && <span role="alert" className="xunye-local-error">{error}</span>}
  </>;
}
