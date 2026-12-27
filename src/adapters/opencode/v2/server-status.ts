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
// Per-session Restricted/Unrestricted mode, toggled only by the user via
// the companion GUI's RPC. In-memory only: the model can never change it,
// and a reload resets every session to Restricted (the safe default).
const guardStateMap = ((globalThis as {
  __permissionGuardState?: Map<string, boolean>;
}).__permissionGuardState ??= new Map<string, boolean>());

const guardStateKey = (sessionID: unknown): string =>
  typeof sessionID === "string" && sessionID !== ""
    ? sessionID.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128)
    : "";

/** True when the user marked this session unrestricted in the GUI. */
export function isGuardUnrestricted(sessionID: string): boolean {
  return guardStateMap.get(guardStateKey(sessionID)) === true;
}

const guardInputString = (input: unknown, field: string): string => {
  const value = (input as Record<string, unknown> | null)?.[field];
  return typeof value === "string" ? value : "";
};

function guardModeHandlers(
  registrationRef: { current?: RpcRegistration<typeof GuardModeRpc> },
): RpcHandlers<typeof GuardModeRpc> {
  return {
    getState: async (input: unknown) => ({
      unrestricted: isGuardUnrestricted(guardInputString(input, "sessionID")),
    }),
    setMode: async (input: unknown) => {
      const unrestricted =
        (input as Record<string, unknown> | null)?.unrestricted === true;
      const key = guardStateKey(guardInputString(input, "sessionID"));
      if (key) {
        guardStateMap.set(key, unrestricted);
        if (guardStateMap.size > 500) {
          const oldest = guardStateMap.keys().next().value;
          if (oldest !== undefined) guardStateMap.delete(oldest);
        }
      }
      await registrationRef.current?.events.emit("modeChanged", {
        sessionID: guardInputString(input, "sessionID"),
        unrestricted,
      });
      return { unrestricted };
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
    const guardRef: { current?: RpcRegistration<typeof GuardModeRpc> } = {};
    const guardRpc = await state.ctx.rpc.register(
      GuardModeRpc,
      guardModeHandlers(guardRef),
    );
    guardRef.current = guardRpc;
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
