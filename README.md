<h1 align="center">LiveCoLab</h1>

<p align="center">
  Build and explore charts with your team, in real time.
  <br />
  <br />
  <a href="https://livecolab.onrender.com"><strong>Website</strong></a> ·
  <a href="https://livecolab.onrender.com/demo"><strong>Live demo</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#tech-stack"><strong>Tech stack</strong></a> ·
  <a href="#getting-started"><strong>Getting started</strong></a>
</p>

<a href="https://livecolab.onrender.com">
  <img src="docs/images/landing.png" alt="The LiveCoLab landing page: Build charts together, in real time" />
</a>

## About

LiveCoLab is a web app where a team works on the same chart at once. When one person changes the data, the chart type, or a comment, everyone else sees it without reloading.

**[Try the demo](https://livecolab.onrender.com/demo)**, no sign-up needed. You get your own workspace with real data, deleted after 24 hours. Open a chart in two windows to see edits arrive live. It runs on a free server, so the first visit can take a minute to load.

![A line chart with Mira's and Dev's cursors on it and the comments panel open](docs/images/shared-chart.png)

## Features

- **Live editing:** see your teammates' cursors and changes as they happen.
- **Comments and chat:** discuss a point or a range right on the chart.
- **Data import:** CSV, Excel, and JSON files up to 10 MB, or live weather and exchange rates.
- **Data cleanup:** filter, sort, group, and add computed columns.
- **Four chart types:** bar, line, scatter, and heatmap, with zoom, filters, and comparison of two datasets.
- **Version history:** preview and restore earlier versions.
- **Sharing:** viewer, editor, and admin roles, invites, public links, and embeds.

## Tech stack

- **Frontend:** [React](https://react.dev), [Vite](https://vite.dev), [ECharts](https://echarts.apache.org)
- **Backend:** [Node.js](https://nodejs.org), [Fastify](https://fastify.dev), [Socket.IO](https://socket.io)
- **Database:** [PostgreSQL](https://www.postgresql.org), [Prisma](https://www.prisma.io)
- **Language and validation:** [TypeScript](https://www.typescriptlang.org), [Zod](https://zod.dev)
- **Testing:** [Vitest](https://vitest.dev), [Playwright](https://playwright.dev), [axe](https://github.com/dequelabs/axe-core)
- **Hosting:** [Render](https://render.com), [Neon](https://neon.com), GitHub Actions

## How it works

1. **Check:** the server checks every edit against one shared set of permission rules.
2. **Save:** the edit is saved in PostgreSQL with the next revision number.
3. **Send:** only then does everyone else receive it, in the same order.

If two people change the same thing, the later saved edit wins. After a lost connection, the browser catches up on the revisions it missed.

## Performance

| Test                                                           | Result                 |
| -------------------------------------------------------------- | ---------------------- |
| 100 people editing for 5 minutes                               | 30,000 of 30,000 saved |
| Time for an edit to reach others                               | 21.6 ms (p95)          |
| Opening a chart with 10,000 rows                               | 0.6 s (p95)            |
| Saved edits lost over two dropped connections on the live site | 0 of 371               |

The first three were measured on one laptop (Intel i7-13650HX), without network delay. The free live server is slower and was not load tested.

## Getting started

### Prerequisites

- Node.js 24
- Docker, or your own PostgreSQL

### Setup

1. Install the packages and create your settings file, from the project folder:

   ```sh
   corepack enable
   pnpm install
   cp .env.example .env
   ```

2. Set these in `.env`:

   ```sh
   DATABASE_URL=postgresql://postgres@localhost:5432/livecolab
   TEST_DATABASE_URL=postgresql://postgres@localhost:5433/livecolab_test
   SESSION_SECRET=any-random-text-of-at-least-32-characters
   ```

3. Start the database and the app, then open http://localhost:5173:

   ```sh
   pnpm db:up
   pnpm db:migrate
   pnpm dev
   ```

## Testing

979 unit and server tests and 112 browser tests, which also check accessibility. They run on every push, and the site deploys only when they pass.

```sh
pnpm test
pnpm exec playwright install chromium
pnpm e2e
```
