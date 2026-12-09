import { randomBytes } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { SESSION_COOKIE, findActiveSession, newSession } from "./session.js";

/** Shown for an email that is already registered; it must not confirm that the account exists. */
export const DUPLICATE_EMAIL_MESSAGE = "Could not create the account with this email.";

/** The one response for an unknown email and for a wrong password, so neither can be told apart. */
export const INVALID_CREDENTIALS = {
  error: "invalid_credentials",
  message: "The email or password is incorrect.",
} as const;

export interface RateLimit {
  max: number;
  timeWindowMs: number;
}

export interface AuthRateLimits {
  /** Failed sign-ins per client IP and email. Successful sign-ins do not count. */
  loginFailuresPerIpAndEmail: RateLimit;
  /** Sign-in attempts per client IP, successful or not. */
  loginPerIp: RateLimit;
  /** Registration attempts per client IP. */
  registerPerIp: RateLimit;
}

/** PROPOSAL limits from ARCHITECTURE.md section 7. */
export const AUTH_RATE_LIMITS: AuthRateLimits = {
  loginFailuresPerIpAndEmail: { max: 5, timeWindowMs: 60 * 1000 },
  loginPerIp: { max: 20, timeWindowMs: 60 * 1000 },
  registerPerIp: { max: 5, timeWindowMs: 60 * 60 * 1000 },
};

export interface AuthRoutesOptions {
  db: Db;
  /** Adds `Secure` to the session cookie. True in production. */
  secureCookies: boolean;
  rateLimits: AuthRateLimits;
}

// Length limits beyond the 10-character password minimum are PROPOSALs (PRD decisions table).
const registerBodySchema = z.strictObject({
  email: z
    .string({ error: "Enter an email address." })
    .trim()
    .toLowerCase()
    .max(254, { error: "Use an email address of at most 254 characters." })
    .pipe(z.email({ error: "Enter a valid email address." })),
  displayName: z
    .string({ error: "Enter a display name." })
    .trim()
    .min(1, { error: "Enter a display name." })
    .max(80, { error: "Use a display name of at most 80 characters." }),
  password: z
    .string({ error: "Enter a password." })
    .min(10, { error: "Use at least 10 characters." })
    .max(256, { error: "Use a password of at most 256 characters." }),
});

// Sign-in checks only presence and the same upper bounds as registration; any other mismatch
// is reported as invalid credentials so the response says nothing about the account.
const loginBodySchema = z.strictObject({
  email: z
    .string({ error: "Enter an email address." })
    .trim()
    .toLowerCase()
    .min(1, { error: "Enter an email address." })
    .max(254, { error: "Use an email address of at most 254 characters." }),
  password: z
    .string({ error: "Enter a password." })
    .min(1, { error: "Enter a password." })
    .max(256, { error: "Use a password of at most 256 characters." }),
});

// Logout takes no input. A client may send no body or an empty JSON object.
const emptyBodySchema = z.strictObject({}).optional();

/** Maps Zod issues to one message per top-level field, for inline form errors. */
function fieldErrors(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.code === "unrecognized_keys" ? "_" : String(issue.path[0] ?? "_");
    fields[key] ??= issue.code === "unrecognized_keys" ? "Unexpected fields." : issue.message;
  }
  return fields;
}

function rateLimitConfig(limit: RateLimit) {
  return { rateLimit: { max: limit.max, timeWindow: limit.timeWindowMs } };
}

