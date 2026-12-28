import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.COVEL_API ?? "http://127.0.0.1:3300";
const proxied = [
  "/start", "/healthz", "/games", "/restore", "/models", "/network",
  "/permissions", "/packs", "/speech", "/transcribe", "/image", "/debug",
  "/assets", "/themes", "/worlds", "/studio", "/update", "/icon.png",
];

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
      "#kernel": resolve(import.meta.dirname, "../kernel/index.ts"),
      "#contracts": resolve(import.meta.dirname, "../contracts"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "ui",
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    proxy: Object.fromEntries(proxied.map((prefix) => [prefix, { target: apiTarget, changeOrigin: false }])),
  },
});
