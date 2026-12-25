import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/App.tsx";
import { initCspNonce } from "@/lib/csp.ts";
import "./index.css";

initCspNonce();

/* Prevent Vite from force-reloading mid-draft on stale lazy chunk preload errors. */
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  window.dispatchEvent(new CustomEvent("covel:preload-error"));
});

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
