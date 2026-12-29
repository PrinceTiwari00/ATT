import { Component } from 'react';

/** Keep an unexpected renderer error visible instead of leaving a blank window. */
export default class AppErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // The Electron main process logs renderer console errors to desktop.log.
    console.error('ATT interface render failed', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <main
          style={{
            minHeight: '100vh',
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            background: '#f1f5f9',
            color: '#0f172a',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <section style={{ maxWidth: 560, padding: 24, background: 'white', borderRadius: 16 }}>
            <h1 style={{ marginTop: 0, fontSize: 22 }}>ATT could not display this page</h1>
            <p style={{ lineHeight: 1.5 }}>
              {this.state.error.message || 'An unexpected interface error occurred.'}
            </p>
            <p style={{ color: '#475569', fontSize: 14 }}>
              Reload ATT, or open the desktop log if the problem continues.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{ padding: '10px 16px', border: 0, borderRadius: 8, cursor: 'pointer' }}
            >
              Reload ATT
            </button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}
