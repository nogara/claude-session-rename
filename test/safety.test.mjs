import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
  rmSync,
} from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";

// Isolated home BEFORE importing modules: they read homedir() at import time.
const homeDir = mkdtempSync(join(tmpdir(), "claude-rename-safety-"));
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
mkdirSync(join(homeDir, ".claude", "projects"), { recursive: true });

const safety = await import("../src/rename-safety.mjs");
const titleModule = await import("../src/title-prompt.mjs");
const continuation = await import("../src/rename-continuation.mjs");

const hookPath = fileURLToPath(new URL("../src/hook.mjs", import.meta.url));
const binPath = fileURLToPath(new URL("../bin/claude-rename.mjs", import.meta.url));

// PATH with node only, so a test can never reach a real `claude` binary.
const NODE_ONLY_PATH = dirname(process.execPath);

function env(extra = {}) {
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: NODE_ONLY_PATH,
    CLAUDE_RENAME_WORKER: "",
    ...extra,
  };
}

function writeJsonl(path, entries) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function conversation(sessionId, userText = "Fix the flaky webhook retry test") {
  return [
    { type: "user", sessionId, message: { role: "user", content: userText } },
    {
      type: "assistant",
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Looking at the retry logic." }] },
    },
  ];
}

let counter = 0;
function newSession(userText) {
  counter++;
  const sessionId = `0000000${counter}-aaaa-bbbb-cccc-dddddddddddd`;
  const jsonlPath = join(homeDir, ".claude", "projects", "-proj", `${sessionId}.jsonl`);
  writeJsonl(jsonlPath, conversation(sessionId, userText));
  return { sessionId, jsonlPath };
}

const markerFor = (id) => join(homeDir, ".claude", ".session-namer-named", id);

function runHook(input, extraEnv = {}) {
  return spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(input),
    env: env(extraEnv),
    encoding: "utf-8",
    timeout: 10000,
  });
}

function clearBreaker() {
  safety.resetBreaker();
}

// ─── Worker detection ───────────────────────────────────────────────────────

test("isWorkerContext recognises the env marker and the worker directory", () => {
  assert.equal(safety.isWorkerContext({ CLAUDE_RENAME_WORKER: "1" }, "/home/me/code"), true);
  assert.equal(safety.isWorkerContext({}, "/private/var/folders/x/T/claude-rename-worker"), true);
  assert.equal(safety.isWorkerContext({}, "/home/me/code"), false);
  assert.equal(safety.isWorkerContext({}, undefined), false);
});

test("workerDir is the resolved temp dir, so it matches the cwd Claude Code reports", () => {
  assert.equal(safety.workerDir(), join(realpathSync(tmpdir()), "claude-rename-worker"));
});

test("workerEnv marks the child process", () => {
  assert.equal(safety.workerEnv({ A: "b" }).CLAUDE_RENAME_WORKER, "1");
  assert.equal(safety.workerEnv({ A: "b" }).A, "b");
});

test("worker flags keep hooks, MCP servers, tools and session files out of claude -p", () => {
  const flags = titleModule.WORKER_CLI_FLAGS;
  assert.ok(flags.includes("--no-session-persistence"));
  assert.ok(flags.includes("--strict-mcp-config"));
  assert.equal(flags[flags.indexOf("--setting-sources") + 1], "");
  assert.equal(flags[flags.indexOf("--tools") + 1], "");
});

// ─── Circuit breaker ────────────────────────────────────────────────────────

test("acquireSpawnSlot allows up to the limit, then trips and stays tripped", () => {
  const dir = mkdtempSync(join(tmpdir(), "breaker-"));
  const opts = { spawnLog: join(dir, "spawns"), breakerFile: join(dir, "tripped"), maxPerMinute: 3 };
  const now = 1_000_000_000_000;
  for (let i = 0; i < 3; i++) {
    assert.equal(safety.acquireSpawnSlot({ ...opts, now: now + i }).allowed, true);
  }
  const fourth = safety.acquireSpawnSlot({ ...opts, now: now + 3 });
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.tripped, true);
  assert.match(fourth.reason, /3 workers spawned in the last minute/);
  assert.ok(existsSync(opts.breakerFile));

  // Still refused a day later: only a reset resumes naming.
  assert.equal(safety.acquireSpawnSlot({ ...opts, now: now + 86_400_000 }).allowed, false);
  assert.equal(safety.resetBreaker(opts.breakerFile, opts.spawnLog), true);
  assert.equal(safety.acquireSpawnSlot({ ...opts, now: now + 86_400_000 }).allowed, true);
});

