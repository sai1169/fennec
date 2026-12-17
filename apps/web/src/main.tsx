import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/index.css";
import { App } from "./App";
import { DictationPill } from "./components/DictationPill";
import { LandingPage } from "./components/LandingPage";
import { isTauriDesktop } from "./adapters/platform";
import { mobileBridge } from "./adapters/mobileBridge";

function isWebAppRoute(): boolean {
  if (typeof window === "undefined") return true;
  const path = window.location.pathname.toLowerCase();
  const params = new URLSearchParams(window.location.search);
  return path === "/app" || path.startsWith("/app/") || params.get("app") === "1";
}

function RootRouter() {
  const isPillWindow =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("window") === "pill";
  const isNativeShell = isTauriDesktop() || mobileBridge.isAvailable();

  const [showApp, setShowApp] = useState<boolean>(() => isNativeShell || isWebAppRoute());

  useEffect(() => {
    if (isNativeShell) return;
    const onPopState = () => setShowApp(isWebAppRoute());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [isNativeShell]);

  if (isPillWindow) {
    return <DictationPill />;
  }

  if (showApp) {
    return <App />;
  }

  return (
    <LandingPage
      onLaunchWebApp={() => {
        if (typeof window !== "undefined") {
          window.history.pushState({}, "", "/app");
        }
        setShowApp(true);
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RootRouter />
  </StrictMode>
);
