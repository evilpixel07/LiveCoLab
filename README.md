# LiveCoLab

LiveCoLab is a web app for teams to create and explore data visualizations together.
It is designed for real-time collaboration on charts, datasets, and annotations.
The project plans to support file imports, public data sources, and shareable charts.

## Getting started

Requires Node 24 (see `.nvmrc`). pnpm is pinned in `package.json`; if `pnpm` is not on your PATH, prefix every command with `corepack`, for example `corepack pnpm install`.

Verified commands:

| Command | What it does |
| --- | --- |
| `pnpm install` | Installs all workspace packages. |
| `pnpm dev` | Runs the Fastify server on port 3000 (restarts on change) and the Vite dev server on http://localhost:5173, which forwards `/api`, `/healthz`, and `/socket.io` to the server. |
| `pnpm build` | Builds the React app into `apps/web/dist` and bundles the server into `apps/server/dist`. |
| `pnpm start` | Runs the built server on `PORT` (default 3000). It serves `/healthz`, the built web app, and `index.html` for app routes such as `/w/:id`. Run `pnpm build` first. |
| `pnpm lint` | ESLint on the whole repository. |
| `pnpm typecheck` | TypeScript project build (`tsc -b`) without emitting files. |
| `pnpm format` / `pnpm format:check` | Prettier write or check. |
| `pnpm test` | Vitest tests in every package. Server tests run against `TEST_DATABASE_URL` only: the test setup applies all migrations to that database once, then empties its tables before each test file. |
| `pnpm e2e` | Builds the app, then runs the Playwright tests in `e2e/` with Chromium. Playwright starts the built server on port 3100 against `TEST_DATABASE_URL` (it applies the migrations first) and stops it afterwards. Install the browser once with `pnpm exec playwright install chromium`. |
| `pnpm db:up` | Starts PostgreSQL 16 from `docker-compose.yml` (development database on port 5432, test database on port 5433) when Docker is installed. Without Docker it prints how to use a local PostgreSQL server and exits 0, so `pnpm db:up && pnpm db:migrate` still works. |
| `pnpm db:migrate` | Applies Prisma migrations to `DATABASE_URL` (`prisma migrate dev`) and regenerates the Prisma Client. |
| `pnpm db:reset` | Drops and recreates the `DATABASE_URL` database from the migrations, then regenerates the client. It asks for confirmation first. |
| `pnpm db:studio` | Opens Prisma Studio for the `DATABASE_URL` database. |

### Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and pull request. It installs with `pnpm install --frozen-lockfile`, then runs lint, format check, typecheck, the unit and integration tests against a PostgreSQL 16 service container, and the Playwright tests. The database credentials in the workflow belong to that throwaway container only.

### Database

The server needs PostgreSQL. Copy `.env.example` to `.env` and set two connection strings to two different databases: `DATABASE_URL` for development and `TEST_DATABASE_URL` for tests. The server, the Prisma CLI, and the tests read `.env` from the repository root; variables already set in the environment take precedence. `GET /healthz` runs `SELECT 1` and returns 200 `{"ok":true}` when the database answers and 503 `{"ok":false}` when it does not.

- **Docker:** run `pnpm db:up`. The containers accept the `postgres` user without a password on 127.0.0.1 only; the matching URLs are in the comments at the top of `docker-compose.yml`.
- **Local PostgreSQL (no Docker):** install PostgreSQL (verified with PostgreSQL 18 on Windows), create a development database and a test database (for example `livecolab` and `livecolab_test`), and put their connection strings in `.env`. Then run `pnpm db:migrate`.

The Prisma Client is generated into `apps/server/src/generated` on `pnpm install` and after `db:migrate` and `db:reset`. It is not committed.

Environment variables are listed in `.env.example`. `APP_ORIGIN` is the app's public origin (https in production), and invite links start with it. The server refuses to start without it when `NODE_ENV` is `production` or `test`; in development it defaults to http://localhost:5173, the Vite dev server.

### Authentication and request security

