/**
 * OpenAI Protocol Adapter.
 * Converts OpenAI Chat Completions format ↔ AgentContext.
 *
 * OpenAI message format:
 *   - system/user: { role, content: string | ContentPart[] }
 *   - assistant: { role, content: string | null, tool_calls?: ToolCall[] }
 *   - tool: { role: "tool", content: string, tool_call_id: string }
 */

import type { ProtocolAdapter } from "./interface.js";
import type {
  AgentContext,
  AgentContextMetadata,
  AgentTool,
  ContextBlock,
  ContextMessage,
  MessageRole,
} from "../types.js";

const FUNCTION_TOOL_CORE_KEYS = new Set(["type", "name", "description", "parameters", "function"]);
const FORBIDDEN_WIRE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function defineSafeOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (FORBIDDEN_WIRE_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function copySafeOwnProperties(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>,
): void {
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(source, key)) continue;
    if (skipKeys?.has(key)) continue;
    defineSafeOwnProperty(target, key, source[key]);
  }
}

export class OpenAIAdapter implements ProtocolAdapter {
  readonly protocol = "openai" as const;

  parse(body: Record<string, unknown>, metadata: AgentContextMetadata): AgentContext {
    const rawMessages = (body.messages as unknown[]) ?? [];
    const messages: ContextMessage[] = rawMessages.map((m) => this.parseMessage(m));

    // Extract tools if present
    let tools: AgentTool[] | undefined;
    if (Array.isArray(body.tools)) {
      tools = (body.tools as Record<string, unknown>[]).map((t) => this.parseTool(t));
    }

    // Extract request parameters (everything except messages and tools)
    const requestParams: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (key !== "messages" && key !== "tools") {
        requestParams[key] = value;
      }
    }

