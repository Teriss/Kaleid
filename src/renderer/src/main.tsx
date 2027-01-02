import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import "./styles/tokens.css";
import "./music/folia.css";
import "./styles.css";
import "./reader.css";
import "./theme.css";
import { initializeTheme } from "./theme";
import { installDesktopInteractionPolicy } from "./desktopInteraction";
import { appQueryClient, subscribeMainInvalidations } from "./query";
initializeTheme();
installDesktopInteractionPolicy();

function QueryInvalidationBridge({
  children,
}: {
  children: React.ReactNode;
}) {
  useEffect(() => subscribeMainInvalidations(appQueryClient), []);
  return <>{children}</>;
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error?: string }
> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  render() {
    return this.state.error ? (
      <div className="fatal">
        <h1>界面暂时遇到了问题</h1>
        <p>{this.state.error}</p>
        <button onClick={() => location.reload()}>重新加载</button>
      </div>
    ) : (
      this.props.children
    );
  }
}
createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <QueryClientProvider client={appQueryClient}>
      <QueryInvalidationBridge>
        <App />
      </QueryInvalidationBridge>
    </QueryClientProvider>
  </ErrorBoundary>,
);
