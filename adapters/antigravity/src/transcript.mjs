import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_CHECKPOINT_CONVERSATIONS = 200;
const MAX_RECENT_HASHES = 256;
const MAX_MESSAGE_CHARS = 7800; // Stay safely under MemoryCore's 8192-char conversationItemSchema limit

/**
 * Strip Antigravity XML wrappers and injected memory blocks from raw USER_INPUT content.
 */
export function cleanUserContent(raw) {
  if (typeof raw !== "string") return "";

  // Extract inside <USER_REQUEST>...</USER_REQUEST> when present (may contain multiple requests)
  const matches = Array.from(raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g));
  let text = matches.length > 0 ? matches.map((m) => m[1].trim()).filter(Boolean).join("\n\n") : raw;

  // Strip auxiliary Antigravity metadata tags and our own injected blocks
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .replace(/<tencentdb_agent_memory>[\s\S]*?<\/tencentdb_agent_memory>/g, "")
    .replace(/<tencentdb_memory_recall>[\s\S]*?<\/tencentdb_memory_recall>/g, "")
    .trim();

  return text;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function normalizeIsoTimestamp(raw) {
  if (typeof raw === "string" && raw.trim()) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Chunk an overlong message cleanly within MemoryCore's max content length.
 */
export function chunkMessageContent(text, maxChars = MAX_MESSAGE_CHARS) {
  if (!text) return [];
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let offset = 0;
  while (offset < text.length) {
    chunks.push(text.slice(offset, offset + maxChars));
    offset += maxChars;
  }
  return chunks;
}

/**
 * Lazily load sibling `transcript_full.jsonl` when a compact `transcript.jsonl` entry
 * reports `truncated_fields: ["content"]`.
 */
function createFullTranscriptLookup(transcriptPath) {
  let loaded = false;
  let fullLines = null;
  let byStepIndex = null;

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    const dir = path.dirname(transcriptPath);
    const base = path.basename(transcriptPath);
    const fullName = base === "transcript.jsonl" ? "transcript_full.jsonl" : base.replace(/\.jsonl$/i, "_full.jsonl");
    const fullPath = path.join(dir, fullName);
    if (fullPath === transcriptPath || !fs.existsSync(fullPath)) return;
    try {
      fullLines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
    } catch {
      fullLines = null;
    }
  }

  return function resolveFullEntry(lineIdx, stepIndex) {
    ensureLoaded();
    if (!fullLines) return null;

    // Fast path: Antigravity writes compact and full transcripts with matching line indices
    const directLine = fullLines[lineIdx]?.trim();
    if (directLine) {
      try {
        const parsed = JSON.parse(directLine);
        if (parsed && typeof parsed === "object" && (parsed.step_index === stepIndex || typeof parsed.step_index !== "number")) {
          return parsed;
        }
      } catch {
        // Fall through to indexed lookup
      }
    }

    if (!byStepIndex) {
      byStepIndex = new Map();
      for (const rawLine of fullLines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && typeof parsed.step_index === "number") {
            byStepIndex.set(parsed.step_index, parsed);
          }
        } catch {
          // Ignore malformed lines
        }
      }
    }
    return byStepIndex.get(stepIndex) ?? null;
  };
}

/**
 * Parse an Antigravity `transcript.jsonl` file incrementally after `afterCursor`.
 *
 * `afterCursor` may be:
 *   - a number (`afterStepIndex`): skip all entries with `stepIndex <= afterStepIndex`
 *   - an object `{ stepIndex, fragmentIndex }`:
 *       - skip entries with `stepIndex < cursor.stepIndex`
 *       - if `cursor.fragmentIndex == null`, skip all of `stepIndex === cursor.stepIndex`
 *       - if `cursor.fragmentIndex` is a number >= 0, skip fragments `<= cursor.fragmentIndex`
 *         within `stepIndex === cursor.stepIndex` and include later fragments.
 *
 * Supports both:
 *   1. Native Antigravity JSONL (`type: "USER_INPUT"` / `type: "PLANNER_RESPONSE"`, `step_index`, `created_at`)
 *      including transparent recovery of truncated `content` from sibling `transcript_full.jsonl`.
 *   2. Standard role-based JSONL (`role: "user" | "assistant"`, `content`, `timestamp`)
 */
