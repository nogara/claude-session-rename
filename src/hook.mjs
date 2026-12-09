#!/usr/bin/env node

/**
 * Claude Code Session Auto-Namer — Stop Hook
 *
 * Fires after each assistant turn. On the first meaningful exchange of a
 * new session, spawns a background worker that names it via `claude -p`.
 *
 * No separate API key needed — uses your existing Claude Code subscription.
 * Always outputs { continue: true, suppressOutput: true } so the user
 * never sees any hook output.
 *
 * Flow:
 *   Stop fires → session needs naming? → spawn background `claude -p` worker
 *   Worker generates title → writes to JSONL → marks done
 *
 * Install: claude-rename install
 * This file is copied to ~/.claude/hooks/ together with title-prompt.mjs.
 */

// Stamped at install time so `claude-rename status` can report which
// version of the hook is actually installed. Keep this line intact.
export const HOOK_VERSION = "__CLAUDE_RENAME_VERSION__";

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  realpathSync,
} from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import {
  buildTitlePrompt,
  generateTitleViaCLI,
  parseResumePrompt,
  assignChainPart,
  formatChainTitle,
} from "./title-prompt.mjs";
import {
  isWorkerContext,
  acquireSpawnSlot,
  DEFAULT_MAX_SPAWNS_PER_MINUTE,
} from "./rename-safety.mjs";
import {
  detectContinuation,
  computeContinuationTitle,
  PICKUP_COMMAND_TAG,
} from "./rename-continuation.mjs";

const MARKER_DIR = join(homedir(), ".claude", ".session-namer-named");
const CHAIN_REGISTRY = join(homedir(), ".claude", ".session-namer-chains.json");
const LOG_FILE = join(homedir(), ".claude-rename.log");
// A "naming" marker older than this is treated as abandoned and retried.
// The worker's own claude -p timeout is 30s, so 5 minutes is generous.
export const STALE_MARKER_MS = 5 * 60 * 1000;

// ─── Background Worker Mode ─────────────────────────────────────────────────
// When invoked with --name, we're the background worker doing AI naming via claude -p.

// Compare resolved paths: when ~/.claude or its hooks folder is a symlink
// (dotfiles setups), argv[1] is the link path while import.meta.url is the
// target, and a plain comparison would make the hook silently do nothing.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
const IS_MAIN = isMainModule();

if (IS_MAIN && process.argv.includes("--name")) {
  const idx = process.argv.indexOf("--name");
  const sessionId = process.argv[idx + 1];
  const jsonlPath = process.argv[idx + 2];

  if (sessionId && jsonlPath) {
    try {
      await nameSessionAI(sessionId, jsonlPath);
    } catch (err) {
      log(`Worker error for ${sessionId}: ${err.message}`);
    }
  }
  process.exit(0);
}

// ─── Hook Mode (stdin) ──────────────────────────────────────────────────────

async function main() {
  try {
    // A naming worker's own `claude -p` session must never be named: that is
    // how one Stop hook turns into an endless chain of workers.
    if (isWorkerContext(process.env)) {
      output();
      return;
    }

    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      output();
      return;
    }

    if (isWorkerContext({}, data.cwd || data.directory || "")) {
      output();
      return;
    }

    const sessionId = data.sessionId || data.session_id || "";
    if (data.stop_hook_active) {
      output();
      return;
    }

    const stopReason = (
      data.stop_reason ||
      data.stopReason ||
      ""
    ).toLowerCase();

    // Never block context-limit, abort, or cancel stops
    if (
      stopReason.includes("context") ||
      stopReason.includes("abort") ||
      stopReason.includes("cancel")
    ) {
      output();
      return;
    }

    if (!sessionId) {
      output();
      return;
    }

    const markerPath = join(MARKER_DIR, sessionId);
    // Claude Code always supplies transcript_path to hooks. We used to fall
    // back to re-deriving it from cwd, but that required reproducing Claude
    // Code's private path-encoding scheme, which has changed and differs per
    // platform. If it's absent we simply skip.
    const jsonlPath = resolveTranscriptPath(data.transcript_path || data.transcriptPath);
    if (!jsonlPath) {
      output();
      return;
    }

    // Already fully named? (marker contains "done")
    if (isMarkerDone(markerPath)) {
      output();
      return;
    }

    if (!existsSync(jsonlPath)) {
      output();
      return;
    }

    // Check if title was written (by backfill or a previous worker)
    const titleStatus = hasCustomTitleInJsonl(jsonlPath);
    if (titleStatus === null) {
      output();
      return;
    }
    if (titleStatus) {
      markDone(markerPath);
      output();
      return;
    }

    // Not enough conversation yet? Skip.
    if (!hasMinimalConversation(jsonlPath)) {
      output();
      return;
    }

    // Already spawned a worker? Don't spawn another — unless the marker is
    // stale (worker crashed, timed out, or the machine slept), in which case
    // retry so the session doesn't stay untitled forever.
    if (existsSync(markerPath) && !isMarkerStale(markerPath)) {
      output();
      return;
    }

    // ── Circuit breaker: refuse to spawn when workers are piling up ──
    const slot = acquireSpawnSlot({ maxPerMinute: getConfigMaxSpawns() });
    if (!slot.allowed) {
      if (slot.reason !== "breaker already tripped") {
        log(`Circuit breaker tripped: ${slot.reason}. Naming paused; run 'claude-rename reset' to resume.`);
      }
      output();
      return;
    }

    // ── Spawn background AI naming worker ──
    mkdirSync(MARKER_DIR, { recursive: true });
    writeFileSync(markerPath, "naming");
    log(`Spawning background namer for ${sessionId}`);

    const child = spawn(
      process.execPath,
      [process.argv[1], "--name", sessionId, jsonlPath],
      { detached: true, stdio: "ignore" },
    );
    child.unref();

    output();
  } catch {
    output();
  }
}

