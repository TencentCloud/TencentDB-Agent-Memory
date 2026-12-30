import { describe, expect, it, vi } from "vitest";
import { StandaloneLLMRunner } from "./llm-runner.js";

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function chatCompletionBody(model: string): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function runAndCapture(opts: { model: string; enableTools: boolean }): Promise<CapturedRequest> {
  const captured: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(chatCompletionBody(opts.model), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );

  const runner = new StandaloneLLMRunner({
    config: {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: opts.model,
    },
    model: opts.model,
    enableTools: opts.enableTools,
  });

  await runner.run({
    taskId: "test-task",
    systemPrompt: "system",
    prompt: "prompt",
    workspaceDir: process.cwd(),
  });

  expect(captured).toHaveLength(1);
  return captured[0]!;
}

describe("StandaloneLLMRunner chat request reasoning effort", () => {
  // #2102: gpt-6-luna defaults reasoning_effort to "medium", and its Chat
  // Completions endpoint only accepts function calling when the effort is
  // explicitly "none". Without the override the L2/L3 tool loop fails.
  it("pins reasoning_effort to none for gpt-6-luna when tools are attached", async () => {
    const request = await runAndCapture({ model: "gpt-6-luna", enableTools: true });

    expect(request.url).toContain("/chat/completions");
    expect(request.body.tools).toBeDefined();
    expect(request.body.reasoning_effort).toBe("none");
  });

  it("leaves reasoning_effort unset for gpt-6-luna pure-text tasks", async () => {
    const request = await runAndCapture({ model: "gpt-6-luna", enableTools: false });

    expect(request.body.tools).toBeUndefined();
    expect(request.body.reasoning_effort).toBeUndefined();
  });

  it("does not send reasoning_effort for models that reject it", async () => {
    const request = await runAndCapture({ model: "gpt-4o", enableTools: true });

    expect(request.body.tools).toBeDefined();
    expect(request.body.reasoning_effort).toBeUndefined();
  });
});
