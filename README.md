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
| `pnpm test` | Vitest unit tests in every package. |

Planned commands (not available yet): `pnpm db:up`, `pnpm db:migrate`, `pnpm db:reset`, `pnpm db:studio` (T003) and `pnpm e2e` (T004).

Environment variables are listed in `.env.example`.
