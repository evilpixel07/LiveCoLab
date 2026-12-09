import argon2 from "argon2";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_COOKIE,
  createSessionToken,
  findSessionUser,
} from "./session.js";

/** Shown for an email that is already registered; it must not confirm that the account exists. */
export const DUPLICATE_EMAIL_MESSAGE = "Could not create the account with this email.";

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

/** Maps Zod issues to one message per top-level field, for inline form errors. */
function fieldErrors(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.code === "unrecognized_keys" ? "_" : String(issue.path[0] ?? "_");
    fields[key] ??= issue.code === "unrecognized_keys" ? "Unexpected fields." : issue.message;
  }
  return fields;
}

function setSessionCookie(reply: FastifyReply, token: string): void {
  // Minimal cookie so `/me` works. The login and logout work adds `Secure` in production,
  // Max-Age, sliding idle expiry, CSRF protection, and rate limiting on register and login.
  reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "lax" });
}

export function authRoutes(db: Db) {
  return async function authPlugin(app: FastifyInstance): Promise<void> {
    app.post("/register", async (request, reply) => {
      const parsed = registerBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const { email, displayName, password } = parsed.data;

      const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
      const { token, tokenHash } = createSessionToken();
      try {
        // One statement creates the user and the session, so both exist or neither does.
        const user = await db.user.create({
          data: {
            email,
            displayName,
            passwordHash,
            sessions: {
              create: { tokenHash, expiresAt: new Date(Date.now() + SESSION_ABSOLUTE_TTL_MS) },
            },
          },
          select: { id: true, email: true, displayName: true },
        });
        setSessionCookie(reply, token);
        return reply.code(201).send({ user });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          return reply
            .code(409)
            .send({ error: "email_unavailable", fields: { email: DUPLICATE_EMAIL_MESSAGE } });
        }
        throw err;
      }
    });

    // Memberships are added to this response when workspaces exist.
    app.get("/me", async (request, reply) => {
      const token = request.cookies[SESSION_COOKIE];
      const user = token === undefined ? null : await findSessionUser(db, token);
      if (user === null) {
        return reply.code(401).send({ error: "unauthenticated" });
      }
      return { user };
    });
  };
}
