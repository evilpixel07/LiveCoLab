import { randomUUID } from "node:crypto";
import { sep } from "node:path";
import fastifyCookie from "@fastify/cookie";
import fastifyCsrfProtection from "@fastify/csrf-protection";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
  type RouteOptions,
} from "fastify";
import {
  AUTH_RATE_LIMITS,
  authRoutes,
  sessionCookieSetter,
  type AuthRateLimits,
  type RateLimit,
} from "./auth/routes.js";
import type { Config } from "./config.js";
import { chatRoutes } from "./chat/routes.js";
import { chartAccessRoutes } from "./charts/accessRoutes.js";
import { chartRoutes } from "./charts/routes.js";
import { OutputCache } from "./datasets/output.js";
import { datasetRoutes } from "./datasets/routes.js";
import { pingDb, type Db } from "./db.js";
import { importRoutes } from "./import/routes.js";
import { INVITE_RATE_LIMIT, inviteRoutes } from "./invites/routes.js";
import type { OpTransactionLimits } from "./ops/pipeline.js";
import { attachSocketServer } from "./socket/server.js";
import { annotationRoutes } from "./annotations/routes.js";
import { workspaceRoutes } from "./workspaces/routes.js";
import type { BeforeDatasetReplace } from "./datasets/replaceHook.js";
import type { CheckpointThresholds } from "./versions/checkpoints.js";
import { forceVersions } from "./versions/model.js";
import { embedPageRoutes } from "./share/embedPage.js";
import { SHARED_VIEW_RATE_LIMIT, publicChartRoutes } from "./share/publicRoutes.js";
import { shareLinkRoutes } from "./share/routes.js";
import { versionRoutes } from "./versions/routes.js";
import { importConfirmRoutes } from "./import/confirm.js";
import { apiSourceRoutes } from "./connectors/routes.js";
import type { FetchLimits } from "./connectors/fetch.js";
import type { ProviderRegistry } from "./connectors/providers.js";
import { demoRoutes } from "./demo/routes.js";
import { connectRedis } from "./socket/cluster.js";

export interface AppOptions {
  /** Database client. The caller owns it and disconnects it after the app closes. */
  db: Db;
  /**
   * The app's public origin (`Config.appOrigin`). Invite links are built from it, Socket.IO
   * handshakes must come from it, and the CSP allows WebSocket connections to it.
   */
  appOrigin: string;
  /** Production adds `Secure` cookies and `upgrade-insecure-requests`. Default: development. */
  nodeEnv?: Config["nodeEnv"];
  logger?: FastifyServerOptions["logger"];
  /** Directory with the built web app. When omitted, only server routes are served. */
  webDistDir?: string;
  /** Overrides the sign-in and registration limits. Default: `AUTH_RATE_LIMITS`. */
  authRateLimits?: AuthRateLimits;
  /** Overrides the per-IP limit on invite lookups and accepts. Default: `INVITE_RATE_LIMIT`. */
  inviteRateLimit?: RateLimit;
  /** Overrides invite creations per admin. Default: `INVITE_CREATE_LIMIT`. */
  inviteCreateLimit?: { burst: number; perSecond: number };
  /** Overrides the per-admin limit on new share links. Default: `SHARE_LINK_CREATE_LIMIT`. */
  shareLinkCreateLimit?: { burst: number; perSecond: number };
  /** Overrides how often one IP may open shared charts. Default: `SHARED_VIEW_RATE_LIMIT`. */
  sharedViewRateLimit?: RateLimit;
  /** Overrides file uploads per user. Default: `UPLOAD_RATE_LIMIT` (10 an hour). */
  uploadLimit?: { burst: number; perSecond: number };
  /** The API providers to call. Default: `PROVIDERS`. Tests use providers on a mock server. */
  apiProviders?: ProviderRegistry;
  /** Overrides the provider request limits (10 s, 5 MB, 3 redirects), for tests. */
  apiFetchLimits?: FetchLimits;
  /** Overrides API sources created per user. Default: 20 an hour. */
  apiSourceCreateLimit?: { burst: number; perSecond: number };
  /** Overrides how long after a fetch an API source can be refreshed. Default: 30 s. */
  apiRefreshIntervalMs?: number;
  /** Overrides how often connected sockets' sessions are checked for expiry. Default: 30 s. */
  sessionSweepIntervalMs?: number;
  /** Overrides how long an operation may wait for a connection and run. Default: 10 s each. */
  opTransactionLimits?: OpTransactionLimits;
  /** Operations per chart and per dataset a reconnecting client may replay. Default: 1,000. */
  opRetention?: number;
  /** Overrides when charts get automatic versions. Default: `DEFAULT_CHECKPOINTS`. */
  checkpoints?: CheckpointThresholds;
  /**
   * Proxies in front of the server that append to `X-Forwarded-For` (`Config.trustProxyHops`).
   * `request.ip`, which keys the per-IP rate limits, is then that many entries from the right.
   * Default 0: the header is ignored and `request.ip` is the socket's peer address.
   */
  trustProxyHops?: number;
  /**
   * Called before an import or API refresh replaces a dataset's data, or a chart switches
   * datasets, inside that transaction (the forced checkpoint). Default: `forceVersions`.
   */
  beforeDatasetReplace?: BeforeDatasetReplace;
  /** Redis, when there are several instances (`Config.redisUrl`). Default: this is the only one. */
  redisUrl?: string;
  /** Called for every route as it is registered, so tests can walk the route registry. */
  onRoute?: (route: RouteOptions) => void;
}

