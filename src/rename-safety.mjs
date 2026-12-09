/**
 * Loop protection for the Stop hook.
 *
 * The naming worker runs `claude -p`, which is itself a Claude Code session.
 * If that session ever fires the user's Stop hooks, the hook names the
 * worker's session by spawning another worker, and so on: tens of thousands
 * of sessions a day, each one billed against the user's plan.
 *
 * The worker flags in title-prompt.mjs (`--setting-sources ""`) should keep
 * hooks from loading at all. This module is the defence that does not rely
 * on Claude Code's flag semantics staying the same:
 *
 *   1. An environment variable the worker sets and the hook checks.
 *   2. A dedicated worker directory the hook refuses to act in.
 *   3. A circuit breaker: too many spawns in a minute and the hook stops
 *      spawning until the user resets it with `claude-rename reset`.
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { homedir, tmpdir } from "os";

export const WORKER_ENV = "CLAUDE_RENAME_WORKER";
export const WORKER_DIR_NAME = "claude-rename-worker";

const STATE_DIR = join(homedir(), ".claude");
export const SPAWN_LOG = join(STATE_DIR, ".session-namer-spawns");
export const BREAKER_FILE = join(STATE_DIR, ".session-namer-tripped");

export const DEFAULT_MAX_SPAWNS_PER_MINUTE = 20;
const WINDOW_MS = 60 * 1000;
// Rewrite the spawn log once it grows past this many lines.
const SPAWN_LOG_COMPACT_AT = 500;

/**
 * The directory every worker runs in. Resolved through realpath so that the
 * path the hook sees (`cwd` in the hook input, which Claude Code reports
 * resolved, e.g. /private/var/... on macOS) matches the one we spawned in.
 */
export function workerDir() {
  let base = tmpdir();
  try {
    base = realpathSync(base);
  } catch {}
  return join(base, WORKER_DIR_NAME);
}

/** True when this process, or the session that fired the hook, is a worker. */
export function isWorkerContext(env = process.env, cwd = "") {
  if (env[WORKER_ENV]) return true;
  return typeof cwd === "string" && cwd.includes(WORKER_DIR_NAME);
}

/** Environment for a worker child process. */
export function workerEnv(env = process.env) {
  return { ...env, [WORKER_ENV]: "1" };
}

export function readBreaker(path = BREAKER_FILE) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return existsSync(path) ? { reason: "unknown" } : null;
  }
}

export function resetBreaker(path = BREAKER_FILE, spawnLog = SPAWN_LOG) {
  let removed = false;
  for (const p of [path, spawnLog]) {
    try {
      unlinkSync(p);
      if (p === path) removed = true;
    } catch {}
  }
  return removed;
}

function recentSpawns(spawnLog, now) {
  let lines = [];
  try {
    lines = readFileSync(spawnLog, "utf-8").split("\n");
  } catch {
    return { recent: 0, total: 0 };
  }
  let recent = 0;
  let total = 0;
  for (const line of lines) {
    const t = Number(line);
    if (!Number.isFinite(t) || t <= 0) continue;
    total++;
    if (now - t < WINDOW_MS) recent++;
  }
  return { recent, total };
}

/**
 * Ask permission to spawn one worker. Records the spawn when allowed.
 * Trips the breaker, and keeps refusing, once more than `maxPerMinute`
 * spawns happened in the last minute.
 *
 * @returns {{ allowed: boolean, tripped: boolean, reason?: string }}
 */
export function acquireSpawnSlot({
  maxPerMinute = DEFAULT_MAX_SPAWNS_PER_MINUTE,
  now = Date.now(),
  spawnLog = SPAWN_LOG,
  breakerFile = BREAKER_FILE,
} = {}) {
  if (existsSync(breakerFile)) {
    return { allowed: false, tripped: true, reason: "breaker already tripped" };
  }

  const { recent, total } = recentSpawns(spawnLog, now);
  if (recent >= maxPerMinute) {
    const reason = `${recent} workers spawned in the last minute (limit ${maxPerMinute})`;
    try {
      mkdirSync(dirname(breakerFile), { recursive: true });
      writeFileSync(
        breakerFile,
        JSON.stringify({ trippedAt: new Date(now).toISOString(), reason }, null, 2) + "\n",
      );
    } catch {}
    return { allowed: false, tripped: true, reason };
  }

  try {
    mkdirSync(dirname(spawnLog), { recursive: true });
    if (total >= SPAWN_LOG_COMPACT_AT) {
      const keep = readFileSync(spawnLog, "utf-8")
        .split("\n")
        .filter((l) => Number(l) > 0 && now - Number(l) < WINDOW_MS);
      keep.push(String(now));
      writeFileSync(spawnLog, keep.join("\n") + "\n");
    } else {
      appendFileSync(spawnLog, `${now}\n`);
    }
  } catch {}
  return { allowed: true, tripped: false };
}

// ─── Leftovers ───────────────────────────────────────────────────────────────

/**
 * Directories Claude Code created for naming-worker sessions. Older versions
 * of this hook ran `claude -p` in a temp directory named claude-rename-worker
 * and saved every worker session there; with a hook loop that grows by tens
 * of gigabytes. Claude Code keeps a per-project folder under ~/.claude/projects
 * and a per-project cache folder, both named after the encoded cwd.
 */
export function findWorkerLeftovers(home = homedir()) {
  const roots = [
    join(home, ".claude", "projects"),
    join(home, "Library", "Caches", "claude-cli-nodejs"),
    join(home, ".cache", "claude-cli-nodejs"),
  ];
  const found = [];
  for (const root of roots) {
    let names;
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(WORKER_DIR_NAME)) continue;
      const path = join(root, name);
      try {
        if (!lstatSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      found.push({ path, ...dirStats(path) });
    }
  }
  return found;
}

function dirStats(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(p);
      } else {
        try {
          bytes += lstatSync(p).size;
          files++;
        } catch {}
      }
    }
  }
  return { bytes, files };
}