    return { messages, tools, requestParams, metadata };
  }

  serialize(ctx: AgentContext): Record<string, unknown> {
    const messages = ctx.messages.map((m) => this.serializeMessage(m));
    const responses = ctx.metadata.openaiWireFormat === "responses";

    const body: Record<string, unknown> = { ...ctx.requestParams };
    if (responses) {
      // Responses API has no top-level `messages`; callers may still hand in a
      // Chat-shaped or hook-mutated context, so never emit the field on this path.
      delete body.messages;
    } else {
      body.messages = messages;
    }

    // Add tools if present; skip invalid/blank names so strict upstreams do not 400.
    if (ctx.tools && ctx.tools.length > 0) {
      const tools: Record<string, unknown>[] = [];
      for (const tool of ctx.tools) {
        const serialized = this.serializeTool(tool, responses);
        if (serialized) tools.push(serialized);
      }
      if (tools.length > 0) body.tools = tools;
    }

    return body;
  }

  // ── Private: parse helpers ──────────────────────────────────────────────────

  private parseMessage(raw: unknown): ContextMessage {
    const m = raw as Record<string, unknown>;
    const role = m.role as MessageRole;
    const blocks: ContextBlock[] = [];

    if (role === "tool") {
      // Tool role: { role: "tool", content: string, tool_call_id: string }
      blocks.push({
        type: "tool_result",
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        metadata: { tool_use_id: m.tool_call_id as string },
      });
      return { role, blocks };
    }

    if (role === "assistant") {
      // Assistant message: may have content + tool_calls
      const content = m.content;
      if (typeof content === "string" && content.length > 0) {
        blocks.push({ type: "text", content });
      } else if (Array.isArray(content)) {
        // Array content parts (rare for assistant, but possible)
        for (const part of content as Record<string, unknown>[]) {
          blocks.push(this.parseContentPart(part));
        }
      }

      // OpenAI tool_calls at top level
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls as Record<string, unknown>[]) {
          const fn = tc.function as Record<string, unknown> | undefined;
          blocks.push({
            type: "tool_use",
            content: JSON.stringify({
              name: fn?.name ?? "unknown",
              arguments: fn?.arguments ?? "{}",
            }),
            metadata: { tool_id: tc.id as string },
          });
        }
      }

      // Preserve `reasoning_content` (deepseek thinking-mode; dsh 客户端必带此字段
      // 回传上游,否则 deepseek 官方 400 `reasoning_content ... must be passed back`).
      // 其它 OpenAI 兼容上游不认识这个字段,pass-through 无害。
      const msg: ContextMessage = { role, blocks };
      if (typeof m.reasoning_content === "string") {
        msg.metadata = { ...(msg.metadata ?? {}), reasoning_content: m.reasoning_content };
      }
      return msg;
    }

    // system or user
    const content = m.content;
    if (typeof content === "string") {
      blocks.push({ type: "text", content });
    } else if (Array.isArray(content)) {
      for (const part of content as Record<string, unknown>[]) {
        blocks.push(this.parseContentPart(part));
      }
    }

    return { role, blocks };
  }

  private parseContentPart(part: Record<string, unknown>): ContextBlock {
    const type = part.type as string;
    switch (type) {
      case "text":
        return { type: "text", content: part.text as string };
      case "image_url": {
        const imageUrl = part.image_url as Record<string, unknown> | undefined;
        return {
          type: "image",
          content: (imageUrl?.url as string) ?? "",
          metadata: { detail: imageUrl?.detail },
        };
      }
      default:
        return {
          type: "custom",
          content: JSON.stringify(part),
          metadata: { original_type: type },
        };
    }
  }

  private parseTool(raw: Record<string, unknown>): AgentTool {
    const fn = raw.function as Record<string, unknown> | undefined;
    const rawName = fn?.name ?? raw.name;
    const rawDescription = fn?.description ?? raw.description;
    const rawParameters = fn?.parameters ?? raw.parameters;
    const tool: AgentTool = {
      name: typeof rawName === "string" ? rawName : "",
      description: typeof rawDescription === "string" ? rawDescription : "",
      parameters:
        rawParameters && typeof rawParameters === "object" && !Array.isArray(rawParameters)
          ? (rawParameters as Record<string, unknown>)
          : {},
    };

    const rawType = typeof raw.type === "string" ? raw.type : "function";
    if (rawType !== "function") {
      // Built-in/custom tools have protocol-specific fields; keep safe own fields verbatim.
      const preserved: Record<string, unknown> = {};
      copySafeOwnProperties(preserved, raw);
      tool.extra = preserved;
      return tool;
    }

    // Tool-level and function-level extras share one bag; intended for standard
    // function metadata such as `strict`, not level-specific provider extensions.
    const extra: Record<string, unknown> = {};
    copySafeOwnProperties(extra, raw, FUNCTION_TOOL_CORE_KEYS);
    if (fn) {
      for (const key of Object.keys(fn)) {
        if (!Object.hasOwn(fn, key) || key === "name" || key === "description" || key === "parameters") continue;
        if (Object.hasOwn(extra, key)) continue;
        defineSafeOwnProperty(extra, key, fn[key]);
      }
    }
    if (Object.keys(extra).length > 0) tool.extra = extra;
    return tool;
  }

  // ── Private: serialize helpers ──────────────────────────────────────────────

  private serializeMessage(msg: ContextMessage): Record<string, unknown> {
    if (msg.role === "tool") {
      // Serialize tool role message
      const toolResult = msg.blocks.find((b) => b.type === "tool_result");
      return {
        role: "tool",
        content: toolResult?.content ?? "",
        tool_call_id: toolResult?.metadata?.tool_use_id ?? "",
      };
    }

    if (msg.role === "assistant") {
      // Assistant can have text + tool_calls
      const textBlocks = msg.blocks.filter((b) => b.type === "text");
      const toolUseBlocks = msg.blocks.filter((b) => b.type === "tool_use");

      const result: Record<string, unknown> = { role: "assistant" };

      // Content
      if (textBlocks.length > 0) {
        result.content = textBlocks.map((b) => b.content).join("");
      } else {
        result.content = null;
      }

      // Tool calls
      if (toolUseBlocks.length > 0) {
        result.tool_calls = toolUseBlocks.map((b) => {
          const parsed = JSON.parse(b.content) as { name: string; arguments: string };
          return {
            id: b.metadata?.tool_id ?? "",
            type: "function",
            function: {
              name: parsed.name,
              arguments: typeof parsed.arguments === "string"
                ? parsed.arguments
                : JSON.stringify(parsed.arguments),
            },
          };
        });
      }

      // Restore reasoning_content preserved during parse (deepseek thinking mode).
      const rc = msg.metadata?.reasoning_content;
      if (typeof rc === "string") {
        result.reasoning_content = rc;
      }

      return result;
    }

    // system or user
    const textBlocks = msg.blocks.filter((b) => b.type === "text");
    const otherBlocks = msg.blocks.filter((b) => b.type !== "text");

    if (otherBlocks.length === 0) {
      // Simple text-only message
      return {
        role: msg.role,
        content: textBlocks.map((b) => b.content).join("\n"),
      };
    }

    // Mixed content: serialize as array
    const parts: Record<string, unknown>[] = [];
    for (const block of msg.blocks) {
      switch (block.type) {
        case "text":
          parts.push({ type: "text", text: block.content });
          break;
        case "image":
          parts.push({
            type: "image_url",
            image_url: { url: block.content, detail: block.metadata?.detail },
          });
          break;
        default:
          parts.push({ type: block.type, content: block.content, ...block.metadata });
          break;
      }
    }

    return { role: msg.role, content: parts };
  }

  private serializeTool(tool: AgentTool, responses: boolean): Record<string, unknown> | null {
    const extra = tool.extra ?? {};
    if (typeof extra.type === "string" && extra.type !== "function") {
      // Preserve non-function tool types (e.g. Responses built-in tools) untouched.
      const preserved: Record<string, unknown> = {};
      copySafeOwnProperties(preserved, extra);
      return preserved;
    }

    const name = typeof tool.name === "string" ? tool.name.trim() : "";
    if (!name) return null;

    if (responses) {
      const serialized: Record<string, unknown> = {
        type: "function",
        name,
        description: tool.description,
        parameters: tool.parameters,
      };
      copySafeOwnProperties(serialized, extra, FUNCTION_TOOL_CORE_KEYS);
      return serialized;
    }

    const fn: Record<string, unknown> = {
      name,
      description: tool.description,
      parameters: tool.parameters,
    };
    copySafeOwnProperties(fn, extra, FUNCTION_TOOL_CORE_KEYS);
    return { type: "function", function: fn };
  }
}
