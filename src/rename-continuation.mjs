/**
 * Continuation detection for session naming.
 *
 * When a new session is clearly picking up from a prior one, we want to
 * inherit its title with a `-ptN` suffix instead of generating a fresh,
 * unrelated name. Two signals are recognized:
 *
 *   1. Deterministic — the first user message invokes `/pickup`. The prior
 *      session's title is read from `~/.claude/handoffs/latest.session`,
 *      which is written by the companion `/handoff` command.
 *
 *   2. Inferred — the user explicitly states continuation and names the
 *      prior session, e.g. "this is a continuation of foo-bar-baz".
 *
 * In either case we resolve a base name, scan the project's session JSONLs
 * for the highest existing `-ptN` (or unsuffixed `<base>`), and return
 * `<base>-pt<N+1>`.
 *
 * Ported from coreynilan-close/claude-rename (feature/continuation).
 */

import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const LATEST_SESSION_FILE = join(homedir(), ".claude", "handoffs", "latest.session");
const MAX_TITLE_LEN = 50;
export const TAIL_READ_BYTES = 65536;

const CONTINUATION_PHRASE = /(?:continuation of|continuing from|picking up from|pick(?:ing)? up where .* left off)\s+(?:(?:the\s+|our\s+|that\s+)?session\s+(?:named\s+|called\s+)?)?["`']?([a-z0-9][a-z0-9-]{2,48})["`']?/i;

// Matches the `/pickup` slash-command tag as it appears in raw JSONL user
// turns. The Stop hook's normal `extractMessages` filter strips command-tag
// messages entirely (they start with `<command-message>`), so callers must
// scan raw entry text against this regex BEFORE filtering — see
// `hook.mjs`'s `extractMessages` for where `sawPickup` is computed.
export const PICKUP_COMMAND_TAG = /<command-name>\/?pickup<\/command-name>/;

/**
 * Inspect user messages for a continuation signal. Returns the base title
 * (without -ptN suffix) if detected, else null.
 *
 * @param {{ userMessages: string[], sawPickup: boolean }} input
 */
export function detectContinuation({ userMessages, sawPickup }) {
  if (sawPickup) {
    const fromHandoff = readLatestSessionTitle();
    if (fromHandoff) return fromHandoff;
  }

  if (!Array.isArray(userMessages) || userMessages.length === 0) return null;

  for (const msg of userMessages.slice(0, 3)) {
    const m = msg.match(CONTINUATION_PHRASE);
    if (m) return m[1].toLowerCase();
  }

  return null;
}

/**
 * Strip an existing -ptN suffix from a title, returning the canonical base.
 */
export function stripContinuationSuffix(title) {
  if (typeof title !== "string") return title;
  return title.replace(/-pt\d+$/, "");
}

/**
 * Given a base name and the project's session directory, return the next
 * available -ptN title. Falls back to `<base>-pt2` if no prior sessions exist.
 */
export function computeContinuationTitle(baseName, projectDir) {
  const base = stripContinuationSuffix(baseName);
  if (!base) return null;

  const pattern = new RegExp(`^${escapeRegex(base)}(?:-pt(\\d+))?$`);
  let maxN = 1;

  let files = [];
  try {
    files = readdirSync(projectDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    // No project dir yet; treat as first continuation.
  }

  for (const file of files) {
    const title = readCustomTitle(join(projectDir, file));
    if (!title) continue;
    const m = title.match(pattern);
    if (!m) continue;
    const n = m[1] ? parseInt(m[1], 10) : 1;
    if (n > maxN) maxN = n;
  }

  const suffix = `-pt${maxN + 1}`;
  const room = MAX_TITLE_LEN - suffix.length;
  const truncatedBase = base.length > room ? base.slice(0, room).replace(/-+$/, "") : base;
  return `${truncatedBase}${suffix}`;
}

function readLatestSessionTitle() {
  try {
    const content = readFileSync(LATEST_SESSION_FILE, "utf-8").trim();
    if (!content) return null;
    return content.split("\n")[0].trim() || null;
  } catch {
    return null;
  }
}

function readCustomTitle(jsonlPath) {
  try {
    const stats = statSync(jsonlPath);
    let content;
    if (stats.size < TAIL_READ_BYTES) {
      content = readFileSync(jsonlPath, "utf-8");
    } else {
      const fd = openSync(jsonlPath, "r");
      try {
        const buffer = Buffer.alloc(TAIL_READ_BYTES);
        readSync(fd, buffer, 0, TAIL_READ_BYTES, stats.size - TAIL_READ_BYTES);
        content = buffer.toString("utf-8");
      } finally {
        closeSync(fd);
      }
    }
    let title = null;
    for (const line of content.split("\n")) {
      if (!line.includes('"custom-title"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "custom-title" && entry.customTitle) {
          title = entry.customTitle;
        }
      } catch {
        // Truncated tail-read line; ignore.
      }
    }
    return title;
  } catch {
    return null;
  }
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