export function authRoutes({ db, secureCookies, rateLimits }: AuthRoutesOptions) {
  const cookieOptions = {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: secureCookies,
  } as const;

  function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
    // The cookie ends at the absolute expiry; the server also enforces the idle expiry.
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, expires: expiresAt });
  }

  return async function authPlugin(app: FastifyInstance): Promise<void> {
    // Verified against for unknown emails, so they take as long as a wrong password.
    const unknownUserHash = await argon2.hash(randomBytes(32).toString("base64url"), {
      type: argon2.argon2id,
    });

    // Counts failed sign-ins per IP and email: each attempt takes a slot, and a successful
    // sign-in gives its slot back.
    const loginFailures = app.createRateLimit({
      max: rateLimits.loginFailuresPerIpAndEmail.max,
      timeWindow: rateLimits.loginFailuresPerIpAndEmail.timeWindowMs,
      keyGenerator: (request: FastifyRequest) => {
        const email = loginBodySchema.safeParse(request.body).data?.email ?? "";
        return `${request.ip}\n${email}`;
      },
    });

    // The first request of a client fetches this token and sends it as `x-csrf-token` on every
    // POST, PUT, PATCH, and DELETE, including register and login.
    app.get("/csrf", async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { token: reply.generateCsrf() };
    });

    app.post(
      "/register",
      { config: rateLimitConfig(rateLimits.registerPerIp) },
      async (request, reply) => {
        const parsed = registerBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { email, displayName, password } = parsed.data;

        const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
        const session = newSession();
        try {
          // One statement creates the user and the session, so both exist or neither does.
          const user = await db.user.create({
            data: { email, displayName, passwordHash, sessions: { create: session.data } },
            select: { id: true, email: true, displayName: true },
          });
          setSessionCookie(reply, session.token, session.data.expiresAt);
          return reply.code(201).send({ user });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            return reply
              .code(409)
              .send({ error: "email_unavailable", fields: { email: DUPLICATE_EMAIL_MESSAGE } });
          }
          throw err;
        }
      },
    );

    app.post(
      "/login",
      { config: rateLimitConfig(rateLimits.loginPerIp) },
      async (request, reply) => {
        const parsed = loginBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { email, password } = parsed.data;

        const limit = await loginFailures(request);
        if (!limit.isAllowed && limit.isExceeded) {
          return reply.code(429).header("retry-after", String(limit.ttlInSeconds)).send({
            statusCode: 429,
            error: "Too Many Requests",
            message: "Too many failed sign-in attempts. Try again later.",
          });
        }

        const user = await db.user.findUnique({
          where: { email },
          select: { id: true, email: true, displayName: true, passwordHash: true },
        });
        const passwordMatches = await argon2.verify(
          user?.passwordHash ?? unknownUserHash,
          password,
        );
        if (user === null || !passwordMatches) {
          return reply.code(401).send(INVALID_CREDENTIALS);
        }
        await loginFailures(request, { refund: true });

        const session = newSession();
        await db.session.create({ data: { ...session.data, userId: user.id } });
        setSessionCookie(reply, session.token, session.data.expiresAt);
        return { user: { id: user.id, email: user.email, displayName: user.displayName } };
      },
    );

    app.post("/logout", async (request, reply) => {
      if (!emptyBodySchema.safeParse(request.body).success) {
        return reply
          .code(400)
          .send({ error: "invalid_input", fields: { _: "Unexpected fields." } });
      }
      const token = request.cookies[SESSION_COOKIE];
      const session = token === undefined ? null : await findActiveSession(db, token);
      reply.clearCookie(SESSION_COOKIE, cookieOptions);
      if (session === null) {
        return reply.code(401).send({ error: "unauthenticated" });
      }
      // Revokes only this session; the user's other sessions stay valid. When the Socket.IO
      // server exists, logout also emits `session:revoked` to this session's sockets after this
      // update commits and disconnects them.
      await db.session.updateMany({
        where: { id: session.sessionId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return reply.code(204).send();
    });

    // Memberships are added to this response when workspaces exist.
    app.get("/me", async (request, reply) => {
      const token = request.cookies[SESSION_COOKIE];
      const session = token === undefined ? null : await findActiveSession(db, token);
      if (session === null) {
        return reply.code(401).send({ error: "unauthenticated" });
      }
      return { user: session.user };
    });
  };
}
