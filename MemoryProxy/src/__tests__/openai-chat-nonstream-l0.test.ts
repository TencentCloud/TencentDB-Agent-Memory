import { beforeEach, describe, expect, it, vi } from "vitest";

// The real pending-writes module is intentionally not mocked: the regression
// tests exercise retry, tracking, and flushing through the real implementation.
vi.mock("../logger.js", () => ({ writeLog: vi.fn(), createPipeline: vi.fn() }));
vi.mock("../request-id.js", () => ({ readIncomingRequestId: vi.fn(() => "req-1"), withRequestId: vi.fn((payload: unknown) => payload) }));
vi.mock("../mainModel.js", () => ({ applyMainModel: vi.fn(() => null) }));
vi.mock("../pool-service.js", () => ({ applyPoolService: vi.fn(), poolRouteReason: vi.fn(() => "") }));
vi.mock("../opik.js", () => ({ apiKeyToKeyId: vi.fn(() => "key-id"), extractBearerToken: vi.fn(() => "test-key"), opikCreateLlmSpan: vi.fn(), opikCreateTrace: vi.fn(), opikUpdateTrace: vi.fn(), uuidv7: vi.fn(() => "uuid-1") }));
vi.mock("../langfuse.js", () => ({ langfuseReportGeneration: vi.fn(), langfuseReportFailure: vi.fn(), langfuseTurnTraceId: vi.fn(() => "lf-trace") }));
vi.mock("../common/langfuse-debug.js", () => ({ buildRequestDebugMetadata: vi.fn(() => ({})) }));
vi.mock("../turnSeq.js", () => ({ countHumanTurns: vi.fn(() => 1), resolveMonotonicTurnSeq: vi.fn(() => 1) }));
vi.mock("../guard-adapter.js", () => ({ resolveForwardTarget: vi.fn(), resolveSessionKey: vi.fn(() => "session-key"), resolveLatestUserQuery: vi.fn(() => "hello"), reportAnalyzerTrace: vi.fn() }));
vi.mock("../routes/whitelist.js", () => ({ hasCostGuardMarker: vi.fn(() => false), isLegacyProxyPath: vi.fn(() => false), matchWhitelistEndpoint: vi.fn(() => false), resolveCostGuardMode: vi.fn(() => "cheap") }));
vi.mock("../requestLog.js", () => ({ buildSafeTraceRequestBody: vi.fn((body: unknown) => body), writeRequestLog: vi.fn() }));
vi.mock("../request-prepare-adapter.js", () => ({ prepareUpstreamRequest: vi.fn(async () => undefined), notifyUpstreamResponse: vi.fn() }));
vi.mock("../common/cfq-strip.js", () => ({ createCfqStripStream: vi.fn(), createCfqStripObserver: vi.fn(() => ({})), settleAndStripCfqFromResponseText: vi.fn(async (_p: string, text: string) => text) }));
vi.mock("../common/stream-idle-watchdog.js", () => ({ withStreamIdleWarning: vi.fn((stream: unknown) => stream) }));
vi.mock("../credit-reporter.js", () => ({ tryReportCreditFromPath: vi.fn(), extractSpaceIdFromPath: vi.fn(() => "space-1") }));
vi.mock("../instance-upstream-cache.js", () => ({ getInstanceUpstreamConfigs: vi.fn(() => []), resolveForAgent: vi.fn(), resolveExtraction: vi.fn(), shouldOverride: vi.fn(() => false) }));
vi.mock("../pricing.js", () => ({ resolveModelId: vi.fn(() => "gpt-test"), isModelInPricing: vi.fn(() => true) }));
vi.mock("../identity.js", () => ({ inspectAndRecord: vi.fn() }));
vi.mock("../clickhouse.js", () => ({ writeFailedReportRaw: vi.fn() }));
vi.mock("../auth.js", () => ({ verifyUserKey: vi.fn() }));
vi.mock("../pipeline/stages/auth.js", () => ({ stageAuth: vi.fn() }));
vi.mock("../pipeline/stages/parse-body.js", () => ({ stageParseBody: vi.fn() }));
vi.mock("../pipeline/stages/model-gate.js", () => ({ stageModelGate: vi.fn(), buildUnregisteredModelErrorBody: vi.fn() }));
vi.mock("../pipeline/stages/credit.js", () => ({ stageCredit: vi.fn() }));
vi.mock("../pipeline/stages/system-user.js", () => ({ stageSystemUser: vi.fn() }));
vi.mock("../pipeline/stages/observability.js", () => ({ stageBuildLangfuseTurnContext: vi.fn(), stageReportAnalyzerTrace: vi.fn() }));
vi.mock("../pipeline/stages/turn-seq.js", () => ({ stageResolveTurnSeq: vi.fn() }));
vi.mock("../pipeline/stages/session-reset-pre-hook.js", () => ({ stageSessionResetPreHook: vi.fn() }));
vi.mock("../pipeline/stages/session-reset-confirmation.js", () => ({ stageSessionResetConfirmation: vi.fn() }));
vi.mock("../pipeline/stages/mem-command-intercept.js", () => ({ stageMemCommandIntercept: vi.fn() }));
vi.mock("../pipeline/stages/stream-finalize.js", () => ({ stageWriteUsageLog: vi.fn(), stageRecordTokenUsage: vi.fn(), stageEmitModelIntent: vi.fn(), stageOpikStreamSpan: vi.fn() }));
vi.mock("../pipeline/stages/prewarm-injection.js", () => ({ stagePrewarmInjection: vi.fn() }));
vi.mock("../pipeline/stages/asset-capabilities.js", () => ({ stageAssetCapabilities: vi.fn() }));
vi.mock("../pipeline/stages/team-memory-switch.js", () => ({ stageTeamMemorySwitch: vi.fn() }));
vi.mock("../pipeline/stages/session-bypass.js", () => ({ stageSessionBypass: vi.fn() }));
vi.mock("../pipeline/stages/session-init-orchestrate.js", () => ({ stageSessionInitOrchestrate: vi.fn() }));
vi.mock("../pipeline/stages/injection-runner.js", () => ({ stageInjectionRunner: vi.fn() }));
vi.mock("../pipeline/stages/instance-upstream-early.js", () => ({ stageInstanceUpstreamEarly: vi.fn() }));
vi.mock("../pipeline/stages/instance-upstream-override.js", () => ({ stageInstanceUpstreamOverride: vi.fn() }));
vi.mock("../pipeline/stages/resolve-target-full.js", () => ({ stageResolveTargetFull: vi.fn() }));
vi.mock("../pipeline/stages/resolve-user-id.js", () => ({ stageResolveUserId: vi.fn() }));
vi.mock("../pipeline/stages/forward-with-retry.js", () => ({ stageForwardWithRetry: vi.fn() }));
vi.mock("../pipeline/runners/default-binding-notice.js", () => ({ prependNoticeToOpenAIStream: vi.fn(), prependNoticeToOpenAIJson: vi.fn() }));
vi.mock("../pipeline/strategies/agent/index.js", () => ({ resolveAgentStrategy: vi.fn() }));
vi.mock("../systemUser.js", () => ({ matchSystemUserByUserId: vi.fn(), hasSystemUsers: vi.fn(() => false) }));
vi.mock("../systemUserPassthrough.js", () => ({ handleSystemUserPassthrough: vi.fn() }));
vi.mock("../wecom-identity-form.js", () => ({ requireWecomIdentity: vi.fn() }));
vi.mock("../tdai/client.js", () => ({ TdaiClient: class TdaiClient {}, buildTdaiClientForRequest: vi.fn() }));
vi.mock("../tdai/identity.js", () => ({ deriveTdaiIdentity: vi.fn() }));
vi.mock("../tdai/recorder.js", () => ({ extractLatestUserMessage: vi.fn(), recordTdaiTurn: vi.fn() }));
vi.mock("../agent-adapters/opencode.js", () => ({ opencodeAdapter: { extractUserText: vi.fn(() => "") } }));
vi.mock("../session-trace/index.js", () => ({ OpenAIChatAssembler: class OpenAIChatAssembler {}, buildSessionCallContext: vi.fn(() => null), createSessionCallSeed: vi.fn(() => null), sessionTraceDir: vi.fn(() => undefined), parseSseData: vi.fn(), responseFromText: vi.fn(() => ({})), submitSessionCall: vi.fn(), teeErrorBodyToSessionCall: vi.fn() }));
vi.mock("../skill/handler-glue.js", () => ({ triggerSkillExtractIfReady: vi.fn() }));
vi.mock("../session/model-intent-telemetry.js", () => ({ emitModelIntentTelemetry: vi.fn() }));
vi.mock("../extraction-gate.js", () => ({ isExtractionAllowed: vi.fn(), logExtractionSkipped: vi.fn() }));
vi.mock("../rate-limit/guard.js", () => ({ enforceRateLimit: vi.fn(), isRateLimitExceededError: vi.fn(() => false), recordInputTokenUsage: vi.fn() }));
vi.mock("../common/constants.js", () => ({ SKIP_REQUEST_HEADERS_HOP_BY_HOP: new Set<string>(), filterResponseHeaders: (headers: HeadersInit) => new Headers(headers) }));
vi.mock("../session/session-key.js", () => ({ resolveConversationId: vi.fn(() => null), resolveSessionKeyFallback: vi.fn(() => "session-key") }));
vi.mock("../agent-adapters/index.js", () => ({ resolveAgentAdapter: vi.fn(() => ({ classifyRequest: vi.fn(() => "main") })) }));
vi.mock("../session/client-capabilities.js", () => ({ detectClientCapabilities: vi.fn(() => ({ askUserQuestion: true })) }));
vi.mock("../mem-command/index.js", () => ({ extractSimpleMessages: vi.fn(() => []) }));
vi.mock("../injection/index.js", () => ({ getInjectionPipeline: vi.fn() }));
vi.mock("../skill/selection/delivery/client-tool.js", () => ({ tryClientToolDelivery: vi.fn() }));
import * as logger from "../logger.js";
import * as opik from "../opik.js";
import * as guard from "../guard-adapter.js";
import * as pricing from "../pricing.js";
import * as pool from "../pool-service.js";
import * as mainModel from "../mainModel.js";
import * as authStage from "../pipeline/stages/auth.js";
import * as parseStage from "../pipeline/stages/parse-body.js";
import * as observability from "../pipeline/stages/observability.js";
import * as memStage from "../pipeline/stages/mem-command-intercept.js";
import * as injectionStage from "../pipeline/stages/injection-runner.js";
import * as teamSwitch from "../pipeline/stages/team-memory-switch.js";
import * as resetPreHook from "../pipeline/stages/session-reset-pre-hook.js";
import * as instanceEarly from "../pipeline/stages/instance-upstream-early.js";
import * as instanceOverride from "../pipeline/stages/instance-upstream-override.js";
import * as resolveTarget from "../pipeline/stages/resolve-target-full.js";
import * as resolveUserId from "../pipeline/stages/resolve-user-id.js";
import * as forwardRetry from "../pipeline/stages/forward-with-retry.js";
import * as agentStrategy from "../pipeline/strategies/agent/index.js";
import * as tdaiClientModule from "../tdai/client.js";
import * as tdaiIdentity from "../tdai/identity.js";
import * as tdaiRecorder from "../tdai/recorder.js";
import * as sessionTrace from "../session-trace/index.js";
import * as extractionGate from "../extraction-gate.js";
import * as requestPrepare from "../request-prepare-adapter.js";
import * as cfqStrip from "../common/cfq-strip.js";
import * as pendingWrites from "../tdai/pending-writes.js";
import { runOpenaiChatPipeline } from "../pipeline/runners/openai-chat.js";

