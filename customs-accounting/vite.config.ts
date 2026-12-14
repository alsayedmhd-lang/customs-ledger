import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import runtimeErrorOverlay from "@replit/vite-plugin-runtime-error-modal";
import packageJson from "../package.json";

const port = Number(process.env.PORT || 4173);
const basePath = process.env.BASE_PATH || "/";

export default defineConfig({
  base: "./",
  define: {
    "import.meta.env.VITE_API_BASE_URL": "globalThis.ledgerApiOrigin",
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(`v${packageJson.version}`),
  },
  plugins: [
    {
      name: "ledger-api-origin",
      transformIndexHtml() {
        return [{
          tag: "script",
          injectTo: "head-prepend",
          children: `
            globalThis.ledgerApiOrigin =
              location.protocol === "http:" && location.pathname.startsWith("/ledger/")
                ? location.origin
                : "http://localhost:3000";
          `,
        }];
      },
    },
    react(),
    tailwindcss(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== "production" && process.env.REPL_ID !== undefined
      ? [
          await import("@replit/vite-plugin-cartographer").then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, ".."),
            }),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@workspace/api-client-react": path.resolve(import.meta.dirname, "../lib/api-client-react/src"),
    },
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (
            normalized.includes("/node_modules/react/") ||
            normalized.includes("/node_modules/react-dom/") ||
            normalized.includes("/node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
        },
      },
    },
  },
  server: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
  preview: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
  },
});