/** Methods that change state. Each needs a valid `x-csrf-token` header. */
export const MUTATION_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Paths owned by the server. They never fall back to the web app's index.html. */
const SERVER_PATHS = ["/api", "/socket.io", "/healthz"];

function isServerPath(path: string): boolean {
  return SERVER_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** True when the last path segment looks like a file name, such as a missing asset. */
function looksLikeFile(path: string): boolean {
  return /\.[^/]+$/.test(path);
}

/** The WebSocket origin matching an http or https origin: `wss://host` for `https://host`. */
function webSocketOrigin(appOrigin: string): string {
  return appOrigin.replace(/^http/, "ws");
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const trustProxyHops = options.trustProxyHops ?? 0;
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => randomUUID(),
    // Trusts only the nearest `trustProxyHops` addresses (the peer, then X-Forwarded-For from the
    // right). Never `true`, which takes the left-most entry: the one the client writes.
    trustProxy: trustProxyHops > 0 ? (_address, hop) => hop < trustProxyHops : false,
  });
  const production = options.nodeEnv === "production";

  if (options.onRoute !== undefined) {
    app.addHook("onRoute", options.onRoute);
  }

  // What failed here goes to the log, never to the caller: a database error names tables and
  // files. A refused request keeps its own message.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err.statusCode !== undefined && err.statusCode < 500) return reply.send(err);
    request.log.error({ err }, "request failed");
    return reply.code(500).send({
      statusCode: 500,
      error: "Internal Server Error",
      message: "Something went wrong on our side. Try again.",
    });
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  // HSTS, X-Content-Type-Options, Referrer-Policy, and a CSP that allows only same-origin
  // scripts, styles, and fonts (Vite emits no inline scripts; Inter is self-hosted).
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        // The app's own WebSocket origin is listed too, for browsers whose 'self' does not
        // cover ws: and wss: URLs.
        connectSrc: ["'self'", webSocketOrigin(options.appOrigin)],
        objectSrc: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        // Local and test runs use plain http; upgrading their requests would break them.
        upgradeInsecureRequests: production ? [] : null,
      },
    },
  });

  await app.register(fastifyCookie);
  await app.register(fastifyCsrfProtection, {
    // The secret lives in its own cookie; tokens are derived from it. `__Host-` (production
    // only, it needs `Secure`) stops a sibling subdomain from planting a known secret.
    cookieKey: production ? "__Host-livecolab_csrf" : "livecolab_csrf",
    cookieOpts: { path: "/", httpOnly: true, sameSite: "strict", secure: production },
    getToken: (request) => {
      const token = request.headers["x-csrf-token"];
      return typeof token === "string" ? token : undefined;
    },
  });
  app.addHook("onRequest", (request, reply, done) => {
    if (!MUTATION_METHODS.has(request.method)) {
      done();
      return;
    }
    app.csrfProtection(request, reply, done);
  });

  // No global limit; routes opt in through `config.rateLimit`.
  // Counted on each instance, also when there are several: a limit on guessing passwords must not
  // depend on Redis answering.
  await app.register(fastifyRateLimit, { global: false });

  // Ready only when the database answers SELECT 1, so Render routes traffic to healthy instances.
  app.get("/healthz", { config: { access: "public" } }, async (request, reply) => {
    try {
      await pingDb(options.db);
      return { ok: true };
    } catch (err) {
      request.log.warn({ err }, "health check: database unreachable");
      return reply.code(503).send({ ok: false });
    }
  });

  const sharedViewRateLimit = options.sharedViewRateLimit ?? SHARED_VIEW_RATE_LIMIT;
  app.decorate("outputCache", new OutputCache());
  const redis = options.redisUrl === undefined ? null : connectRedis(options.redisUrl, app.log);
  // Closing runs in reverse order, so this comes after the sockets are gone.
  app.addHook("onClose", () => redis?.close());
  // Before the routes, so they can reach `app.realtime` to cut off sockets after a change.
  attachSocketServer(app, {
    db: options.db,
    redis,
    appOrigin: options.appOrigin,
    sessionSweepIntervalMs: options.sessionSweepIntervalMs,
    opTransactionLimits: options.opTransactionLimits,
    opRetention: options.opRetention,
    sharedViewRateLimit,
    trustProxyHops,
    checkpoints: options.checkpoints,
  });

  await app.register(
    authRoutes({
      db: options.db,
      secureCookies: production,
      rateLimits: options.authRateLimits ?? AUTH_RATE_LIMITS,
    }),
    { prefix: "/api/auth" },
  );
  await app.register(
    demoRoutes({ db: options.db, startSession: sessionCookieSetter(production) }),
    { prefix: "/api/demo" },
  );
  await app.register(workspaceRoutes({ db: options.db }), { prefix: "/api/workspaces" });
  await app.register(chatRoutes({ db: options.db }), { prefix: "/api/workspaces" });
  await app.register(
    inviteRoutes({
      db: options.db,
      appOrigin: options.appOrigin,
      rateLimit: options.inviteRateLimit ?? INVITE_RATE_LIMIT,
      ...(options.inviteCreateLimit === undefined
        ? {}
        : { createLimit: options.inviteCreateLimit }),
    }),
    { prefix: "/api" },
  );
  await app.register(publicChartRoutes({ db: options.db, rateLimit: sharedViewRateLimit }), {
    prefix: "/api",
  });
  const beforeDatasetReplace = options.beforeDatasetReplace ?? forceVersions;
  await app.register(chartRoutes({ db: options.db, beforeDatasetReplace }), { prefix: "/api" });
  await app.register(chartAccessRoutes({ db: options.db }), { prefix: "/api" });
  await app.register(annotationRoutes({ db: options.db }), { prefix: "/api" });
  await app.register(versionRoutes({ db: options.db }), { prefix: "/api" });
  await app.register(
    shareLinkRoutes({
      db: options.db,
      appOrigin: options.appOrigin,
      ...(options.shareLinkCreateLimit === undefined
        ? {}
        : { createLimit: options.shareLinkCreateLimit }),
    }),
    { prefix: "/api" },
  );
  await app.register(datasetRoutes({ db: options.db }), { prefix: "/api" });
  await app.register(
    importRoutes({
      db: options.db,
      ...(options.uploadLimit === undefined ? {} : { uploadLimit: options.uploadLimit }),
    }),
    { prefix: "/api" },
  );
  await app.register(importConfirmRoutes({ db: options.db, beforeDatasetReplace }), {
    prefix: "/api",
  });
  await app.register(
    apiSourceRoutes({
      db: options.db,
      beforeDatasetReplace,
      ...(options.apiRefreshIntervalMs === undefined
        ? {}
        : { refreshIntervalMs: options.apiRefreshIntervalMs }),
      ...(options.apiProviders === undefined ? {} : { providers: options.apiProviders }),
      ...(options.apiFetchLimits === undefined ? {} : { fetchLimits: options.apiFetchLimits }),
      ...(options.apiSourceCreateLimit === undefined
        ? {}
        : { createLimit: options.apiSourceCreateLimit }),
    }),
    { prefix: "/api" },
  );

  const { webDistDir } = options;
  await app.register(embedPageRoutes({ db: options.db, webDistDir }));
  if (webDistDir !== undefined) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      // `/` is the landing page; the app's own pages fall back to index.html below.
      index: "landing.html",
      // Also applies to the index.html fallback below, which must always revalidate.
      setHeaders: (reply, filePath) => {
        // Vite puts content-hashed files under assets/; everything else must revalidate.
        const hashed = filePath.includes(`${sep}assets${sep}`);
        reply.header("cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
  }
  // Also without the web app: Fastify's own handler logs the whole URL, and with it any token.
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?", 1)[0] ?? "/";
    const isPageRequest = request.method === "GET" || request.method === "HEAD";
    if (webDistDir !== undefined && isPageRequest && !isServerPath(path) && !looksLikeFile(path)) {
      // Whoever has a share link decides who else gets it, not a search engine.
      if (path.startsWith("/s/")) void reply.header("x-robots-tag", "noindex");
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Not found" });
  });

  return app;
}
