import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_CHECKPOINT_CONVERSATIONS = 200;
const MAX_RECENT_HASHES = 64;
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
 * Parse an Antigravity `transcript.jsonl` file incrementally after `afterStepIndex`.
 *
 * Supports both:
 *   1. Native Antigravity JSONL (`type: "USER_INPUT"` / `type: "PLANNER_RESPONSE"`, `step_index`, `created_at`)
 *   2. Standard role-based JSONL (`role: "user" | "assistant"`, `content`, `timestamp`)
 */
export function parseTranscriptIncremental(transcriptPath, afterStepIndex = -1) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { messages: [], maxStepIndex: afterStepIndex };
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);

  const messages = [];
  let maxStepIndex = afterStepIndex;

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
    if (stepIndex <= afterStepIndex) continue;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;

    // 1. Native Antigravity transcript entries
    if (entry.type === "USER_INPUT") {
      if (entry.source && entry.source !== "USER_EXPLICIT") continue;
      const cleaned = cleanUserContent(extractTextFromContent(entry.content));
      if (!cleaned) continue;
      const timestamp = normalizeIsoTimestamp(entry.created_at ?? entry.timestamp);
      for (const chunk of chunkMessageContent(cleaned)) {
        messages.push({ role: "user", content: chunk, timestamp, stepIndex });
      }
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      // Only capture visible assistant text replies; ignore pure tool-call-only steps and thinking scratchpads
      const text = extractTextFromContent(entry.content).trim();
      if (!text) continue;
      const timestamp = normalizeIsoTimestamp(entry.created_at ?? entry.timestamp);
      for (const chunk of chunkMessageContent(text)) {
        messages.push({ role: "assistant", content: chunk, timestamp, stepIndex });
      }
      continue;
    }

    // 2. Fallback: generic role-based JSONL ({ role: "user" | "assistant", content })
    if (entry.role === "user" || entry.role === "assistant") {
      const rawText = extractTextFromContent(entry.content);
      const cleaned = entry.role === "user" ? cleanUserContent(rawText) : rawText.trim();
      if (!cleaned) continue;
      const timestamp = normalizeIsoTimestamp(entry.timestamp ?? entry.created_at);
      for (const chunk of chunkMessageContent(cleaned)) {
        messages.push({ role: entry.role, content: chunk, timestamp, stepIndex });
      }
    }
  }

  return { messages, maxStepIndex };
}

export function hashMessage(msg) {
  return crypto
    .createHash("sha256")
    .update(`${msg.role}\0${msg.content}`)
    .digest("hex")
    .slice(0, 24);
}

export function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 24);
}

/**
 * Atomic per-conversation checkpoint & dedup store persisted in `stateDir/checkpoints.json`.
 */
export class CheckpointStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, "checkpoints.json");
  }

  _loadAll() {
    try {
      if (!fs.existsSync(this.filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _saveAll(data) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    // Prune oldest entries if exceeding cap
    const entries = Object.entries(data);
    if (entries.length > MAX_CHECKPOINT_CONVERSATIONS) {
      entries.sort((a, b) => Number(a[1]?.updatedAt ?? 0) - Number(b[1]?.updatedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(entries.length - MAX_CHECKPOINT_CONVERSATIONS));
      data = trimmed;
    }
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  get(conversationId) {
    const all = this._loadAll();
    const record = all[conversationId];
    if (!record || typeof record !== "object") {
      return { lastStepIndex: -1, recentHashes: [], lastRecallHash: "", updatedAt: 0 };
    }
    return {
      lastStepIndex: typeof record.lastStepIndex === "number" ? record.lastStepIndex : -1,
      recentHashes: Array.isArray(record.recentHashes) ? record.recentHashes : [],
      lastRecallHash: typeof record.lastRecallHash === "string" ? record.lastRecallHash : "",
      updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    };
  }

  update(conversationId, patch) {
    const all = this._loadAll();
    const current = this.get(conversationId);
    const nextHashes = Array.isArray(patch.recentHashes)
      ? patch.recentHashes.slice(-MAX_RECENT_HASHES)
      : current.recentHashes;
    all[conversationId] = {
      ...current,
      ...patch,
      recentHashes: nextHashes,
      updatedAt: Date.now(),
    };
    this._saveAll(all);
    return all[conversationId];
  }
}
