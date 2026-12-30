import { pathToFileURL } from "node:url";

import { loadConfig, maskSecret } from "./config.mjs";
import { MemoryCoreClient } from "./core-client.mjs";
import { MemoryKnowledgeClient } from "./knowledge-client.mjs";

const SERVER_INFO = {
  name: "tencentdb-agent-memory",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";

export const MCP_TOOLS = [
  {
    name: "memory_status",
    description:
      "Check connectivity to MemoryCore (:8420) and MemoryKnowledge (:8424), and show the active resolved Team / Agent / User / Task binding.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "memory_search",
    description:
      "Search L1 atomic memories in TencentDB Agent Memory (facts, preferences, instructions, and episodic memories).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text (max 2048 chars)." },
        limit: { type: "integer", description: "Maximum results to return (default 5, max 100).", minimum: 1, maximum: 100 },
        type: { type: "string", description: "Optional L1 memory type filter: episodic, persona, or instruction." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_conversations_search",
    description: "Search L0 raw conversation history stored in MemoryCore.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text (max 2048 chars)." },
        limit: { type: "integer", description: "Maximum messages to return (default 5, max 100).", minimum: 1, maximum: 100 },
        session_id: { type: "string", description: "Optional session_id to restrict search scope." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_add_conversation",
    description:
      "Manually persist conversation messages or important notes into L0 MemoryCore (triggers async L1-L3 distillation).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Conversation/session identifier." },
        messages: {
          type: "array",
          description: "Array of messages to record (1-100 items).",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["user", "assistant"] },
              content: { type: "string" },
              timestamp: { type: "string", description: "Optional UTC ISO-8601 timestamp." },
            },
            required: ["role", "content"],
          },
          minItems: 1,
          maxItems: 100,
        },
      },
      required: ["session_id", "messages"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_scenarios_list",
    description: "List L2 structured scenario memory files for the bound team and agent.",
    inputSchema: {
      type: "object",
      properties: {
        path_prefix: { type: "string", description: "Optional path prefix filter (omit for all scenarios)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_scenario_read",
    description: "Read the full markdown content of a specific L2 scenario memory file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Scenario file path returned by memory_scenarios_list." },
        version: { type: "string", description: "Optional historical version identifier." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_core_read",
    description: "Read the L3 core/persona memory profile for the bound team and agent.",
    inputSchema: {
      type: "object",
      properties: {
        version: { type: "string", description: "Optional historical version identifier." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "skill_search",
    description: "Search reusable team and agent Skills stored in MemoryCore.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Task description or keywords to search Skills." },
        top_k: { type: "integer", description: "Maximum skills to return (default 10, max 50).", minimum: 1, maximum: 50 },
        scope: { type: "string", enum: ["team"], description: "Pass 'team' to search across the entire team instead of only the current agent." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "skill_get",
    description: "Load the full SKILL.md content and metadata of a Skill by skill_id or skill_name.",
    inputSchema: {
      type: "object",
      properties: {
        skill_id: { type: "string", description: "Global skill ID (e.g. skl-...). Preferred over skill_name." },
        skill_name: { type: "string", description: "Skill name (used when skill_id is not provided)." },
        version: { type: "integer", description: "Optional integer skill version.", minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_list",
    description:
      "List Wiki (`wiki-*`) and CodeGraph (`cg-*`) knowledge resources bound to the current agent or available in the team.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["wiki", "code-graph"], description: "Optional resource type filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_tools_list",
    description:
      "Discover available read-only query tools and parameter schemas for a specific Wiki or CodeGraph resource via MemoryKnowledge /v3/tools/list.",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_id: { type: "string", description: "Target knowledge resource ID (wiki-* or cg-*)." },
      },
      required: ["knowledge_id"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_tool_call",
    description:
      "Execute a read-only Wiki or CodeGraph tool via MemoryKnowledge /v3/tools/call (e.g. Wiki: search, list_pages, read_page, get_graph; CodeGraph: explore, search, callers, callees, impact, node, files).",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_id: { type: "string", description: "Target knowledge resource ID (wiki-* or cg-*)." },
        tool_name: { type: "string", description: "Tool name from knowledge_tools_list." },
        params: {
          type: "object",
          description: "Tool parameters object (defaults to {}).",
          additionalProperties: true,
        },
      },
      required: ["knowledge_id", "tool_name"],
      additionalProperties: false,
    },
  },
];

function formatToolResult(data) {
  if (data && typeof data === "object" && "text" in data && "isError" in data) {
    return {
      content: [{ type: "text", text: String(data.text || "(empty result)") }],
      isError: Boolean(data.isError),
    };
  }
  const text = typeof data === "string" ? data : JSON.stringify(data ?? {}, null, 2);
  return {
    content: [{ type: "text", text }],
    isError: false,
  };
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid argument: '${fieldName}' must be a non-empty string`);
  }
  return value.trim();
}

export function createMcpDispatcher({ config, coreClient, knowledgeClient } = {}) {
  const cfg = config ?? loadConfig();
  const core = coreClient ?? new MemoryCoreClient(cfg, { timeoutMs: cfg.mcpTimeoutMs });
  const knowledge = knowledgeClient ?? new MemoryKnowledgeClient(cfg, { timeoutMs: cfg.mcpTimeoutMs });

  async function executeTool(name, args = {}) {
    const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    switch (name) {
      case "memory_status": {
        const [coreHealth, knowledgeHealth, identityRes] = await Promise.allSettled([
          core.health(),
          knowledge.health(),
          core.resolveIdentity({ bypassCache: true }),
        ]);
        return formatToolResult({
          memoryCoreUrl: cfg.memoryCoreUrl,
          knowledgeUrl: cfg.knowledgeUrl,
          serviceId: cfg.serviceId,
          userKey: maskSecret(cfg.userKey) || "(not configured)",
          memoryCoreHealth:
            coreHealth.status === "fulfilled"
              ? { ok: true, detail: coreHealth.value }
              : { ok: false, error: coreHealth.reason?.message || String(coreHealth.reason) },
          memoryKnowledgeHealth:
            knowledgeHealth.status === "fulfilled"
              ? { ok: true, detail: knowledgeHealth.value }
              : { ok: false, error: knowledgeHealth.reason?.message || String(knowledgeHealth.reason) },
          identity:
            identityRes.status === "fulfilled"
              ? identityRes.value
              : { error: identityRes.reason?.message || String(identityRes.reason) },
          loadedConfigFiles: cfg.loadedFiles,
        });
      }

      case "memory_search":
        return formatToolResult(
          await core.searchAtomic({
            query: requireNonEmptyString(safeArgs.query, "query"),
            limit: safeArgs.limit ?? cfg.recallLimit,
            type: safeArgs.type,
          }),
        );

      case "memory_conversations_search":
        return formatToolResult(
          await core.searchConversations({
            query: requireNonEmptyString(safeArgs.query, "query"),
            limit: safeArgs.limit ?? 5,
            sessionId: safeArgs.session_id,
          }),
        );

      case "memory_add_conversation": {
        const sessionId = requireNonEmptyString(safeArgs.session_id, "session_id");
        if (!Array.isArray(safeArgs.messages) || safeArgs.messages.length === 0) {
          throw new Error("Invalid argument: 'messages' must be a non-empty array");
        }
        const normalized = safeArgs.messages.slice(0, 100).map((m, idx) => {
          if (!m || typeof m !== "object") {
            throw new Error(`Invalid argument: messages[${idx}] must be an object`);
          }
          if (m.role !== "user" && m.role !== "assistant") {
            throw new Error(`Invalid argument: messages[${idx}].role must be 'user' or 'assistant'`);
          }
          const content = requireNonEmptyString(m.content, `messages[${idx}].content`);
          return {
            role: m.role,
            content: content.slice(0, 8000),
            timestamp: m.timestamp || new Date().toISOString(),
          };
        });
        return formatToolResult(
          await core.addConversation({
            sessionId,
            messages: normalized,
          }),
        );
      }

      case "memory_scenarios_list":
        return formatToolResult(await core.listScenarios({ pathPrefix: safeArgs.path_prefix }));

      case "memory_scenario_read":
        return formatToolResult(
          await core.readScenario({
            path: requireNonEmptyString(safeArgs.path, "path"),
            version: safeArgs.version,
          }),
        );

      case "memory_core_read": {
        const data = await core.readCore({ version: safeArgs.version });
        if (!data || !data.content) {
          return formatToolResult({ content: "", message: "No L3 core memory found yet." });
        }
        return formatToolResult(data);
      }

      case "skill_search":
        return formatToolResult(
          await core.searchSkills({
            query: requireNonEmptyString(safeArgs.query, "query"),
            topK: safeArgs.top_k ?? 10,
            scope: safeArgs.scope,
          }),
        );

      case "skill_get": {
        if (!safeArgs.skill_id && !safeArgs.skill_name) {
          throw new Error("Invalid argument: either 'skill_id' or 'skill_name' is required");
        }
        return formatToolResult(
          await core.getSkill({
            skillId: safeArgs.skill_id,
            skillName: safeArgs.skill_name,
            version: safeArgs.version,
            includeContent: true,
          }),
        );
      }

      case "knowledge_list":
        return formatToolResult({
          items: await core.discoverKnowledgeResources({ type: safeArgs.type }),
        });

      case "knowledge_tools_list":
        return formatToolResult(await knowledge.listTools(requireNonEmptyString(safeArgs.knowledge_id, "knowledge_id")));

      case "knowledge_tool_call":
        return formatToolResult(
          await knowledge.callTool(
            requireNonEmptyString(safeArgs.knowledge_id, "knowledge_id"),
            requireNonEmptyString(safeArgs.tool_name, "tool_name"),
            safeArgs.params ?? {},
          ),
        );

      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  }

  /**
   * Handle a single JSON-RPC 2.0 request object.
   * Returns a response object, or `null` for notifications (requests without `id`).
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      const clientVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : SUPPORTED_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      try {
        const result = await executeTool(toolName, toolArgs);
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${String(method)}`,
      },
    };
  }

  return { handleMessage, executeTool };
}

/**
 * Start MCP Stdio transport supporting both NDJSON (standard MCP stdio) and
 * Content-Length framing, replying in the matching framing style.
 */
export function startStdioServer({ input = process.stdin, output = process.stdout, dispatcher } = {}) {
  const { handleMessage } = dispatcher ?? createMcpDispatcher();
  let buffer = Buffer.alloc(0);
  let framing = "ndjson"; // switches to "content-length" if client sends Content-Length headers

  function sendResponse(obj) {
    const json = JSON.stringify(obj);
    if (framing === "content-length") {
      const len = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  async function processMessageRaw(rawJson) {
    let msg;
    try {
      msg = JSON.parse(rawJson);
    } catch {
      sendResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    try {
      const reply = await handleMessage(msg);
      if (reply !== null) {
        sendResponse(reply);
      }
    } catch (err) {
      if (msg && msg.id !== undefined) {
        sendResponse({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: err?.message || "Internal error" },
        });
      }
    }
  }

  let chain = Promise.resolve();

  function drainBuffer() {
    while (buffer.length > 0) {
      // Check for Content-Length framing header
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString("utf8");
      if (/^Content-Length:\s*\d+/i.test(headPreview)) {
        framing = "content-length";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerStr = buffer.subarray(0, sepIdx).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        const totalLen = sepIdx + 4 + contentLen;
        if (buffer.length < totalLen) return;
        const payload = buffer.subarray(sepIdx + 4, totalLen).toString("utf8");
        buffer = buffer.subarray(totalLen);
        chain = chain.then(() => processMessageRaw(payload));
        continue;
      }

      // NDJSON framing (newline-delimited JSON)
      const nlIdx = buffer.indexOf(0x0a); // '\n'
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      chain = chain.then(() => processMessageRaw(line));
    }
  }

  input.on("data", (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    buffer = Buffer.concat([buffer, bufChunk]);
    drainBuffer();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
