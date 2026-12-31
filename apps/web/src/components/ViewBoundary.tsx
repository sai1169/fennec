import { Component, type ReactNode } from "react";

/** Keeps a problem on one page from taking down the app, which may be recording at the time. */
export class ViewBoundary extends Component<{ children: ReactNode; onHome: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="text-[15px] text-[var(--ink-primary)]">This page could not be shown. Your recordings are safe.</p>
        <button
          type="button"
          onClick={() => {
            this.setState({ failed: false });
            this.props.onHome();
          }}
          className="rounded-full bg-white/[0.08] px-5 py-2.5 text-[14px] font-medium text-[var(--ink-primary)] hover:bg-white/[0.13]"
        >
          Go to Home
        </button>
      </div>
    );
  }
}
