// Load test (PRD DEP-03). By default it starts the built server on this computer with the test
// database: `pnpm build`, then `pnpm load`. Never run it together with the other tests, which
// empty that database. With LOAD_ORIGIN and LOAD_DATABASE_URL set it tests that deployment
// instead. It adds its own people and workspace, and removes only those at the end;
// `pnpm load --clean` removes what an interrupted run left behind.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createDb } from "@livecolab/server/src/db.js";
import { addLoadData, removeLoadData } from "./data.js";
import { runEdits } from "./edits.js";
import { timeOpening } from "./opening.js";
import { startLocalServer, type LocalServer } from "./server.js";

/** Away from the dev server (3000) and the browser tests (3100). */
const LOCAL_PORT = 3200;
/** The targets of AC-DEP-03-1 and AC-DEP-03-2, in ms at p95. */
const TARGETS = { remoteApply: 300, opening: 2000 };

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { values } = parseArgs({
  // pnpm passes a separating `--` on.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seconds: { type: "string", default: "300" },
    clients: { type: "string", default: "100" },
    charts: { type: "string", default: "5" },
    openings: { type: "string", default: "20" },
    clean: { type: "boolean", default: false },
  },
});
function whole(name: "seconds" | "clients" | "charts" | "openings", least: number): number {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < least) {
    throw new Error(`--${name} must be a whole number, at least ${least}`);
  }
  return value;
}
const seconds = whole("seconds", 0);
const clients = whole("clients", 1);
const charts = whole("charts", 1);
const openings = whole("openings", 0);

const remoteOrigin = process.env.LOAD_ORIGIN ?? "";
const databaseUrl =
  (remoteOrigin === "" ? process.env.TEST_DATABASE_URL : process.env.LOAD_DATABASE_URL) ?? "";
if (databaseUrl === "") {
  throw new Error(
    remoteOrigin === ""
      ? "TEST_DATABASE_URL is not set. Add it to .env (see .env.example)."
      : "LOAD_DATABASE_URL must be set with LOAD_ORIGIN: the database of that deployment.",
  );
}

const db = createDb(databaseUrl);
let server: LocalServer | undefined;
let passed = true;
try {
  if (!values.clean) {
    if (remoteOrigin === "") server = await startLocalServer(databaseUrl, LOCAL_PORT);
    const origin = remoteOrigin === "" ? (server?.origin ?? "") : new URL(remoteOrigin).origin;
    console.log(`Testing ${origin} with ${clients} people on ${charts} charts`);
    const data = await addLoadData(db, { clients, charts, rows: 1_000, largeRows: 10_000 });
    server?.usage();

    if (seconds > 0) {
      const edits = await runEdits(origin, data.clients, seconds);
      console.log("Edits", { ...edits, server: server?.usage() });
      passed &&=
        edits.remoteApply.p95 <= TARGETS.remoteApply &&
        edits.accepted === edits.sent &&
        edits.missing + edits.outOfOrder + edits.disconnects === 0;
    }
    const [first] = data.clients;
    if (openings > 0 && first !== undefined) {
      const opening = await timeOpening(origin, data, first, openings);
      console.log("Opening a chart with 10,000 rows", { ...opening, server: server?.usage() });
      passed &&= opening.p95 <= TARGETS.opening;
    }
    console.log(passed ? "PASS" : "FAIL", TARGETS);
  }
} finally {
  await server?.stop();
  console.log("Removed", await removeLoadData(db));
  await db.$disconnect();
}
process.exitCode = passed ? 0 : 1;