// ─── AI Naming (background worker via claude -p) ────────────────────────────

async function nameSessionAI(sessionId, jsonlPath) {
  if (isMarkerDone(join(MARKER_DIR, sessionId))) return;
  const titleStatus = hasCustomTitleInJsonl(jsonlPath);
  if (titleStatus === null) return;
  if (titleStatus) {
    markDone(join(MARKER_DIR, sessionId));
    return;
  }

  const { userMessages, assistantMessages, sawPickup } = extractMessages(jsonlPath);
  if (userMessages.length === 0 && !sawPickup) return;

  // A session that continues an earlier one inherits its title with a -ptN
  // suffix, without asking the model. Checkpoint-resume chains are handled
  // below and take precedence.
  if (!parseResumePrompt(userMessages[0])) {
    const base = detectContinuation({ userMessages, sawPickup });
    const continuationTitle = base && computeContinuationTitle(base, dirname(jsonlPath));
    if (continuationTitle) {
      writeTitle(jsonlPath, sessionId, continuationTitle);
      markDone(join(MARKER_DIR, sessionId));
      log(`Named (continuation of "${base}"): ${sessionId} → "${continuationTitle}"`);
      return;
    }
  }
  if (userMessages.length === 0) return;

  const model = getConfigModel();
  const isChain = parseResumePrompt(userMessages[0]) !== null;
  const topic = await generateTitleViaClaude(userMessages, assistantMessages, model, isChain);
  const title = topic && chainTitleFor(userMessages, sessionId, topic);
  if (title) {
    writeTitle(jsonlPath, sessionId, title);
    markDone(join(MARKER_DIR, sessionId));
    log(`Named (${model}): ${sessionId} → "${title}"`);
  } else {
    log(`Failed to generate title for ${sessionId}`);
  }
}

function readConfig() {
  try {
    const config = JSON.parse(readFileSync(join(homedir(), ".claude-rename.json"), "utf-8"));
    return config && typeof config === "object" ? config : {};
  } catch {
    return {};
  }
}

export function getConfigModel() {
  return readConfig().model || "haiku";
}

export function getConfigMaxSpawns() {
  const n = readConfig().maxSpawnsPerMinute;
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_SPAWNS_PER_MINUTE;
}

function generateTitleViaClaude(userMessages, assistantMessages, model, chain = false) {
  const prompt = buildTitlePrompt(userMessages, assistantMessages, {
    replyInstruction: "Reply with ONLY the title, nothing else",
    chain,
  });
  return generateTitleViaCLI(prompt, model);
}

/**
 * Turn a generated topic into the final title. Sessions that open with a
 * resume prompt get `<chain> #<n> · <topic>`; all others keep the bare topic.
 */
export function chainTitleFor(userMessages, sessionId, topic, registryPath = CHAIN_REGISTRY) {
  const resume = parseResumePrompt(userMessages[0]);
  if (!resume) return topic;
  const part = assignChainPart(registryPath, resume.chain, sessionId, resume.part);
  return formatChainTitle(resume.chain, part, topic);
}

// ─── Stdin Reader ────────────────────────────────────────────────────────────

