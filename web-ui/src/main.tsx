import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/App.tsx";
import { initCspNonce } from "@/lib/csp.ts";
import "./index.css";

initCspNonce();

/* Notify UI on lazy-chunk preload errors without swallowing the rejection or force-reloading mid-draft. */
window.addEventListener("vite:preloadError", () => {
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
