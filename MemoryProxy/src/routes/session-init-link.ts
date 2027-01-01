/**
 * Session-init web-link endpoints.
 *
 * `GET  /v3/session/init-link/:token` — validate the token and return the
 *   caller's team/agent/task candidates (same list the interactive form
 *   renders). No side effects; a GET never consumes the token.
 *
 * `POST /v3/session/init-link/:token` — body `{ agent_id, team_id?, task_id? }`;
 *   atomically claims the token before async I/O, verifies caller ownership,
 *   registers via the shared `completeRegistration` path, archives/clears stale
 *   cache on rebind, and consumes the token (one-shot).
 *
 * CORS: these endpoints are called from the configured Memory Hub origin.
 * The 256-bit one-shot token is the capability credential; no cookies are used.
 */

import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ProxyConfig } from "../types.js";
import type { ConfigProvider } from "../config-runtime.js";
import { getMetadataClient, type MetadataClient } from "../meta/client.js";
import { getSessionStore, type SessionStore } from "../session/store.js";
import {
  completeRegistration,
  fetchTeamsAndAgents,
} from "../session/codebuddy/init.js";
import type { SessionInitState, TeamOption } from "../session/types.js";
import { prewarmFromConfig } from "../injection/index.js";
import {
  claimInitLinkToken,
  completeInitLinkToken,
  invalidateInitLinkTokensForSession,
  releaseInitLinkToken,
  validateInitLinkToken,
  type InitLinkFailureReason,
} from "../session/init-link.js";

type FetchTeamsFn = typeof fetchTeamsAndAgents;
type PrewarmFn = typeof prewarmFromConfig;

interface SubmitBody {
  team_id?: unknown;
  agent_id?: unknown;
  task_id?: unknown;
}

function statusForTokenFailure(reason: InitLinkFailureReason): ContentfulStatusCode {
  switch (reason) {
    case "processing":
      return 409;
    case "expired":
    case "consumed":
      return 410;
    default:
      return 404;
  }
}

function noStoreJson(
  c: Context,
  body: Record<string, unknown>,
  status: ContentfulStatusCode = 200,
): Response {
  c.header("Cache-Control", "no-store");
  return c.json(body, status);
}

