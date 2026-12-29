// Checks the built landing page against its size budgets. Run `pnpm build` first.
// Sizes are gzipped: the host compresses at least as well. Exits 1 when a budget is exceeded or
// when a measured part cannot be found.
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const KB = 1000;
const dist = new URL("../apps/web/dist/", import.meta.url);
const read = (/** @type {string} */ path) => readFileSync(new URL(path, dist));

/** The first group of every match. */
const all = (/** @type {string} */ text, /** @type {RegExp} */ pattern) =>
  [...text.matchAll(pattern)].map((match) => match[1] ?? "");

/** A script with every script it imports before it can run. */
function withImports(/** @type {string} */ name, seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  const code = read(`assets/${name}`).toString();
  for (const next of all(code, /(?:from|import)\s*["'`]\.\/([^"'`]+\.js)["'`]/g)) {
    withImports(next, seen);
  }
  return seen;
}

const gzipped = (/** @type {Iterable<string>} */ names) =>
  [...names].reduce((sum, name) => sum + gzipSync(read(`assets/${name}`)).length, 0);

const html = read("landing.html").toString();
const [heroPoster = ""] = all(html, /(<svg class="poster".*?<\/svg>)/gs);
const page = new Set(
  all(html, /src="\/assets\/([^"]+\.js)"/g).flatMap((name) => [...withImports(name)]),
);
const scenes = readdirSync(new URL("assets/", dist)).filter((name) => /^scene-.+\.js$/.test(name));
const [scene] = scenes;
if (heroPoster === "" || page.size === 0 || scene === undefined || scenes.length !== 1) {
  console.error("landing budget: the hero picture, the page's script, or one scene is missing.");
  process.exit(1);
}
const only3d = [...withImports(scene)].filter((name) => !page.has(name));

const checks = [
  // The picture is part of the page's HTML, so it counts at its full size.
  { name: "Hero picture (uncompressed)", bytes: Buffer.byteLength(heroPoster), limit: 150 * KB },
  { name: `3D scripts (${only3d.join(", ")})`, bytes: gzipped(only3d), limit: 400 * KB },
];
for (const { name, bytes, limit } of checks) {
  const over = bytes >= limit;
  console.log(
    `${over ? "OVER" : "ok  "} ${name}: ${(bytes / KB).toFixed(1)} KB of ${limit / KB} KB`,
  );
  if (over) process.exitCode = 1;
}
