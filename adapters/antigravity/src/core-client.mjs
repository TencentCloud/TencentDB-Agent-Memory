import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IDENTITY_CACHE_TTL_MS = 5 * 60 * 1000;

function sha256Short(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function readIdentityCache(stateDir, cacheKey) {
  if (!stateDir) return null;
  try {
    const file = path.join(stateDir, "identity-cache.json");
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const entry = raw?.[cacheKey];
    if (!entry || typeof entry !== "object") return null;
    if (Date.now() - Number(entry.cachedAt ?? 0) > IDENTITY_CACHE_TTL_MS) return null;
    return entry.identity ?? null;
  } catch {
    return null;
  }
}

function writeIdentityCache(stateDir, cacheKey, identity) {
  if (!stateDir) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, "identity-cache.json");
    let current = {};
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") current = parsed;
      } catch {
        current = {};
      }
    }
    current[cacheKey] = { cachedAt: Date.now(), identity };
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
    }
  } catch {
    // Non-fatal: cache write failure must not break hooks or MCP
  }
}

export class MemoryCoreClient {
  constructor(config, { fetchImpl = globalThis.fetch, timeoutMs } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs ?? config.mcpTimeoutMs ?? 15000;
    this._resolvedIdentity = null;
  }

  _buildHeaders(identity = null, { includeIsolation = false, includeAuth = true } = {}) {
    const headers = {
      "Content-Type": "application/json",
      "x-tdai-service-id": this.config.serviceId || "default",
    };
    if (includeAuth) {
      if (this.config.bearerToken) {
        headers["Authorization"] = `Bearer ${this.config.bearerToken}`;
      }
      if (this.config.userKey) {
        headers["x-tdai-user-key"] = this.config.userKey;
      }
    }
    if (includeIsolation && identity) {
      if (identity.teamId) headers["x-tdai-team-id"] = identity.teamId;
      if (identity.agentId) headers["x-tdai-agent-id"] = identity.agentId;
      if (identity.userId) headers["x-tdai-user-id"] = identity.userId;
      if (identity.taskId) headers["x-tdai-task-id"] = identity.taskId;
    }
    return headers;
  }

