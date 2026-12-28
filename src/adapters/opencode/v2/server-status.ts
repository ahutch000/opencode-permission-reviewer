// The reviewer RPC the TUI reads: the server's identity, status and review
// snapshot, the bounded UI status publication behind `review.updated`, and
// the bounded queue that carries statuses and audit records after a hook.
import type {
  RpcHandlers,
  RpcRegistration,
} from "@opencode/plugin/promise/rpc";
import { panelSettingsOf } from "../../../modules/config/services/panel-settings.ts";
import {
  GuardModeRpc,
  ReviewerRpc,
} from "../../../modules/status/models/rpc.ts";
import {
  namedReviewer,
  type ReviewUiStatus,
} from "../../../modules/status/models/ui-protocol.ts";
import { withTimeout } from "../../../utils/with-timeout.ts";
import { reviewConfig, reviewConfigHash } from "./review-config.ts";
import type { ServerState } from "./server-state.ts";

/** The server state once its reviewer RPC is registered. */
export type ServerRuntime = ServerState & {
  readonly rpc: RpcRegistration<typeof ReviewerRpc>;
};

function capabilities(systemOneReviewer: boolean): {
  structuredTool: boolean;
  text: boolean;
  retention: boolean;
  nativeJsonSchema: boolean;
} {
  return systemOneReviewer
    ? {
        structuredTool: false,
        text: false,
        retention: false,
        nativeJsonSchema: false,
      }
    : {
        structuredTool: true,
        text: true,
        retention: true,
        nativeJsonSchema: false,
      };
}

function statusHandlers(state: ServerState): RpcHandlers<typeof ReviewerRpc> {
  const { config, systemOneReviewer } = state;
  return {
    identity: async () => state.identity,
    status: async () => {
      const live = reviewConfig(state);
      const reviewer = namedReviewer({
        ...live,
        variant: systemOneReviewer ? "system-one" : config.variant,
      });
      return {
        host: "v2",
        hostVersion: state.ctx.app.version,
        generation: state.generation,
        directory: state.directory,
        adapter: "permission.evaluate",
        backend: systemOneReviewer ? "system-one" : "v2-isolated-session",
        active: !state.disposed,
        pending: state.requests.size,
        revision: state.revision,
        outputFormat: systemOneReviewer ? "system_one" : config.outputFormat,
        model: reviewer.model,
        // OpenCode rejects a reply that holds undefined.
        ...(config.escalationReviewer === undefined
          ? {}
          : { escalationReviewerModel: config.escalationReviewer.model }),
        variant: reviewer.variant,
        configDegraded: live.configDegraded ?? [],
        configWarnings: live.configWarnings ?? [],
        emergencyBrake: live.emergencyBrake,
        brakeAsk: state.canAskBrake,
        settings: panelSettingsOf(live),
        effectiveConfigHash: reviewConfigHash(live),
        connection: state.connectionState,
        eventConnection: state.eventStreamHealthy ? "connected" : "unavailable",
        capabilities: capabilities(systemOneReviewer),
      };
    },
    snapshot: async () => ({
      generation: state.generation,
      revision: state.revision,
      directory: state.directory,
      reviews: [...state.statuses.values()],
    }),
  };
}

// --- Permission Guard fork patch (see ADAPTATIONS.md) ---
// Per-session review/unrestricted/isolated mode, toggled only by the user via
// the companion GUI's RPC. In-memory only: the model can never change it,
// and a reload resets every session to review (the safe default).
export type GuardMode = "review" | "unrestricted" | "isolated";

/** A session that stays unrestricted or isolated without being re-confirmed
 *  expires back to review (the safe default) after this. */
export const GUARD_MODE_EXPIRY_MS = 30 * 60 * 1000;

interface GuardStateEntry {
  mode: GuardMode;
  setAt: number;
}

const guardStateMap = ((globalThis as {
  __permissionGuardState?: Map<string, GuardStateEntry>;
}).__permissionGuardState ??= new Map<string, GuardStateEntry>());

/** Filled by `registerStatusRpc`: the guard RPC's event stream, so `guardMode`
 *  can announce expiry even though it is a plain module function. */
let guardEvents:
  | RpcRegistration<typeof GuardModeRpc>["events"]
  | undefined;
/** Filled by `registerStatusRpc`: the server logger used for the expiry line. */
let guardLog: ((message: string, details?: unknown) => void) | undefined;

/** Proactive expiry sweep: expires stale non-review guard entries so a
 *  session never stays unrestricted/isolated past GUARD_MODE_EXPIRY_MS even
 *  if guardMode is never called for it. A globalThis-guarded singleton
 *  interval (60s, unref'd) is started once across all registrations and is
 *  never stacked. */
let guardSweep: ReturnType<typeof setInterval> | undefined;

function startGuardSweep(): void {
  if (guardSweep !== undefined) return;
  guardSweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of guardStateMap.entries()) {
      if (entry === undefined || entry.mode === "review") continue;
      if (now - entry.setAt > GUARD_MODE_EXPIRY_MS) {
        expireGuardEntry(key, key, now);
      }
    }
  }, 60_000);
  guardSweep.unref?.();
}

const guardStateKey = (sessionID: unknown): string =>
  typeof sessionID === "string" && sessionID !== ""
    ? sessionID.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128)
    : "";