test("acquireSpawnSlot only counts spawns inside the last minute", () => {
  const dir = mkdtempSync(join(tmpdir(), "breaker-"));
  const opts = { spawnLog: join(dir, "spawns"), breakerFile: join(dir, "tripped"), maxPerMinute: 2 };
  const now = 1_000_000_000_000;
  assert.equal(safety.acquireSpawnSlot({ ...opts, now }).allowed, true);
  assert.equal(safety.acquireSpawnSlot({ ...opts, now: now + 1 }).allowed, true);
  assert.equal(safety.acquireSpawnSlot({ ...opts, now: now + 61_000 }).allowed, true);
});

test("acquireSpawnSlot compacts a long spawn log", () => {
  const dir = mkdtempSync(join(tmpdir(), "breaker-"));
  const spawnLog = join(dir, "spawns");
  const now = 1_000_000_000_000;
  writeFileSync(spawnLog, Array.from({ length: 600 }, (_, i) => String(now - 3_600_000 - i)).join("\n") + "\n");
  assert.equal(
    safety.acquireSpawnSlot({ spawnLog, breakerFile: join(dir, "tripped"), now }).allowed,
    true,
  );
  assert.equal(readFileSync(spawnLog, "utf-8").trim(), String(now));
});

// ─── Hook end to end ────────────────────────────────────────────────────────

test("hook spawns a namer for a normal session", () => {
  clearBreaker();
  const { sessionId, jsonlPath } = newSession();
  const r = runHook({ session_id: sessionId, transcript_path: jsonlPath, cwd: "/home/me/code" });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true });
  assert.ok(existsSync(markerFor(sessionId)), "marker should be written when a namer is spawned");
});

test("hook does nothing when it runs inside a naming worker (env marker)", () => {
  clearBreaker();
  const { sessionId, jsonlPath } = newSession();
  const r = runHook(
    { session_id: sessionId, transcript_path: jsonlPath, cwd: "/home/me/code" },
    { CLAUDE_RENAME_WORKER: "1" },
  );
  assert.deepEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true });
  assert.equal(existsSync(markerFor(sessionId)), false);
});

test("hook does nothing for a session in the worker directory", () => {
  clearBreaker();
  const { sessionId, jsonlPath } = newSession();
  const r = runHook({ session_id: sessionId, transcript_path: jsonlPath, cwd: safety.workerDir() });
  assert.deepEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true });
  assert.equal(existsSync(markerFor(sessionId)), false);
});

test("hook stops spawning once the breaker trips, and status reports it", () => {
  clearBreaker();
  writeFileSync(join(homeDir, ".claude-rename.json"), JSON.stringify({ maxSpawnsPerMinute: 2 }));
  try {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const { sessionId, jsonlPath } = newSession();
      runHook({ session_id: sessionId, transcript_path: jsonlPath, cwd: "/home/me/code" });
      ids.push(sessionId);
    }
    assert.deepEqual(
      ids.map((id) => existsSync(markerFor(id))),
      [true, true, false, false],
    );
    assert.ok(existsSync(safety.BREAKER_FILE));
    const log = readFileSync(join(homeDir, ".claude-rename.log"), "utf-8");
    assert.equal(log.match(/Circuit breaker tripped/g).length, 1, "trip is logged once");

    const status = spawnSync(process.execPath, [binPath, "status"], { env: env(), encoding: "utf-8" });
    assert.match(status.stdout, /Breaker:\s+TRIPPED/);

    const reset = spawnSync(process.execPath, [binPath, "reset"], { env: env(), encoding: "utf-8" });
    assert.match(reset.stdout, /Circuit breaker reset/);
    assert.equal(existsSync(safety.BREAKER_FILE), false);
  } finally {
    rmSync(join(homeDir, ".claude-rename.json"), { force: true });
    clearBreaker();
  }
});

