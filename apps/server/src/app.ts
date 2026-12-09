import { randomUUID } from "node:crypto";
import { sep } from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";

export interface AppOptions {
  logger?: FastifyServerOptions["logger"];
  /** Directory with the built web app. When omitted, only server routes are served. */
  webDistDir?: string;
}

/** Paths owned by the server. They never fall back to the web app's index.html. */
const SERVER_PATHS = ["/api", "/socket.io", "/healthz"];

function isServerPath(path: string): boolean {
  return SERVER_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** True when the last path segment looks like a file name, such as a missing asset. */
function looksLikeFile(path: string): boolean {
  return /\.[^/]+$/.test(path);
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => randomUUID(),
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  app.get("/healthz", async () => ({ ok: true }));

  const { webDistDir } = options;
  if (webDistDir !== undefined) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      // Also applies to the index.html fallback below, which must always revalidate.
      setHeaders: (reply, filePath) => {
        // Vite puts content-hashed files under assets/; everything else must revalidate.
        const hashed = filePath.includes(`${sep}assets${sep}`);
        reply.header("cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });

    app.setNotFoundHandler((request, reply) => {
      const path = request.url.split("?", 1)[0] ?? "/";
      const isPageRequest = request.method === "GET" || request.method === "HEAD";
      if (isPageRequest && !isServerPath(path) && !looksLikeFile(path)) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Not found" });
    });
  }

  return app;
}
