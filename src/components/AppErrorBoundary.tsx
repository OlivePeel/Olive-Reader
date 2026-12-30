import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || String(error) || "An unexpected error occurred.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Olive Reader UI error boundary caught an error:", error, info);
  }

  private handleRecover = () => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  private handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{
          minHeight: "100dvh",
          display: "grid",
          placeItems: "center",
          padding: 24,
          backgroundColor: "var(--bg-desk)",
          color: "var(--ink-primary)",
          borderRadius: 0,
        }}
      >
        <section
          style={{
            width: "min(520px, 100%)",
            padding: 24,
            backgroundColor: "var(--bg-surface)",
            border: "1px solid var(--border-strong)",
            display: "flex",
            flexDirection: "column",
            gap: 14,
            borderRadius: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <AlertTriangle size={18} strokeWidth={1.75} aria-hidden="true" />
            <h1
              style={{
                margin: 0,
                fontFamily: "var(--font-serif)",
                fontSize: 20,
                fontWeight: 600,
                color: "var(--ink-primary)",
              }}
            >
              Something went wrong
            </h1>
          </div>

          <p
            style={{
              margin: 0,
              fontSize: 13,
              lineHeight: 1.5,
              color: "var(--ink-secondary)",
            }}
          >
            Olive Reader hit a display error instead of crashing silently. You can try
            recovering the current view or reload the app safely.
          </p>

          <pre
            style={{
              margin: 0,
              padding: "10px 12px",
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-page)",
              color: "var(--ink-primary)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              fontSize: 12,
              lineHeight: 1.45,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              userSelect: "text",
              borderRadius: 0,
            }}
          >
            {this.state.errorMessage}
          </pre>

          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn"
              onClick={this.handleRecover}
            >
              Try Recovering
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={this.handleReload}
            >
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              Reload App
            </button>
          </div>
        </section>
      </div>
    );
  }
}