// ─── Cleanup ────────────────────────────────────────────────────────────────

test("cleanup lists worker leftovers on a dry run and deletes them with --yes", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-rename-cleanup-"));
  const enc = "-private-var-folders-ab-T-claude-rename-worker";
  const projectLeft = join(home, ".claude", "projects", enc);
  const cacheLeft = join(home, "Library", "Caches", "claude-cli-nodejs", enc);
  const realProject = join(home, ".claude", "projects", "-Users-me-code");
  writeJsonl(join(projectLeft, "a.jsonl"), [{ type: "user" }]);
  writeJsonl(join(cacheLeft, "mcp-logs", "b.jsonl"), [{ type: "log" }]);
  writeJsonl(join(realProject, "keep.jsonl"), [{ type: "user" }]);

  const found = safety.findWorkerLeftovers(home).map((l) => l.path).sort();
  assert.deepEqual(found, [cacheLeft, projectLeft].sort());

  const e = { ...env(), HOME: home, USERPROFILE: home };
  const dry = spawnSync(process.execPath, [binPath, "cleanup"], { env: e, encoding: "utf-8" });
  assert.match(dry.stdout, /dry run/);
  assert.match(dry.stdout, /Would free/);
  assert.ok(existsSync(projectLeft));

  const status = spawnSync(process.execPath, [binPath, "status"], { env: e, encoding: "utf-8" });
  assert.match(status.stdout, /Leftovers:.*2 worker directories/);

  const real = spawnSync(process.execPath, [binPath, "cleanup", "--yes"], { env: e, encoding: "utf-8" });
  assert.match(real.stdout, /Freed/);
  assert.equal(existsSync(projectLeft), false);
  assert.equal(existsSync(cacheLeft), false);
  assert.ok(existsSync(join(realProject, "keep.jsonl")), "real sessions are untouched");
});

// ─── Continuation ───────────────────────────────────────────────────────────

test("continuation phrase names the session <base>-ptN without calling claude", () => {
  const projectDir = join(homeDir, ".claude", "projects", "-cont");
  const prior = "11111111-aaaa-bbbb-cccc-dddddddddddd";
  writeJsonl(join(projectDir, `${prior}.jsonl`), [
    ...conversation(prior),
    { type: "custom-title", customTitle: "fix-webhook-retry-pt2", sessionId: prior },
  ]);
  const sessionId = "22222222-aaaa-bbbb-cccc-dddddddddddd";
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeJsonl(jsonlPath, conversation(sessionId, "This is a continuation of fix-webhook-retry, keep going"));

  const r = spawnSync(process.execPath, [hookPath, "--name", sessionId, jsonlPath], {
    env: env(),
    encoding: "utf-8",
    timeout: 10000,
  });
  assert.equal(r.status, 0);
  const titles = readFileSync(jsonlPath, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "custom-title");
  assert.deepEqual(titles.map((t) => t.customTitle), ["fix-webhook-retry-pt3"]);
});

test("computeContinuationTitle keeps the result within 50 characters", () => {
  const base = "a".repeat(60);
  const title = continuation.computeContinuationTitle(base, join(homeDir, "nowhere"));
  assert.ok(title.length <= 50);
  assert.match(title, /-pt2$/);
});

test("install copies the helper modules the hook imports", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-rename-install-"));
  const e = { ...env(), HOME: home, USERPROFILE: home };
  const r = spawnSync(process.execPath, [binPath, "install"], { env: e, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  for (const name of ["claude-rename.mjs", "title-prompt.mjs", "rename-safety.mjs", "rename-continuation.mjs"]) {
    assert.ok(existsSync(join(home, ".claude", "hooks", name)), name);
  }
  // The installed hook must load from its own directory.
  const installed = join(home, ".claude", "hooks", "claude-rename.mjs");
  const out = spawnSync(process.execPath, [installed], { input: "{}", env: e, encoding: "utf-8" });
  assert.deepEqual(JSON.parse(out.stdout), { continue: true, suppressOutput: true });

  spawnSync(process.execPath, [binPath, "uninstall"], { env: e, encoding: "utf-8" });
  assert.equal(existsSync(join(home, ".claude", "hooks", "rename-safety.mjs")), false);
});
