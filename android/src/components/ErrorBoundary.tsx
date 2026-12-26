import { Component, type ReactNode } from 'react';

export class RootBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="mobile-root">
        <div style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
          <h2 style={{ fontSize: 18, marginBottom: 8 }}>页面出错了</h2>
          <p style={{ fontSize: 14, marginBottom: 12 }}>重新加载应用后，请重新连接并核对终端状态。</p>
          <button type="button" onClick={() => location.reload()} style={{ padding: '6px 14px', borderRadius: 6, border: '1px solid currentColor' }}>重新加载</button>
        </div>
      </div>
    );
  }
}
