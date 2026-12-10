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

Environment variables are listed in `.env.example`.

### Authentication and request security

- The web app has a registration screen at `/register` and a sign-in screen at `/signin`. Both check fields inline with the same limits as the server (email up to 254 characters, display name 3 to 80 characters, password 8 to 256 characters) and show the server's field errors next to the fields. After registering or signing in, you land on `/w`, which opens your first workspace (the one you joined first), or a create-workspace screen when you have none. The creator of a workspace is its admin. The workspace overview at `/w/<id>` lists its charts; until charts exist it shows an empty state with Create chart (disabled for now, and hidden from viewers). Signing out is in the account menu in the app header. Signed-out visitors to app routes (`/w/...`) are sent to `/signin`.
- The Playwright run first registers one shared account with one workspace through the API and reuses its cookies in the tests of signed-in screens, so a run stays under the registration limit below.
- `POST /api/auth/register`, `POST /api/auth/login`, and `POST /api/auth/logout` manage sessions; `GET /api/auth/me` returns the signed-in user and their workspace memberships (`{ user, memberships: [{ role, workspace: { id, name } }] }`).
- `GET /api/workspaces` lists your workspaces with your role; `POST /api/workspaces` with `{ "name": "..." }` (1 to 80 characters after trimming) creates one and makes you its admin. `GET /api/workspaces/:id` reads one, `PATCH /api/workspaces/:id` renames it (admins only; other members get 403), and `GET /api/workspaces/:id/members` lists members with their roles. The `:id` routes answer 404 to anyone who is not a member. The session cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` when `NODE_ENV=production`. Sessions expire after 7 days without use or 30 days after sign-in, whichever comes first.
- Every POST, PUT, PATCH, and DELETE needs an `x-csrf-token` header. A client calls `GET /api/auth/csrf` first (no sign-in needed); the response sets the CSRF secret cookie and returns `{ "token": "..." }` to send in the header. Requests without a valid token get 403.
- Sign-in is limited to 5 failed attempts per minute per IP and email and 20 attempts per minute per IP; registration to 5 per hour per IP. Over-limit requests get 429.
- Every response carries HSTS, `X-Content-Type-Options`, `Referrer-Policy`, and a Content Security Policy that allows only same-origin scripts, styles, fonts, and connections.
