import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME } from "@livecolab/shared";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();

// Resolves to apps/web/dist from both src/ (tsx) and dist/ (built bundle).
const webDistDir = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const hasWebBuild = existsSync(join(webDistDir, "index.html"));

const app = await buildApp({
  logger: { level: "info", base: { service: APP_NAME, env: config.nodeEnv } },
  webDistDir: hasWebBuild ? webDistDir : undefined,
});

if (!hasWebBuild) {
  app.log.warn({ webDistDir }, "web build not found; serving server routes only");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host: config.host, port: config.port });