function readStdin(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const timeout = setTimeout(() => {
      process.stdin.removeAllListeners();
      done(Buffer.concat(chunks).toString("utf-8"));
    }, timeoutMs);
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
      clearTimeout(timeout);
      done(Buffer.concat(chunks).toString("utf-8"));
    });
    process.stdin.on("error", () => {
      clearTimeout(timeout);
      done("");
    });
    if (process.stdin.readableEnded) {
      clearTimeout(timeout);
      done(Buffer.concat(chunks).toString("utf-8"));
    }
  });
}

// ─── Path Utilities ──────────────────────────────────────────────────────────

function resolveTranscriptPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  if (transcriptPath.startsWith("~")) {
    return join(homedir(), transcriptPath.slice(2));
  }
  return transcriptPath;
}

// ─── Idempotency ─────────────────────────────────────────────────────────────

function isMarkerDone(markerPath) {
  try {
    return readFileSync(markerPath, "utf-8").trim() === "done";
  } catch {
    return false;
  }
}

export function isMarkerStale(markerPath, now = Date.now()) {
  try {
    if (readFileSync(markerPath, "utf-8").trim() === "done") return false;
    return now - statSync(markerPath).mtimeMs > STALE_MARKER_MS;
  } catch {
    return false;
  }
}

function markDone(markerPath) {
  try {
    mkdirSync(MARKER_DIR, { recursive: true });
    writeFileSync(markerPath, "done");
  } catch {}
}

export function hasCustomTitleInJsonl(jsonlPath) {
  try {
    const stats = statSync(jsonlPath);
    let content;
    if (stats.size < 65536) {
      content = readFileSync(jsonlPath, "utf-8");
    } else {
      const fd = openSync(jsonlPath, "r");
      const bufSize = 65536;
      const buffer = Buffer.alloc(bufSize);
      readSync(fd, buffer, 0, bufSize, stats.size - bufSize);
      closeSync(fd);
      content = buffer.toString("utf-8");
    }
    const lines = content.split("\n");
    for (const line of lines) {
      if (!line.includes('"custom-title"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "custom-title") return true;
      } catch {
        return null;
      }
    }
    return false;
  } catch {
    return null;
  }
}

// ─── Conversation Extraction ─────────────────────────────────────────────────

function hasMinimalConversation(jsonlPath) {
  try {
    const lines = readFileSync(jsonlPath, "utf-8").split("\n");
    let hasUser = false;
    let hasAssistant = false;
    for (const line of lines) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "user" && entry.message?.content) {
          const text = extractText(entry.message.content);
          if (text && !isSystemMessage(text)) hasUser = true;
        }
        if (entry.type === "assistant" && entry.message?.content) {
          hasAssistant = true;
        }
      } catch {}
      if (hasUser && hasAssistant) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function extractMessages(jsonlPath) {
  const userMessages = [];
  const assistantMessages = [];
  // `/pickup` arrives as a command-tag user turn, which isSystemMessage
  // filters out, so look for it in the raw text first.
  let sawPickup = false;

  try {
    const lines = readFileSync(jsonlPath, "utf-8").split("\n");
    for (const line of lines) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "user" && entry.message?.content) {
          const text = extractText(entry.message.content);
          if (text) {
            if (PICKUP_COMMAND_TAG.test(text)) sawPickup = true;
            if (!isSystemMessage(text)) userMessages.push(text);
          }
        } else if (entry.type === "assistant" && entry.message?.content) {
          const text = extractText(entry.message.content);
          if (text) assistantMessages.push(text);
        }
      } catch {}
    }
  } catch {}

  return { userMessages, assistantMessages, sawPickup };
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join(" ");
  }
  return "";
}

function isSystemMessage(text) {
  return (
    text.startsWith("<command-message>") ||
    text.startsWith("<local-command-caveat>") ||
    text.startsWith("<system-reminder>") ||
    /^<[a-z-]+>/.test(text.trim())
  );
}

// ─── JSONL Writer ────────────────────────────────────────────────────────────

function writeTitle(jsonlPath, sessionId, title) {
  const entry = JSON.stringify({
    type: "custom-title",
    customTitle: title,
    sessionId,
  });
  appendFileSync(jsonlPath, entry + "\n");
}

// ─── Logging ─────────────────────────────────────────────────────────────────

function log(msg) {
  try {
    const ts = new Date().toISOString();
    appendFileSync(LOG_FILE, `${ts} ${msg}\n`);
  } catch {}
}

// ─── Output ──────────────────────────────────────────────────────────────────

function output() {
  process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }) + "\n");
}

// ─── Entry ───────────────────────────────────────────────────────────────────

if (IS_MAIN) {
  main();
}