- The web app has a registration screen at `/register` and a sign-in screen at `/signin`. Both check fields inline with the same limits as the server (email up to 254 characters, display name 3 to 80 characters, password 8 to 256 characters) and show the server's field errors next to the fields. After registering or signing in, you land on `/w`, which opens your first workspace (the one you joined first), or a create-workspace screen when you have none. The creator of a workspace is its admin. The workspace overview at `/w/<id>` lists the charts you can view with their title, type, dataset, and last updated time, most recently updated first. Editors and admins see Create chart, which adds a bar chart named "Monthly visits" bound to a new "Sample data" dataset (January 120, February 145, March 170, April 155); viewers do not see it. Opening and editing a chart is not available yet. Signing out is in the account menu in the app header. Signed-out visitors to app routes (`/w/...`) are sent to `/signin`.
- Admins invite people from the workspace's Settings page: choose a role (viewer, editor, or admin), create an invite link, and copy it. The full link is shown only once; the server stores only a hash of its token. A link works once and expires after 7 days, and admins can revoke unused links from the same page. Opening a link at `/invite/<token>` shows the workspace name and role and a Join workspace button; signed-out visitors are sent to sign in or register and then come back to the invite. Expired, used, and revoked links show "This invite is no longer valid". Someone who is already a member keeps their current role, and the link stays unused.
- The Playwright run first registers one shared account with one workspace through the API and reuses its cookies in the tests of signed-in screens. The end-to-end server sets `TEST_REGISTER_LIMIT_PER_HOUR=20` (honored only when `NODE_ENV=test`), because the suite registers more accounts than the production limit below allows.
- `POST /api/auth/register`, `POST /api/auth/login`, and `POST /api/auth/logout` manage sessions; `GET /api/auth/me` returns the signed-in user and their workspace memberships (`{ user, memberships: [{ role, workspace: { id, name } }] }`).
- `GET /api/workspaces` lists your workspaces with your role; `POST /api/workspaces` with `{ "name": "..." }` (1 to 80 characters after trimming) creates one and makes you its admin. `GET /api/workspaces/:id` reads one, `PATCH /api/workspaces/:id` renames it (admins only; other members get 403), and `GET /api/workspaces/:id/members` lists members with their roles. Admins create invites with `POST /api/workspaces/:id/invites` and `{ "role": "editor" }` (the response holds the token and the full link once; the server builds the link from `APP_ORIGIN`, never from the request's host), list them with `GET /api/workspaces/:id/invites` (every active invite plus the newest 100 used, revoked, or expired ones), and revoke one with `DELETE /api/invites/:inviteId`. A signed-in user reads an invite with `GET /api/invites/:token` and joins with `POST /api/invites/:token/accept`. `GET /api/workspaces/:id/charts` lists the charts you can view; `POST /api/workspaces/:id/charts` with `{ "type": "bar" }` and an optional `"title"` (1 to 80 characters after trimming) creates one (editors and admins; viewers get 403). `GET /api/charts/:id` returns the chart snapshot: `chart`, `config`, `revision`, `datasetRevision`, `columns`, `rows` (each with a stable `id` and `data` keyed by column ID, in row order), and your `level` (`view`, `edit`, or `manage`). The `:id` routes answer 404 to anyone who is not a member of the workspace the resource is stored in. The session cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` when `NODE_ENV=production`. Sessions expire after 7 days without use or 30 days after sign-in, whichever comes first. Signed in, the app opens a Socket.IO connection at `/socket.io` (WebSocket transport only). The server refuses the handshake unless the Origin is `APP_ORIGIN` and the session cookie names an active session. `chart:join` with `{ "chartId": "..." }` answers with a `chart:snapshot` event (the same data as `GET /api/charts/:id`, plus `chartId`) and the ack `{ "ok": true, "chartId", "level" }`; an unknown chart, a chart in another workspace, and a chart you may not view all get `{ "ok": false, "code": "not_found" }`. `chart:leave` with `{ "chartId": "..." }` leaves the chart's room. Inbound socket messages are capped at 64 KiB. Logging out sends `session:revoked` to that session's sockets and disconnects them; sockets whose session expires are disconnected the same way within 30 seconds. Other sessions of the same user stay connected. When a member's access to a joined chart drops, the server sends `access:changed` with `{ "chartId", "level" }`; at level `none` the socket has left the chart's room and receives nothing more for it.
- Every POST, PUT, PATCH, and DELETE needs an `x-csrf-token` header. A client calls `GET /api/auth/csrf` first (no sign-in needed); the response sets the CSRF secret cookie and returns `{ "token": "..." }` to send in the header. Requests without a valid token get 403.
- Sign-in is limited to 5 failed attempts per minute per IP and email and 20 attempts per minute per IP; registration to 5 per hour per IP; invite lookups and accepts to 60 per minute per IP each. Over-limit requests get 429. Request logs replace invite tokens in URLs with `[redacted]`.
- Every response carries HSTS, `X-Content-Type-Options`, `Referrer-Policy`, and a Content Security Policy that allows only same-origin scripts, styles, fonts, and connections.