export function registerSessionInitLinkRoutes(
  app: Hono,
  source: ProxyConfig | ConfigProvider,
  opts?: {
    fetchTeams?: FetchTeamsFn;
    store?: SessionStore;
    /** Injectable so tests can stub getAgent/getTask without real HTTP. */
    createClient?: (userKey: string, spaceId?: string) => MetadataClient;
    /** Injectable so tests can assert prewarm/clearBefore without storage. */
    prewarm?: PrewarmFn;
    /** Injectable so tests can assert rebind skill-buffer archival. */
    archiveOldBuffer?: (prev: SessionInitState, sessionId: string, config: ProxyConfig) => void;
  },
): void {
  const getConfig: ConfigProvider = typeof source === "function" ? source : () => source;
  const fetchTeams: FetchTeamsFn = opts?.fetchTeams ?? fetchTeamsAndAgents;
  const getStore = () => opts?.store ?? getSessionStore();
  const prewarm: PrewarmFn = opts?.prewarm ?? prewarmFromConfig;
  const createClient = (config: ProxyConfig, userKey: string, spaceId?: string): MetadataClient =>
    opts?.createClient
      ? opts.createClient(userKey, spaceId)
      : getMetadataClient(config.coreSkill, spaceId || config.coreSkill.serviceId, userKey);

  const loadCandidates = async (
    config: ProxyConfig,
    userKey: string,
    userId: string,
    spaceId?: string,
  ) => fetchTeams(userId, config.sessionInit, createClient(config, userKey, spaceId));

  const archiveOldBuffer = (prev: SessionInitState, sessionId: string, config: ProxyConfig): void => {
    if (opts?.archiveOldBuffer) {
      opts.archiveOldBuffer(prev, sessionId, config);
      return;
    }
    if (prev.status !== "initialized" || !prev.sessionInfo || !config.coreSkill?.endpoint) return;
    const si = prev.sessionInfo as unknown as Record<string, string>;
    if (!si.space_id || !si.user_id || !si.team_id || !si.agent_id) return;
    import("../skill/core-client.js")
      .then(({ getCoreSkillClient }) =>
        getCoreSkillClient(config.coreSkill!).forceArchive(
          {
            space_id: si.space_id,
            user_id: si.user_id,
            team_id: si.team_id,
            agent_id: si.agent_id,
            session_id: sessionId,
            task_id: si.task_id || undefined,
            reason: "session-reset",
          },
          { serviceId: si.space_id },
        ),
      )
      .catch((err) => {
        console.warn(
          `[init-link] rebind force-archive failed (best-effort): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  // ── GET: token -> candidate teams/agents/tasks (read-only) ───────────────
  app.get("/v3/session/init-link/:token", async (c) => {
    const v = validateInitLinkToken(c.req.param("token"));
    if (!v.ok) {
      return noStoreJson(c, { error: "invalid_token", reason: v.reason }, statusForTokenFailure(v.reason));
    }
    const config = getConfig();
    try {
      const { teams } = await loadCandidates(
        config,
        v.record.userKey,
        v.record.userId,
        v.record.spaceId,
      );
      return noStoreJson(c, {
        purpose: v.record.purpose,
        agent_source: v.record.agentSource,
        session_id: v.record.sessionId,
        expires_at: new Date(v.record.expiresAt).toISOString(),
        teams,
      });
    } catch (err) {
      console.warn(
        `[init-link] candidate load failed for session=${v.record.compositeKey}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return noStoreJson(c, { error: "candidate_load_failed" }, 502);
    }
  });

  // ── POST: token + choice -> claim, verify, register, consume (one-shot) ──
  app.post("/v3/session/init-link/:token", async (c) => {
    let body: SubmitBody;
    try {
      body = (await c.req.json()) as SubmitBody;
    } catch {
      return noStoreJson(c, { error: "invalid_json" }, 400);
    }
    const agentId = typeof body?.agent_id === "string" ? body.agent_id.trim() : "";
    const teamId = typeof body?.team_id === "string" ? body.team_id.trim() : "";
    const taskId = typeof body?.task_id === "string" ? body.task_id.trim() : "";
    if (!agentId) {
      return noStoreJson(c, { error: "agent_id_required" }, 400);
    }

    // Claim atomically before any async I/O so concurrent submits never fan out.
    const claim = claimInitLinkToken(c.req.param("token"));
    if (!claim.ok) {
      return noStoreJson(c, { error: "invalid_token", reason: claim.reason }, statusForTokenFailure(claim.reason));
    }

    const record = claim.record;
    const config = getConfig();
    const store = getStore();
    let keepClaim = false;

    try {
      let teams: TeamOption[];
      try {
        teams = (await loadCandidates(config, record.userKey, record.userId, record.spaceId)).teams;
      } catch (err) {
        console.warn(
          `[init-link] candidate load failed for session=${record.compositeKey}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        return noStoreJson(c, { error: "candidate_load_failed" }, 502);
      }

      // Ownership checks: chosen agent/team/task must belong to the caller's teams.
      const selectedTeam = teams.find((t) => t.agents.some((a) => a.agent_id === agentId));
      if (!selectedTeam) {
        return noStoreJson(c, { error: "agent_not_in_caller_teams" }, 403);
      }
      if (teamId && selectedTeam.team_id !== teamId) {
        return noStoreJson(c, { error: "agent_not_in_team" }, 403);
      }
      if (taskId && !selectedTeam.tasks.some((t) => t.task_id === taskId)) {
        return noStoreJson(c, { error: "task_not_in_team" }, 403);
      }

      const prevState = store.get(record.compositeKey);
      store.bind(record.compositeKey, {
        userId: record.userId,
        agentSource: record.agentSource,
        sessionId: record.sessionId,
        spaceId: record.spaceId,
      });
      const state: SessionInitState = {
        status: "uninitialized",
        keyId: record.sessionId,
        startedAt: record.createdAt,
        attemptCount: 0,
        userId: record.userId,
        // Prevent SessionStore.set from inheriting a stale resetFlow=true flag.
        resetFlow: false,
      };

      let registration: Awaited<ReturnType<typeof completeRegistration>>;
      try {
        registration = await completeRegistration(
          { agent_id: agentId, task_id: taskId || undefined },
          state,
          teams,
          record.compositeKey,
          record.sessionId,
          record.userId,
          config.sessionInit,
          store,
          [] as Record<string, unknown>[],
          createClient(config, record.userKey, record.spaceId),
          record.userKey,
          record.spaceId,
        );
        if (!registration.sessionInfo || registration.bypassed) {
          throw new Error("session registration did not produce an initialized binding");
        }
      } catch (err) {
        console.warn(
          `[init-link] registration failed for session=${record.compositeKey}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        return noStoreJson(c, { error: "registration_failed" }, 502);
      }

      const completed = completeInitLinkToken(record.token, claim.claimId);
      keepClaim = true;
      if (!completed.ok) {
        console.warn(
          `[init-link] token completion anomaly after binding for session=${record.compositeKey}: ${completed.reason}`,
        );
      }
      // Invalidate any sibling tokens for this session. Keep this token only
      // when it was cleanly marked `consumed` (for 410 replay reporting); if
      // the 60s lease expired mid-registration, delete it too so no zombie
      // `pending` token survives a successful binding.
      invalidateInitLinkTokensForSession(
        record.compositeKey,
        completed.ok ? record.token : undefined,
      );

      if (record.purpose === "rebind" && prevState) {
        archiveOldBuffer(prevState, record.sessionId, config);
      }

      // Warm new agent cache (and on rebind, clear stale cache from the old
      // agent because the next request hits L1 getOrRecover with needsPrewarm=false).
      if (config.injection?.enabled || opts?.prewarm) {
        await prewarm(
          config,
          {
            keyId: record.compositeKey,
            userId: record.userId || "anonymous",
            agentSource: record.agentSource,
            spaceId: record.spaceId ?? "",
            sessionInfo: registration.sessionInfo,
            agentDetail: registration.agentDetail ?? null,
            taskDetail: registration.taskDetail ?? null,
            callerUserKey: record.userKey,
          },
          { clearBefore: record.purpose === "rebind" },
        ).catch((err) => {
          console.warn(
            `[init-link] post-bind prewarm failed (best-effort) for session=${record.compositeKey}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }

      console.log(
        `[init-link] session=${record.compositeKey} registered via web link (${record.purpose}): ` +
          `agent=${agentId} task=${taskId || "-"} team=${selectedTeam.team_id}`,
      );
      return noStoreJson(c, {
        ok: true,
        team_id: selectedTeam.team_id,
        team_name: selectedTeam.team_name,
        agent_id: agentId,
        task_id: taskId || null,
      });
    } finally {
      if (!keepClaim) {
        releaseInitLinkToken(record.token, claim.claimId);
      }
    }
  });
}
