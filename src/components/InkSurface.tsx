import { Component, lazy, type ReactNode } from 'react';
import '../styles/inkPad.css';

// 笔记、例题和练习共用同一条动态导入，只在纸面首次展开时下载。
export const InkPad = lazy(() => import('./InkPad'));

export class PanelBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}