function expireGuardEntry(
  key: string,
  sessionID: string,
  now: number,
): void {
  guardStateMap.set(key, { mode: "review", setAt: now });
  try {
    if (guardEvents !== undefined)
      void guardEvents
        .emit("modeChanged", {
          sessionID,
          mode: "review",
          unrestricted: false,
          expired: true,
        })
        .catch(() => undefined);
  } catch {
    // The expiry notice is best-effort: a dead GUI must not refuse a session.
  }
  guardLog?.("guard state expired", { sessionID });
}

/** The session mode the user picked in the GUI (default: review). An
 *  unrestricted or isolated entry older than GUARD_MODE_EXPIRY_MS expires to
 *  review and announces it through the guard RPC. A raw string entry (legacy
 *  shape, pre-expiry reloads) is treated as just set. */
export function guardMode(sessionID: string): GuardMode {
  const key = guardStateKey(sessionID);
  const entry = guardStateMap.get(key);
  if (entry === undefined) return "review";
  // Legacy pre-expiry shape: a raw string is treated as just set and
  // converted in place so it can expire like any other entry.
  if (typeof entry === "string") {
    const mode = entry;
    guardStateMap.set(key, { mode, setAt: Date.now() });
    return mode;
  }
  // Legacy non-object entries (boolean, number, etc.) are unknown: review.
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return "review";
  }
  const now = Date.now();
  if (entry.mode !== "review" && now - entry.setAt > GUARD_MODE_EXPIRY_MS) {
    expireGuardEntry(key, sessionID, now);
    return "review";
  }
  return entry.mode;
}

/** True when the user marked this session unrestricted in the GUI. */
export function isGuardUnrestricted(sessionID: string): boolean {
  return guardMode(sessionID) === "unrestricted";
}

/** True when the user marked this session isolated (bwrap) in the GUI. */
export function isGuardIsolated(sessionID: string): boolean {
  return guardMode(sessionID) === "isolated";
}

const isGuardMode = (value: unknown): value is GuardMode =>
  value === "review" || value === "unrestricted" || value === "isolated";

const guardInputString = (input: unknown, field: string): string => {
  const value = (input as Record<string, unknown> | null)?.[field];
  return typeof value === "string" ? value : "";
};

function guardModeHandlers(): RpcHandlers<typeof GuardModeRpc> {
  return {
    getState: async (input: unknown) => {
      // Answering reconciles the GUI: expiry is applied before replying.
      const mode = guardMode(guardInputString(input, "sessionID"));
      return { mode, unrestricted: mode === "unrestricted" };
    },
    setMode: async (input: unknown) => {
      const record = input as Record<string, unknown> | null;
      const mode: GuardMode = isGuardMode(record?.mode)
        ? record.mode
        : record?.unrestricted === true
          ? "unrestricted"
          : "review";
      const key = guardStateKey(guardInputString(input, "sessionID"));
      if (!key) return { mode: "review" as GuardMode, unrestricted: false };
      // Only refresh setAt (and re-announce) when the mode actually changes;
      // re-asserting the same mode keeps its existing timestamp.
      const existing = guardStateMap.get(key);
      const changed = existing === undefined || existing.mode !== mode;
      if (changed) {
        guardStateMap.set(key, { mode, setAt: Date.now() });
        if (guardStateMap.size > 500) {
          const oldest = guardStateMap.keys().next().value;
          if (oldest !== undefined) guardStateMap.delete(oldest);
        }
        try {
          await guardEvents?.emit("modeChanged", {
            sessionID: guardInputString(input, "sessionID"),
            mode,
            unrestricted: mode === "unrestricted",
          });
        } catch {
          // The mode notice is best-effort.
        }
      }
      return { mode, unrestricted: mode === "unrestricted" };
    },
  };
}

export async function registerStatusRpc(
  state: ServerState,
): Promise<ServerRuntime> {
  // Fork patch: companion-GUI mode toggle endpoint (see ADAPTATIONS.md).
  // Registered first: the host keys registrations by protocol id, and the
  // reviewer's own RPC below must remain the primary registration.
  try {
    const guardRpc = await state.ctx.rpc.register(
      GuardModeRpc,
      guardModeHandlers(),
    );
    guardEvents = guardRpc.events;
    guardLog = state.log;
    startGuardSweep();
    state.registrations.push(guardRpc);
  } catch (error) {
    state.log("permission-guard RPC registration failed", String(error));
  }
  const rpc = await state.ctx.rpc.register(ReviewerRpc, statusHandlers(state));
  state.registrations.push(rpc);
  return Object.assign(state, { rpc });
}

export async function publishStatus(
  server: ServerRuntime,
  status: ReviewUiStatus,
): Promise<void> {
  server.statuses.set(status.requestID, status);
  if (server.statuses.size > 256) {
    const removable = [...server.statuses.keys()].find(
      (id) => !server.requests.has(id),
    );
    if (removable) server.statuses.delete(removable);
  }
  server.revision++;
  await withTimeout(
    server.rpc.events.emit("review.updated", {
      generation: server.generation,
      revision: server.revision,
      directory: server.directory,
      status,
    }),
    1000,
  ).catch((error) => {
    if (server.liveSettings.current().debug)
      server.log("UI event publication failed", String(error));
  });
}

/** Queues presentation or audit work that must never delay a hook; past
 *  256 pending operations new ones are dropped and logged. */
export function notify(
  state: Pick<ServerState, "notifications" | "log">,
  operation: () => Promise<unknown>,
): void {
  if (state.notifications.size >= 256) {
    state.log("Review notification capacity exhausted; notification omitted");
    return;
  }
  const pending = Promise.resolve()
    .then(operation)
    .catch((error) => state.log("Review notification failed", String(error)))
    .finally(() => state.notifications.delete(pending));
  state.notifications.add(pending);
}