export function parseTranscriptIncremental(transcriptPath, afterCursor = -1) {
  const afterStepIndex =
    typeof afterCursor === "object" && afterCursor !== null
      ? (typeof afterCursor.stepIndex === "number" ? afterCursor.stepIndex : -1)
      : (typeof afterCursor === "number" ? afterCursor : -1);
  const afterFragmentIndex =
    typeof afterCursor === "object" && afterCursor !== null && typeof afterCursor.fragmentIndex === "number"
      ? afterCursor.fragmentIndex
      : null;

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { messages: [], maxStepIndex: afterStepIndex };
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const lookupFullEntry = createFullTranscriptLookup(transcriptPath);

  const messages = [];
  let maxStepIndex = afterStepIndex;
  const stepFragmentCounts = new Map();

  function emitChunks(role, text, timestamp, stepIndex) {
    const chunks = chunkMessageContent(text);
    const baseFragment = stepFragmentCounts.get(stepIndex) ?? 0;
    stepFragmentCounts.set(stepIndex, baseFragment + chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      const fragmentIndex = baseFragment + i;
      if (stepIndex === afterStepIndex && afterFragmentIndex !== null && fragmentIndex <= afterFragmentIndex) {
        continue;
      }
      messages.push({ role, content: chunks[i], timestamp, stepIndex, fragmentIndex });
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;

    const stepIndex = typeof entry.step_index === "number" ? entry.step_index : idx;
    if (stepIndex < afterStepIndex) continue;
    if (stepIndex === afterStepIndex && afterFragmentIndex === null) continue;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;

    // Recover full content when Antigravity compact transcript truncated it
    if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content")) {
      const fullEntry = lookupFullEntry(idx, stepIndex);
      if (fullEntry && fullEntry.content !== undefined) {
        entry = { ...entry, content: fullEntry.content };
      }
    }

    // 1. Native Antigravity transcript entries
    if (entry.type === "USER_INPUT") {
      if (entry.source && entry.source !== "USER_EXPLICIT") continue;
      const cleaned = cleanUserContent(extractTextFromContent(entry.content));
      if (!cleaned) continue;
      const timestamp = normalizeIsoTimestamp(entry.created_at ?? entry.timestamp);
      emitChunks("user", cleaned, timestamp, stepIndex);
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      // Only capture visible assistant text replies; ignore pure tool-call-only steps and thinking scratchpads
      const text = extractTextFromContent(entry.content).trim();
      if (!text) continue;
      const timestamp = normalizeIsoTimestamp(entry.created_at ?? entry.timestamp);
      emitChunks("assistant", text, timestamp, stepIndex);
      continue;
    }

    // 2. Fallback: generic role-based JSONL ({ role: "user" | "assistant", content })
    if (entry.role === "user" || entry.role === "assistant") {
      const rawText = extractTextFromContent(entry.content);
      const cleaned = entry.role === "user" ? cleanUserContent(rawText) : rawText.trim();
      if (!cleaned) continue;
      const timestamp = normalizeIsoTimestamp(entry.timestamp ?? entry.created_at);
      emitChunks(entry.role, cleaned, timestamp, stepIndex);
    }
  }

  return { messages, maxStepIndex };
}

/**
 * Compute a position-aware deduplication hash for a parsed transcript message.
 * Incorporating `(stepIndex, fragmentIndex)` ensures replay of the exact same
 * transcript position is idempotent while legitimate repeated messages at distinct
 * steps (or identical chunks within one step) are retained.
 */
