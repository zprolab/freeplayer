import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/ui/components/index';
import { diagnostics } from '@/platform/diagnostics';
import { reportError } from '@/platform/error-bus';

// Last-resort guard around the app shell. React unmounts the whole root when a
// render throws and nothing catches it; this bounds the blast radius.
interface ErrorBoundaryProps {
  children?: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled render error:', error, info?.componentStack || '');
    try {
      reportError(error, 'Render error', { method: 'render' });
      void diagnostics.log('ui', 'error', `Render error: ${error?.message || error}`);
    } catch {
      // Logging must never be the thing that crashes the crash handler.
    }
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="app-error" role="alert">
        <h1>Something went wrong</h1>
        <p className="mono">{String(this.state.error?.message || this.state.error)}</p>
        <div className="app-error-actions">
          <Button variant="secondary" onClick={() => this.setState({ error: null })}>
            Try again
          </Button>
          <Button variant="primary" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </div>
      </div>
    );
  }
}
