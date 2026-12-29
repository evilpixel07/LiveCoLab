import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface Usage {
  cpuPercent: number;
  rssMb: number;
  loopDelayMs: number;
}

/** The built server on this computer, with its use of the computer. */
export interface LocalServer {
  origin: string;
  /** What the server used since the last call. 100% is one processor core. */
  usage: () => {
    cpuPercentMean: number;
    cpuPercentMax: number;
    rssMbMax: number;
    loopDelayMsMax: number;
  };
  stop: () => Promise<void>;
}

const HEALTH_TIMEOUT_MS = 20_000;

export async function startLocalServer(databaseUrl: string, port: number): Promise<LocalServer> {
  const origin = `http://127.0.0.1:${port}`;
  const logPath = join(mkdtempSync(join(tmpdir(), "livecolab-load-")), "server.log");
  const log = openSync(logPath, "w");
  const entry = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", new URL("./monitor.js", import.meta.url).href, entry],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        HOST: "127.0.0.1",
        PORT: String(port),
        APP_ORIGIN: origin,
      },
      stdio: ["ignore", log, log, "ipc"],
    },
  );
  closeSync(log);
  let samples: Usage[] = [];
  child.on("message", (usage) => samples.push(usage as Usage));
  const exited = new Promise<void>((done) => child.once("exit", () => done()));

  const stop = async () => {
    child.kill("SIGTERM");
    await exited;
  };
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    const healthy = await fetch(`${origin}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (healthy && child.exitCode === null) break;
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`The server did not start. Its log: ${logPath}`);
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  console.log(`Server log: ${logPath}`);
  return {
    origin,
    usage() {
      const taken = samples;
      samples = [];
      const most = (of: (usage: Usage) => number) => Math.round(Math.max(0, ...taken.map(of)));
      const cpu = taken.reduce((sum, usage) => sum + usage.cpuPercent, 0) / (taken.length || 1);
      return {
        cpuPercentMean: Math.round(cpu),
        cpuPercentMax: most((usage) => usage.cpuPercent),
        rssMbMax: most((usage) => usage.rssMb),
        loopDelayMsMax: most((usage) => usage.loopDelayMs),
      };
    },
    stop,
  };
}