export function hashMessage(msg) {
  const hasPosition = typeof msg?.stepIndex === "number";
  const payload = hasPosition
    ? `${msg.stepIndex}:${typeof msg.fragmentIndex === "number" ? msg.fragmentIndex : 0}\0${msg.role}\0${msg.content}`
    : `${msg.role}\0${msg.content}`;
  return crypto
    .createHash("sha256")
    .update(payload)
    .digest("hex")
    .slice(0, 24);
}

export function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 24);
}

/**
 * Atomic per-conversation checkpoint & dedup store persisted as isolated files under
 * `stateDir/checkpoints/<sha256(conversationId)>.json` to avoid cross-window write races.
 */
export class CheckpointStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.checkpointsDir = path.join(stateDir, "checkpoints");
    this.legacyFilePath = path.join(stateDir, "checkpoints.json");
  }

  _fileFor(conversationId) {
    const key = crypto.createHash("sha256").update(String(conversationId || "default")).digest("hex").slice(0, 32);
    return path.join(this.checkpointsDir, `${key}.json`);
  }

  _normalizeRecord(record) {
    if (!record || typeof record !== "object") {
      return {
        lastStepIndex: -1,
        lastFragmentIndex: null,
        persistedCount: null,
        recentHashes: [],
        lastRecallHash: "",
        uncertainBatch: null,
        updatedAt: 0,
      };
    }
    return {
      lastStepIndex: typeof record.lastStepIndex === "number" ? record.lastStepIndex : -1,
      lastFragmentIndex: typeof record.lastFragmentIndex === "number" ? record.lastFragmentIndex : null,
      persistedCount: typeof record.persistedCount === "number" ? record.persistedCount : null,
      recentHashes: Array.isArray(record.recentHashes) ? record.recentHashes : [],
      lastRecallHash: typeof record.lastRecallHash === "string" ? record.lastRecallHash : "",
      uncertainBatch:
        record.uncertainBatch && typeof record.uncertainBatch === "object" ? record.uncertainBatch : null,
      updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    };
  }

  _pruneIfNeeded() {
    try {
      const files = fs.readdirSync(this.checkpointsDir).filter((f) => f.endsWith(".json"));
      if (files.length <= MAX_CHECKPOINT_CONVERSATIONS) return;
      const entries = files.map((name) => {
        const full = path.join(this.checkpointsDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { full, mtimeMs };
      });
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toRemove = entries.slice(0, entries.length - MAX_CHECKPOINT_CONVERSATIONS);
      for (const item of toRemove) {
        try {
          fs.unlinkSync(item.full);
        } catch {
          // Non-fatal
        }
      }
    } catch {
      // Non-fatal
    }
  }

  get(conversationId) {
    const file = this._fileFor(conversationId);
    try {
      if (fs.existsSync(file)) {
        return this._normalizeRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      }
    } catch {
      return this._normalizeRecord(null);
    }

    // Transparent fallback for legacy single-file checkpoints.json
    try {
      if (fs.existsSync(this.legacyFilePath)) {
        const legacy = JSON.parse(fs.readFileSync(this.legacyFilePath, "utf8"));
        if (legacy && typeof legacy === "object" && legacy[conversationId]) {
          return this._normalizeRecord(legacy[conversationId]);
        }
      }
    } catch {
      // Ignore corrupt legacy file
    }

    return this._normalizeRecord(null);
  }

  update(conversationId, patch) {
    const current = this.get(conversationId);
    const nextHashes = Array.isArray(patch.recentHashes)
      ? patch.recentHashes.slice(-MAX_RECENT_HASHES)
      : current.recentHashes;
    const next = {
      ...current,
      ...patch,
      recentHashes: nextHashes,
      updatedAt: Date.now(),
    };

    fs.mkdirSync(this.checkpointsDir, { recursive: true });
    const file = this._fileFor(conversationId);
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
    }
    this._pruneIfNeeded();
    return next;
  }
}
