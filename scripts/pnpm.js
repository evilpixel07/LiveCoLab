// Runs the pnpm that launched the current script, so root scripts work when pnpm
// is not on PATH (for example `corepack pnpm build`). Usage: node scripts/pnpm.js <args>
import { spawn } from "node:child_process";

const execPath = process.env.npm_execpath ?? "";
const args = process.argv.slice(2);

let child;
if (execPath === "") {
  // Not started by a package manager: fall back to pnpm on PATH.
  child = spawn("pnpm", args, { stdio: "inherit", shell: true });
} else if (/\.[cm]?js$/.test(execPath)) {
  child = spawn(process.execPath, [execPath, ...args], { stdio: "inherit" });
} else {
  child = spawn(execPath, args, { stdio: "inherit" });
}

// Forward termination to the child so dev servers and `start` shut down cleanly.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
