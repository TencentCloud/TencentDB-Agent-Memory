export class MemoryKnowledgeClient {
  constructor(config, { fetchImpl = globalThis.fetch, timeoutMs } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs ?? config.mcpTimeoutMs ?? 15000;
  }

  _buildHeaders({ includeAuth = true } = {}) {
    const headers = {
      "Content-Type": "application/json",
      "x-tdai-service-id": this.config.serviceId || "default",
    };
    if (includeAuth && this.config.knowledgeToken) {
      headers["Authorization"] = `Bearer ${this.config.knowledgeToken}`;
    }
    return headers;
  }

  async _request(method, endpoint, body = undefined, { includeAuth = true, timeoutMs } = {}) {
    const url = `${this.config.knowledgeUrl}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const resp = await this.fetch(url, {
        method,
        headers: this._buildHeaders({ includeAuth }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        const err = new Error(`MemoryKnowledge ${endpoint} refused HTTP redirect (${resp.status})`);
        err.status = resp.status;
        throw err;
      }

      const text = await resp.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          const err = new Error(`MemoryKnowledge ${endpoint} returned non-JSON (HTTP ${resp.status})`);
          err.status = resp.status;
          throw err;
        }
      }

      if (!resp.ok) {
        const msg = json?.message || json?.error || `HTTP ${resp.status}`;
        const err = new Error(`MemoryKnowledge ${endpoint} failed (${resp.status}): ${msg}`);
        err.status = resp.status;
        err.code = json?.code;
        throw err;
      }

      if (json && typeof json === "object" && "code" in json && json.code !== 0) {
        const err = new Error(
          `MemoryKnowledge ${endpoint} error (code ${json.code}): ${json.message || "unknown error"}`,
        );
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

  /**
   * Discover available read-only tools for a specific Wiki (`wiki-*`) or CodeGraph (`cg-*`) resource.
   * Maps to `POST /v3/tools/list` on MemoryKnowledge.
   */
  async listTools(knowledgeId) {
    if (!knowledgeId || typeof knowledgeId !== "string") {
      throw new Error("knowledge_id is required");
    }
    return this._request("POST", "/v3/tools/list", { knowledge_id: knowledgeId });
  }

  /**
   * Execute a read-only query tool on a specific Wiki or CodeGraph resource.
   * Maps to `POST /v3/tools/call` on MemoryKnowledge.
   */
  async callTool(knowledgeId, toolName, params = {}) {
    if (!knowledgeId || typeof knowledgeId !== "string") {
      throw new Error("knowledge_id is required");
    }
    if (!toolName || typeof toolName !== "string") {
      throw new Error("tool_name is required");
    }
    return this._request("POST", "/v3/tools/call", {
      knowledge_id: knowledgeId,
      tool_name: toolName,
      params: params && typeof params === "object" ? params : {},
    });
  }
}
