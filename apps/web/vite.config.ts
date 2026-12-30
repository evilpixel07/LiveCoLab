import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, runnerImport } from "vite";
import type { Plugin } from "vite";

// In development the Fastify server runs separately; Vite forwards server paths to it.
const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? "3000"}`;

const webPath = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The landing page is its own document: its text is written into landing.html, by the build and by
 * the dev server, so it can be read before any script runs. The server answers `/` with it.
 */
function landingPage(): Plugin {
  let mode = "production";
  return {
    name: "livecolab-landing-page",
    configResolved(config) {
      mode = config.mode;
    },
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url?.split("?", 1)[0] === "/") request.url = "/landing.html";
        next();
      });
    },
    transformIndexHtml: {
      order: "pre",
      async handler(html, { filename }) {
        if (!filename.endsWith("landing.html")) return html;
        const { module } = await runnerImport<{ renderLanding: () => string }>(
          webPath("src/landing/render.tsx"),
          { configFile: false, root: webPath("."), mode, logLevel: "warn" },
        );
        const page = module.renderLanding();
        return html.replace("<!--landing-page-->", () => page);
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), landingPage()],
  build: {
    // Fonts stay files: the content security policy refuses them inside a stylesheet.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rolldownOptions: {
      input: { index: webPath("index.html"), landing: webPath("landing.html") },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": serverOrigin,
      "/healthz": serverOrigin,
      "/socket.io": { target: serverOrigin, ws: true },
    },
  },
});
