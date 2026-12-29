import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME } from "@livecolab/shared";
import { buildApp } from "./app.js";
import { AUTH_RATE_LIMITS } from "./auth/routes.js";
import { loadConfig } from "./config.js";
import { providersAt } from "./connectors/registry.js";
import { createDb } from "./db.js";
import { INVITE_CREATE_LIMIT } from "./invites/routes.js";
import { serializeRequest } from "./logging.js";
import { shutDown } from "./shutdown.js";

// Local runs read the repository-root .env (from both src/ and dist/). Render sets real
// environment variables, and variables already set always win over the file.
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const config = loadConfig();
const db = createDb(config.databaseUrl);

// Resolves to apps/web/dist from both src/ (tsx) and dist/ (built bundle).
const webDistDir = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const hasWebBuild = existsSync(join(webDistDir, "index.html"));

const app = await buildApp({
  db,
  appOrigin: config.appOrigin,
  nodeEnv: config.nodeEnv,
  logger: {
    level: "info",
    base: { service: APP_NAME, env: config.nodeEnv },
    serializers: { req: serializeRequest },
  },
  webDistDir: hasWebBuild ? webDistDir : undefined,
  opRetention: config.opRetention,
  checkpoints: config.checkpoints,
  trustProxyHops: config.trustProxyHops,
  redisUrl: config.redisUrl,
  apiProviders: config.testApiOrigin === undefined ? undefined : providersAt(config.testApiOrigin),
  apiRefreshIntervalMs: config.testApiRefreshIntervalMs,
  inviteCreateLimit:
    config.testInviteLimit === undefined
      ? undefined
      : { ...INVITE_CREATE_LIMIT, burst: config.testInviteLimit },
  authRateLimits:
    config.testRegisterLimitPerHour === undefined
      ? undefined
      : {
          ...AUTH_RATE_LIMITS,
          registerPerIp: { max: config.testRegisterLimitPerHour, timeWindowMs: 60 * 60 * 1000 },
        },
});

if (!hasWebBuild) {
  app.log.warn({ webDistDir }, "web build not found; serving server routes only");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    shutDown(app)
      .then(() => db.$disconnect())
      .then(
        () => process.exit(0),
        (err: unknown) => {
          app.log.error({ err }, "shutdown failed");
          process.exit(1);
        },
      );
  });
}

await app.listen({ host: config.host, port: config.port });
