#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const serverPath = resolve(repoRoot, "packages/server/dist/index.js");

// Must match RESTART_EXIT_CODE in packages/server/src/updater.ts
const RESTART_EXIT_CODE = 75;

const cmd = process.argv[2];

// `tracer-sh --help` / `-h` / `help` — usage for every subcommand.
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}

// `tracer-sh --version` / `-v` — print the installed version.
if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  process.stdout.write(getVersion() + "\n");
  process.exit(0);
}

// `tracer analyze "<message>" [--session <id>] [--provider <name>] [--json]`
// Runs the investigation agent on the already-running local server and prints
// the final analysis. Lets other local agents (e.g. Claude Code) drive Tracer.
if (cmd === "analyze") {
  await runAnalyze(process.argv.slice(3));
  process.exit(0);
}

/** Read the package version (best-effort; "unknown" if package.json is unreadable). */
function getVersion() {
  try {
    return JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function printHelp() {
  process.stdout.write(`Tracer ${getVersion()} — local-first AI observability agent

Usage:
  tracer-sh                                  Start the Tracer server (default http://127.0.0.1:3579)
  tracer-sh analyze "<message>" [options]    Run a headless investigation, or a direct query, on a running server
  tracer-sh --help                           Show this help
  tracer-sh --version                        Print the version

analyze options:
  -s, --session <id>     Resume an existing session by id (preserves full context)
  -p, --provider <name>  Scope to one provider (newrelic, gcp, posthog); omit for unified mode
  -m, --mode <mode>      investigate (default): the agent investigates the question.
                         direct: run NRQL or HogQL without a model or session,
                         and print result rows as JSON. Needs --provider when more
                         than one provider is connected.
      --json             Print the full JSON envelope:
                         { sessionId, status, analysis, review, queries, usage, model }.
                         Direct mode: { status, mode, provider, result }.
                         The "queries" array holds the FULL raw rows and can be very
                         large. Without --json, stdout is just the analysis prose and the
                         line "session <id> · <model>" is written to stderr.

Environment:
  TRACER_PORT            Server port (default 3579)
  TRACER_HOST            Bind/target host (default 127.0.0.1)
  TRACER_TOKEN           API token of the server; analyze sends it as a bearer token
  TRACER_SKIP_BUILD      Skip the source-checkout rebuild-on-launch check

Examples:
  tracer-sh
  tracer-sh analyze "Why did checkout error rate spike after 14:00 UTC?"
  tracer-sh analyze "Now break that down by service." --session <id>
  tracer-sh analyze "Top 5 slowest GCP Cloud Run requests." --provider gcp
  tracer-sh analyze "SELECT count(*) FROM Transaction SINCE 1 hour ago" --mode direct --provider newrelic
`);
}

// node:http has no header or body timeout, unlike fetch (undici stops waiting after 300 s); an analysis can run longer.
function postJson(url, payload) {
  return new Promise((resolveResponse, reject) => {
    const headers = { "content-type": "application/json" };
    if (process.env.TRACER_TOKEN) headers.authorization = `Bearer ${process.env.TRACER_TOKEN}`;
    const req = request(url, { method: "POST", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolveResponse({ ok: res.statusCode >= 200 && res.statusCode < 300, statusText: res.statusMessage, data });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function runAnalyze(args) {
  let message;
  let sessionId;
  let provider;
  let mode = "investigate";
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") { printHelp(); process.exit(0); }
    if (["--provider", "-p", "--session", "-s", "--mode", "-m"].includes(a) &&
        (!args[i + 1]?.trim() || args[i + 1].startsWith("-"))) {
      console.error("Missing value for " + a);
      process.exit(2);
    }
    else if (a === "--json") asJson = true;
    else if (a === "--session" || a === "-s") sessionId = args[++i];
    else if (a === "--provider" || a === "-p") provider = args[++i];
    else if (a === "--mode" || a === "-m") mode = args[++i];
    else if (message === undefined && !a.startsWith("-")) message = a;
    else {
      console.error("Unexpected argument. See tracer-sh analyze --help.");
      process.exit(2);
    }
  }

  if (!message || (mode !== "investigate" && mode !== "direct") || (mode === "direct" && sessionId)) {
    console.error('Usage: tracer-sh analyze "<message>" [--mode investigate|direct] [--session <id>] [--provider <name>] [--json]\n(--session applies to investigate mode only)');
    process.exit(2);
  }

  const host = process.env.TRACER_HOST || "127.0.0.1";
  const port = process.env.TRACER_PORT || "3579";
  const url = `http://${host}:${port}/api/v1/analyze`;

  let res;
  try {
    res = await postJson(url, { message, sessionId, provider, mode });
  } catch (err) {
    const code = err?.code ?? err?.cause?.code;
    if (code === "ECONNREFUSED") {
      console.error(`Could not reach Tracer at ${url}. Is the server running? Start it with: tracer-sh`);
    } else {
      console.error(`Request to ${url} failed: ${err?.cause?.message ?? err?.message ?? err}`);
    }
    process.exit(1);
  }

  const data = res.data;

  if (!res.ok || data.status === "error") {
    console.error(`Error: ${data.error || res.statusText}`);
    process.exit(1);
  }

  if (mode === "direct") {
    if (data.mode !== "direct" || !Object.hasOwn(data, "result")) {
      console.error("The server did not return a direct query result. Check its version.");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(asJson ? data : data.result, null, 2) + "\n");
  } else if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  } else {
    process.stdout.write((data.analysis || "") + "\n");
    console.error(`session ${data.sessionId}${data.model ? ` · ${data.model}` : ""}`);
  }
}

const banner = `
  ╔═══════════════════════════════════╗
  ║       Tracer Debug Platform       ║
  ╚═══════════════════════════════════╝
`;

console.log(banner);

ensureFreshBuild();

/**
 * Source checkouts (git clone / npm link) serve whatever was last built into
 * packages/*\/dist, which silently goes stale after a pull or local commit —
 * the version number updates but the running code doesn't. Detect that here
 * and rebuild before starting the server. Published npm installs ship only
 * prebuilt dist (no src/), so this is a no-op for them.
 */
function ensureFreshBuild() {
  if (process.env.TRACER_SKIP_BUILD) return;
  const isSourceCheckout = existsSync(join(repoRoot, "packages/server/src"));
  if (!isSourceCheckout) return;

  const distEntries = [
    join(repoRoot, "packages/shared/dist"),
    serverPath,
    join(repoRoot, "packages/web/dist/index.html"),
  ];
  const missingDist = distEntries.some((p) => !existsSync(p));

  // Compare the newest source/config mtime against the oldest build output:
  // if anything was edited after the last full build, the dist is stale.
  const sourceInputs = [
    join(repoRoot, "package.json"),
    join(repoRoot, "pnpm-lock.yaml"),
    ...["shared", "server", "web"].flatMap((p) => [
      join(repoRoot, `packages/${p}/src`),
      join(repoRoot, `packages/${p}/package.json`),
    ]),
    join(repoRoot, "packages/web/index.html"),
    join(repoRoot, "packages/web/vite.config.ts"),
  ];
  const stale = missingDist
    || newestMtime(sourceInputs) > Math.min(...distEntries.map((p) => newestMtime([p])));
  if (!stale) return;

  console.log(missingDist
    ? "No build found for this source checkout — building..."
    : "Source has changed since the last build — rebuilding...");

  const run = (args) => spawnSync("pnpm", args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32", // pnpm is pnpm.cmd on Windows
  }).status === 0;
  const built = (run(["install", "--frozen-lockfile"]) || run(["install"])) && run(["build"]);

  if (!built) {
    if (missingDist) {
      console.error("\nBuild failed and no previous build exists. Fix the build and retry, or run `pnpm build` manually.");
      process.exit(1);
    }
    console.error("\nWARNING: rebuild failed — starting the PREVIOUS build, which does not include your latest changes.");
    console.error("Run `pnpm build` manually to see the error.\n");
  }
}

/** Newest mtime (ms) across files and directories (recursive, skipping build output). */
function newestMtime(paths) {
  let newest = 0;
  for (const p of paths) {
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        newest = Math.max(newest, newestMtime([join(p, entry.name)]));
      }
    } else {
      newest = Math.max(newest, st.mtimeMs);
    }
  }
  return newest;
}

// Restart loop: if server exits with code 75, it means an update was applied
let child = null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child?.kill(signal));
}
while (true) {
  child = spawn(process.execPath, [serverPath], { stdio: "inherit", env: process.env });
  const [status, signal] = await new Promise((resolveExit) => {
    child.once("error", () => resolveExit([1, null]));
    child.once("exit", (code, sig) => resolveExit([code, sig]));
  });
  child = null;
  if (status !== RESTART_EXIT_CODE) {
    process.exit(status ?? (signal ? 128 + (signal === "SIGINT" ? 2 : 15) : 1));
  }
  console.log("\nRestarting after update...\n");
}
