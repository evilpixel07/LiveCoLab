// Starts the Docker PostgreSQL databases from docker-compose.yml when Docker is available.
// Without Docker it explains how to use a local PostgreSQL install and exits 0, so
// `pnpm db:up && pnpm db:migrate` also works against a locally installed server.
import { spawnSync } from "node:child_process";

const docker = spawnSync("docker compose version", { stdio: "ignore", shell: true });

if (docker.status !== 0) {
  console.log(
    [
      "db:up: Docker was not found, so no containers were started.",
      "Use a local PostgreSQL server instead: create a development and a test database,",
      "then set DATABASE_URL and TEST_DATABASE_URL in .env (see .env.example).",
    ].join("\n"),
  );
} else {
  const up = spawnSync("docker compose up --detach --wait", {
    stdio: "inherit",
    shell: true,
  });
  process.exitCode = up.status ?? 1;
}