  async _request(
    method,
    endpoint,
    body = undefined,
    { identity = null, includeIsolation = false, includeAuth = true, timeoutMs } = {},
  ) {
    const url = `${this.config.memoryCoreUrl}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const resp = await this.fetch(url, {
        method,
        headers: this._buildHeaders(identity, { includeIsolation, includeAuth }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        const err = new Error(`MemoryCore ${endpoint} refused HTTP redirect (${resp.status})`);
        err.status = resp.status;
        throw err;
      }

      const text = await resp.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          const err = new Error(`MemoryCore ${endpoint} returned non-JSON (HTTP ${resp.status})`);
          err.status = resp.status;
          err.nonJson = true;
          throw err;
        }
      }

      if (!resp.ok) {
        const msg = json?.message || json?.error || `HTTP ${resp.status}`;
        const err = new Error(`MemoryCore ${endpoint} failed (${resp.status}): ${msg}`);
        err.status = resp.status;
        err.code = json?.code;
        throw err;
      }

      if (json && typeof json === "object" && "code" in json && json.code !== 0) {
        const err = new Error(`MemoryCore ${endpoint} error (code ${json.code}): ${json.message || "unknown error"}`);
        err.status = resp.status;
        err.code = json.code;
        throw err;
      }

      return json && typeof json === "object" && "data" in json ? json.data : json;
    } finally {
      clearTimeout(timer);
    }
  }

  async health() {
    return this._request("GET", "/health", undefined, { includeAuth: false });
  }

  async verifyUserKey(userKey = this.config.userKey) {
    if (!userKey) return null;
    return this._request("POST", "/v3/meta/auth/verify", { user_key: userKey });
  }

  async getUserSessionDefault(userId) {
    if (!userId) return null;
    try {
      return await this._request("POST", "/v3/meta/user-session-default/get", { user_id: userId });
    } catch (err) {
      if (err?.status === 404 || err?.code === 404) return null;
      throw err;
    }
  }

  async listAgentFixedAssets(agentId, { assetTypes = ["llm_wiki", "code_graph"], applyVisibilityFilter = true } = {}) {
    if (!agentId) return [];
    const body = {
      agent_id: agentId,
      apply_visibility_filter: applyVisibilityFilter,
      pagination: { limit: 100, offset: 0 },
    };
    if (Array.isArray(assetTypes) && assetTypes.length > 0) {
      body.asset_types = assetTypes;
    }
    const data = await this._request("POST", "/v3/meta/agent-fixed-asset/list-with-detail", body);
    return Array.isArray(data?.items) ? data.items : [];
  }

  /**
   * Resolve active (teamId, agentId, userId, taskId).
   * Priority: explicit config/env fields > Memory Hub user-session-default via user_key.
   */
  async resolveIdentity({ bypassCache = false } = {}) {
    if (!bypassCache && this._resolvedIdentity) {
      return this._resolvedIdentity;
    }

    const explicit = {
      teamId: this.config.teamId || "",
      agentId: this.config.agentId || "",
      userId: this.config.userId || "",
      taskId: this.config.taskId || "default",
      source: "config",
    };

    if (explicit.teamId && explicit.agentId && explicit.userId) {
      this._resolvedIdentity = explicit;
      return explicit;
    }

    if (!this.config.userKey) {
      return explicit;
    }

    const cacheKey = `${this.config.memoryCoreUrl}:${this.config.serviceId}:${sha256Short(this.config.userKey)}`;
    if (!bypassCache) {
      const cached = readIdentityCache(this.config.stateDir, cacheKey);
      if (cached) {
        const merged = {
          teamId: explicit.teamId || cached.teamId || "",
          agentId: explicit.agentId || cached.agentId || "",
          userId: explicit.userId || cached.userId || "",
          taskId: (this.config.taskId && this.config.taskId !== "default")
            ? this.config.taskId
            : (cached.taskId || explicit.taskId),
          source: "user_session_default_cache",
        };
        this._resolvedIdentity = merged;
        return merged;
      }
    }

    let resolvedUserId = explicit.userId;
    if (!resolvedUserId) {
      const authData = await this.verifyUserKey(this.config.userKey);
      if (authData && authData.valid === false) {
        throw new Error("Invalid or expired MemoryCore user_key (/v3/meta/auth/verify returned valid=false)");
      }
      resolvedUserId =
        authData?.user_id ||
        authData?.user?.user_id ||
        authData?.id ||
        "";
    }

    let def = null;
    if (resolvedUserId) {
      def = await this.getUserSessionDefault(resolvedUserId);
    }

    const resolved = {
      teamId: explicit.teamId || def?.team_id || "",
      agentId: explicit.agentId || def?.agent_id || "",
      userId: resolvedUserId || def?.user_id || "",
      taskId: (this.config.taskId && this.config.taskId !== "default")
        ? this.config.taskId
        : (def?.task_id || explicit.taskId || "default"),
      source: def ? "user_session_default" : "auth_verify",
    };

    if (resolved.teamId && resolved.agentId && resolved.userId) {
      writeIdentityCache(this.config.stateDir, cacheKey, resolved);
    }

    this._resolvedIdentity = resolved;
    return resolved;
  }

  _requireIdentity(identity) {
    const missing = [];
    if (!identity?.teamId) missing.push("teamId");
    if (!identity?.agentId) missing.push("agentId");
    if (!identity?.userId) missing.push("userId");
    if (missing.length > 0) {
      throw new Error(
        `Missing required MemoryCore isolation fields: ${missing.join(", ")}. ` +
          `Configure userKey (with a default Team/Agent in Memory Hub) or set teamId/agentId/userId explicitly.`,
      );
    }
  }

  _isoBody(identity, extra = {}) {
    const base = {
      team_id: identity.teamId,
      agent_id: identity.agentId,
      user_id: identity.userId,
    };
    if (identity.taskId && identity.taskId !== "default") {
      base.task_id = identity.taskId;
    }
    return { ...base, ...extra };
  }

  // ── L0 Conversation ──

  async addConversation({ sessionId, messages, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    return this._request(
      "POST",
      "/v3/conversation/add",
      this._isoBody(id, { session_id: sessionId, messages }),
      { identity: id, includeIsolation: true },
    );
  }

  async queryConversations({ sessionId, limit = 100, offset = 0, timeStart, timeEnd, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { limit, offset });
    if (sessionId) body.session_id = sessionId;
    if (timeStart) body.time_start = timeStart;
    if (timeEnd) body.time_end = timeEnd;
    return this._request("POST", "/v3/conversation/query", body, { identity: id, includeIsolation: true });
  }

  async searchConversations({ query, limit = 5, sessionId, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { query: query.slice(0, 2048), limit });
    if (sessionId) body.session_id = sessionId;
    return this._request("POST", "/v3/conversation/search", body, { identity: id, includeIsolation: true });
  }

  // ── L1 Atomic Memory ──

  async searchAtomic({ query, limit = 5, type, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { query: query.slice(0, 2048), limit });
    if (type) body.type = type;
    return this._request("POST", "/v3/atomic/search", body, { identity: id, includeIsolation: true });
  }

  async queryAtomic({ limit = 20, offset = 0, type, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { limit, offset });
    if (type) body.type = type;
    return this._request("POST", "/v3/atomic/query", body, { identity: id, includeIsolation: true });
  }

  // ── L2 Scenario Memory ──

  async listScenarios({ pathPrefix, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, pathPrefix ? { path_prefix: pathPrefix } : {});
    return this._request("POST", "/v3/scenario/ls", body, { identity: id, includeIsolation: true });
  }

  async readScenario({ path: scenarioPath, version, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { path: scenarioPath });
    if (version) body.version = version;
    return this._request("POST", "/v3/scenario/read", body, { identity: id, includeIsolation: true });
  }

  // ── L3 Core / Persona Memory ──

  async readCore({ version, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, version ? { version } : {});
    try {
      return await this._request("POST", "/v3/core/read", body, { identity: id, includeIsolation: true });
    } catch (err) {
      if (err?.status === 404 || err?.code === 404) return null;
      throw err;
    }
  }

  // ── Skills ──

  async getSkillListing({ query, charBudget, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, {
      char_budget: charBudget ?? this.config.skillCharBudget ?? 4000,
    });
    if (query) body.query = query.slice(0, 2048);
    return this._request("POST", "/v3/skill/listing", body, { identity: id, includeIsolation: true });
  }

  async searchSkills({ query, topK = 10, scope, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const body = this._isoBody(id, { query: query.slice(0, 2048), top_k: topK });
    if (scope === "team") body.scope = "team";
    return this._request("POST", "/v3/skill/search", body, { identity: id, includeIsolation: true });
  }

  async getSkill({ skillId, skillName, version, includeContent = true, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    if (skillId) {
      const body = this._isoBody(id, {
        skill_id: skillId,
        include_content: includeContent,
      });
      if (version) body.version = version;
      return this._request("POST", "/v3/skill/get", body, { identity: id, includeIsolation: true });
    }
    if (skillName) {
      const body = this._isoBody(id, {
        skill_name: skillName,
        include_content: includeContent,
      });
      if (version) body.version = version;
      return this._request("POST", "/v3/skill/get-by-name", body, { identity: id, includeIsolation: true });
    }
    throw new Error("Either skillId or skillName is required");
  }

  async addSkillConversation({ sessionId, messages, identity }) {
    const id = identity ?? (await this.resolveIdentity());
    this._requireIdentity(id);
    const cleanId = (v) => String(v).replace(/\|/g, "_");
    const body = {
      session_id: cleanId(sessionId),
      user_id: cleanId(id.userId),
      team_id: cleanId(id.teamId),
      agent_id: cleanId(id.agentId),
      messages,
    };
    if (id.taskId && id.taskId !== "default") {
      body.task_id = cleanId(id.taskId);
    }
    return this._request("POST", "/v3/skill/conversation/add", body, { identity: id, includeIsolation: true });
  }

  // ── Knowledge Discovery ──

  async listKnowledge({ type, limit = 100, offset = 0, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    if (!id.teamId) {
      throw new Error("teamId is required to list knowledge resources");
    }
    const body = {
      team_id: id.teamId,
      pagination: { limit, offset },
    };
    if (type) body.type = type;
    return this._request("POST", "/v3/knowledge/list", body, { identity: id });
  }

  /**
   * Discover knowledge resources (Wiki & CodeGraph):
   * prefers Agent Loadout fixed assets when available, merged with team-level knowledge catalog.
   */
  async discoverKnowledgeResources({ type, identity } = {}) {
    const id = identity ?? (await this.resolveIdentity());
    const byId = new Map();

    // 1. Agent Loadout fixed assets (when userKey & agentId are available)
    if (this.config.userKey && id.agentId) {
      try {
        const fixed = await this.listAgentFixedAssets(id.agentId);
        for (const item of fixed) {
          const asset = item?.asset ?? item;
          const assetType = asset?.asset_type ?? item?.asset_type;
          if (assetType !== "llm_wiki" && assetType !== "code_graph") continue;
          const mappedType = assetType === "llm_wiki" ? "wiki" : "code-graph";
          if (type && mappedType !== type) continue;
          const knowledgeId = asset?.asset_id || asset?.knowledge_id || item?.asset_id;
          if (!knowledgeId) continue;
          byId.set(knowledgeId, {
            knowledge_id: knowledgeId,
            type: mappedType,
            name: asset?.name || knowledgeId,
            summary: asset?.summary || asset?.description || item?.description || "",
            bound_to_agent: true,
          });
        }
      } catch {
        // Fallback cleanly to team knowledge list
      }
    }

    // 2. Team-level knowledge catalog
    if (id.teamId) {
      try {
        const res = await this.listKnowledge({ type, identity: id });
        const items = Array.isArray(res?.items) ? res.items : [];
        for (const item of items) {
          const knowledgeId = item?.knowledge_id || item?.id;
          if (!knowledgeId) continue;
          if (!byId.has(knowledgeId)) {
            byId.set(knowledgeId, {
              knowledge_id: knowledgeId,
              type: item.type,
              name: item.name || knowledgeId,
              summary: item.summary || "",
              bound_to_agent: false,
            });
          }
        }
      } catch {
        // Return whatever was discovered from Agent Loadout
      }
    }

    return Array.from(byId.values());
  }
}
