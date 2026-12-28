import { Component, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** What stands there instead of something that could not be drawn. */
  fallback: ReactNode;
  /** What is drawn. When it changes, it is worth another try. */
  drawn?: unknown;
}

interface ErrorBoundaryState {
  failed: boolean;
  drawn?: unknown;
}

/** Keeps a fault while drawing to one place. Without it React empties the whole page. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    { drawn }: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): ErrorBoundaryState | null {
    return drawn === state.drawn ? null : { failed: false, drawn };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function ReloadButton({ className = 'btn-secondary' }: { className?: string }) {
  return (
    <button type="button" className={className} onClick={() => window.location.reload()}>
      Reload
    </button>
  );
}

function BrokenNotice({ children }: { children: ReactNode }) {
  return (
    <div className="notice-box" role="alert">
      <span>{children}</span>
      <div className="turn-followups">
        <ReloadButton className="pill-btn" />
      </div>
    </div>
  );
}

/** Stands in for one turn, below what the owner had asked. */
export function BrokenTurn({ question }: { question?: unknown }) {
  return (
    <section className="turn-block">
      {typeof question === 'string' && (
        <div className="user-bubble-wrap">
          <div className="user-bubble">{question}</div>
        </div>
      )}
      <BrokenNotice>This answer could not be shown.</BrokenNotice>
    </section>
  );
}

export function BrokenPanel() {
  return <BrokenNotice>This could not be shown.</BrokenNotice>;
}

export function BrokenConversation() {
  return (
    <main className="feed-container">
      <div className="feed-inner">
        <section className="empty-state" role="alert">
          <h2>This conversation could not be shown</h2>
          <p>It is still stored on your Mac, and your other conversations work.</p>
          <ReloadButton />
        </section>
      </div>
    </main>
  );
}

export function BrokenApp() {
  return (
    <main className="pairing-screen">
      <section className="pairing-card" aria-labelledby="broken-title">
        <div className="pairing-head" role="alert">
          <h1 id="broken-title" className="sheet-title">
            Something went wrong
          </h1>
          <p className="option-card-desc">
            This page could not be shown. Your conversations are still stored on your Mac.
          </p>
        </div>
        <ReloadButton className="btn-primary" />
        {/* A real link: it loads the page anew, without the conversation that may be the reason. */}
        <a className="btn-secondary" href="/">
          Start a new conversation
        </a>
      </section>
    </main>
  );
}