const upstreamBody = {
  id: "chatcmpl-1",
  choices: [{ index: 0, message: { role: "assistant", content: "hello from upstream" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
};
const upstreamText = JSON.stringify(upstreamBody);

function makeContext() {
  const headers = new Headers({
    "content-type": "application/json",
    authorization: "Bearer test-key",
  });
  return {
    req: {
      path: "/v1/chat/completions",
      raw: new Request("http://proxy.test/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "hello" }], stream: false }),
      }),
      header: (name: string) => headers.get(name) ?? undefined,
    },
    header: vi.fn(),
    set: vi.fn(),
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
  };
}

const config = {
  upstream: { url: "https://upstream.test/v1/chat/completions" },
  server: { host: "127.0.0.1", port: 0, forwardTimeoutMs: 5000 },
  langfuse: { debug: false },
  opik: { enabled: false, stripRequestLogContent: false },
  redis: { enabled: false },
  sessionInit: { enabled: false },
  injection: { enabled: false, injectors: [] },
  tdai: { enabled: true, endpoint: "http://tdai.test", apiKey: "", timeoutMs: 100 },
  creditPricing: {},
  rateLimit: { tpm: 0, qpm: 0 },
  coreSkill: {},
  skillRuntime: {},
  auth: { enabled: false },
  systemUsers: [],
} as any;

describe("runOpenaiChatPipeline non-stream L0 writes", () => {
  let pipe: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    pipe = {
      requestReceived: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      forwardStart: vi.fn(),
      streamStart: vi.fn(),
      streamDone: vi.fn(),
      responseDone: vi.fn(),
      ids: vi.fn(() => []),
    };
    vi.mocked(logger.createPipeline).mockReturnValue(pipe as unknown as ReturnType<typeof logger.createPipeline>);
    vi.mocked(authStage.stageAuth).mockResolvedValue({
      apiKey: "test-key",
      keyId: "key-id",
      spaceId: "space-1",
      userId: "user-1",
      rejected: false,
    });
    vi.mocked(parseStage.stageParseBody).mockResolvedValue({
      ok: true,
      body: { model: "gpt-test", messages: [{ role: "user", content: "hello" }], stream: false },
    });
    vi.mocked(pool.applyPoolService).mockReturnValue({ routed: false, clientFacingModel: null });
    vi.mocked(mainModel.applyMainModel).mockReturnValue(null);
    vi.mocked(agentStrategy.resolveAgentStrategy).mockReturnValue({
      stageGates: {
        modelGate: false,
        systemUser: false,
        identityRecord: false,
        opik: false,
        rateLimit: false,
        modelIntentTelemetry: false,
        writeLogUsage: false,
        creditReport: false,
        forwardTimeout: false,
        forwardRetry: false,
      },
    } as any);
    vi.mocked(instanceEarly.stageInstanceUpstreamEarly).mockResolvedValue({
      blockedResp: null,
      agent: "claude-code",
      legacyProxy: false,
      earlyConvResolution: null as any,
      earlyExtractRow: null,
      earlySysMatch: null,
      isCustomUpstream: false,
    });
    vi.mocked(pricing.resolveModelId).mockReturnValue("gpt-test");
    vi.mocked(guard.resolveSessionKey).mockReturnValue("session-key");
    vi.mocked(resolveUserId.stageResolveUserId).mockReturnValue("user-1");
    vi.mocked(teamSwitch.stageTeamMemorySwitch).mockResolvedValue(true);
    vi.mocked(resetPreHook.stageSessionResetPreHook).mockResolvedValue(null);
    vi.mocked(memStage.stageMemCommandIntercept).mockResolvedValue(null);
    vi.mocked(tdaiClientModule.buildTdaiClientForRequest).mockReturnValue({} as any);
    vi.mocked(tdaiIdentity.deriveTdaiIdentity).mockReturnValue({ userId: "user-1", sessionKey: "session-key" } as any);
    vi.mocked(tdaiRecorder.extractLatestUserMessage).mockReturnValue({ role: "user", content: "hello" } as any);
    vi.mocked(injectionStage.stageInjectionRunner).mockImplementation(async ({ body, messages }: any) => ({ body, messages }));
    vi.mocked(resolveTarget.stageResolveTargetFull).mockResolvedValue({
      target: {
        url: "https://upstream.test/v1/chat/completions",
        model: "gpt-test",
        tags: [],
        logMeta: {},
      },
      effectiveApiKey: "eff-key",
      forwardEndpoint: "https://upstream.test/v1/chat/completions",
      costGuardMode: "cheap",
    } as any);
    vi.mocked(instanceOverride.stageInstanceUpstreamOverride).mockReturnValue({
      applied: false,
      newTargetUrl: "",
      newEffectiveApiKey: "",
      newModelId: "",
      bodyModelUpdated: false,
      skipCreditReport: false,
    });
    vi.mocked(observability.stageBuildLangfuseTurnContext).mockResolvedValue({
      turnSeq: 1,
      lf: {
        traceId: "lf-trace-1",
        traceName: "trace",
        userId: "user-1",
        sessionId: "session-key",
        instanceId: "space-1",
        tags: [],
        userQuery: "hello",
        turnSeq: 1,
      },
    } as any);
    vi.mocked(sessionTrace.createSessionCallSeed).mockReturnValue(null);
    vi.mocked(sessionTrace.sessionTraceDir).mockReturnValue(undefined);
    vi.mocked(sessionTrace.buildSessionCallContext).mockReturnValue(null);
    vi.mocked(requestPrepare.prepareUpstreamRequest).mockResolvedValue(null);
    vi.mocked(cfqStrip.settleAndStripCfqFromResponseText).mockImplementation(async (_p: string, text: string) => text);
    vi.mocked(cfqStrip.createCfqStripObserver).mockReturnValue({} as any);
    vi.mocked(opik.extractBearerToken).mockReturnValue("test-key");
    vi.mocked(opik.apiKeyToKeyId).mockReturnValue("key-id");
    vi.mocked(extractionGate.isExtractionAllowed).mockImplementation((_config: unknown, kind: unknown) => kind === "tdai-memory");
    vi.mocked(forwardRetry.stageForwardWithRetry).mockImplementation(async () => ({
      resp: new Response(upstreamText, { status: 200, headers: { "content-type": "application/json" } }),
      retried: false,
      sentBody: { model: "gpt-test" },
    } as any));
  });

  it("retries a transient L0 failure in the background without changing the 200 response", async () => {
    vi.mocked(tdaiRecorder.recordTdaiTurn).mockRejectedValueOnce(
      new Error("tdai POST /v3/conversation/add HTTP 503: temporarily unavailable"),
    ).mockResolvedValueOnce(undefined);

    const response = await runOpenaiChatPipeline(makeContext() as any, config);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(upstreamBody);
    await pendingWrites.flushPendingWrites(3000);
    expect(tdaiRecorder.recordTdaiTurn).toHaveBeenCalledTimes(2);
    expect(pipe.error).not.toHaveBeenCalled();
    expect(pendingWrites.pendingWriteCount()).toBe(0);
  });

  it("logs a permanent L0 failure and still returns the upstream 200 body", async () => {
    const failure = new Error("tdai POST /v3/conversation/add HTTP 400: invalid payload");
    vi.mocked(tdaiRecorder.recordTdaiTurn).mockRejectedValue(failure);

    const response = await runOpenaiChatPipeline(makeContext() as any, config);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstreamText);
    await pendingWrites.flushPendingWrites(1000);
    expect(tdaiRecorder.recordTdaiTurn).toHaveBeenCalledTimes(1);
    expect(pipe.error).toHaveBeenCalledWith("TDAI_L0", failure);
    expect(pendingWrites.pendingWriteCount()).toBe(0);
  });

  it("does not wait for a slow L0 write before returning the upstream response", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(tdaiRecorder.recordTdaiTurn).mockImplementation(() => gate);

    const response = await runOpenaiChatPipeline(makeContext() as any, config);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstreamText);
    expect(tdaiRecorder.recordTdaiTurn).toHaveBeenCalledTimes(1);
    expect(pendingWrites.pendingWriteCount()).toBe(1);

    release();
    await pendingWrites.flushPendingWrites(1000);
    expect(pendingWrites.pendingWriteCount()).toBe(0);
  });
});
