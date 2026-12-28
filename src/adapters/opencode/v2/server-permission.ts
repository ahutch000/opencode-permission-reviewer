// The V2 `permission.evaluate` hook: only an `ask` is reviewed; it is denied
// while the reviewer shuts down or has lost the host event stream, denied and
// audited at the concurrency limit of reviews, and otherwise awaited until its
// review, and the brake's question if it raised one, has ended. The plugin's
// own question is settled first.
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import type { PermissionRequest } from "../../../kernel/permission-request.ts";
import type { ReviewerConfig } from "../../../kernel/reviewer-config.ts";
import type { ReviewAuditRecord } from "../../../modules/audit/models/audit-record.ts";
import { withBrakeForHost } from "../../../modules/config/models/config-emergency-brake.ts";
import { applyLive } from "../../../modules/config/models/live-keys.ts";
import { reviewBudgetMs } from "../../../modules/config/services/config.ts";
import { ReviewAttempt } from "../../../modules/review/services/review-attempt.ts";
import {
  type BrakeFinding,
  brakeFinding,
} from "../../../modules/analysis/brake/brake-finding.ts";
import { reviewConfig, reviewConfigHash } from "./review-config.ts";
import type { AuditScope } from "./server-audit.ts";
import { settleOwnQuestion } from "./server-brake-registry.ts";
import { runReview } from "./server-review-run.ts";
import type { PendingReview, ReviewRun } from "./server-state.ts";
import {
  guardMode,
  isGuardIsolated,
  isGuardUnrestricted,
  notify,
  type ServerRuntime,
} from "./server-status.ts";
import { exactToolInput } from "./server-events.ts";
import { normalizeV2Permission } from "./permission-codec.ts";

const MAX_PENDING_REVIEWS = 32;

/** Denies the evaluation when no review can enforce it; true when denied. */
function refusedUnavailable(
  server: ServerRuntime,
  input: PermissionEvaluation,
): boolean {
  if (!server.disposed && server.eventStreamHealthy) return false;
  input.effect = "deny";
  input.message = server.disposed
    ? "Reviewer is shutting down"
    : "Reviewer host event connection is unavailable";
  return true;
}

function overloadAuditRecord(
  scope: AuditScope,
  input: PermissionEvaluation,
  reviewID: string,
): ReviewAuditRecord {
  return {
    schemaVersion: 3,
    reviewID,
    requestID: reviewID,
    hostGeneration: "v2",
    hostVersion: scope.ctx.app.version,
    generation: scope.generation,
    directory: scope.directory,
    sessionID: input.sessionID,
    nativeAction: input.action,
    permission: input.action,
    outcome: "deny",
    reason: "Reviewer concurrency limit reached",
    timestamp: new Date().toISOString(),
    durationMs: 0,
    application: "evaluation-returned",
    decisionSource: "failure-safe",
  };
}

function refuseOverload(
  server: ServerRuntime,
  input: PermissionEvaluation,
): void {
  const reviewID = randomUUID();
  input.effect = "deny";
  input.message = "Reviewer concurrency limit reached";
  const audit = server.audit;
  if (audit)
    notify(server, () => audit(overloadAuditRecord(server, input, reviewID)));
}

/** The config a review falls back to when building it failed: the startup
 *  config with the live values last published, so a setting tightened since
 *  startup is not lost. A source that cannot report a value leaves the startup
 *  one. Never throws. */
function fallbackConfig(server: ServerRuntime): ReviewerConfig {
  let brake = server.config.emergencyBrake;
  try {
    brake = server.brakeSettings.current();
  } catch {
    // The startup brake settings stand in.
  }
  const base = withBrakeForHost(server.config, brake, server.canAskBrake);
  try {
    const last = server.liveSettings.lastPublished?.();
    return last ? applyLive(base, last) : base;
  } catch {
    return base;
  }
}

/** A failure to read the live settings fails the review safe, on the fallback
 *  config, instead of rejecting the hook. */
function buildReviewConfig(server: ServerRuntime): {
  config: ReviewerConfig;
  setupError?: unknown;
} {
  try {
    return { config: reviewConfig(server) };
  } catch (error) {
    return { config: fallbackConfig(server), setupError: error };
  }
}

function startReview(
  server: ServerRuntime,
  input: PermissionEvaluation,
): Promise<void> {
  const { config, setupError } = buildReviewConfig(server);
  const budget = reviewBudgetMs(config);
  const attempt = new ReviewAttempt(server.generation, budget);
  const pending: PendingReview = { attempt, sessionID: input.sessionID };
  server.requests.set(attempt.id, pending);
  const run: ReviewRun = {
    input,
    attempt,
    budget,
    config,
    configHash: reviewConfigHash(config),
    ...(setupError === undefined ? {} : { setupError }),
  };
  const work = runReview(server, run).finally(() => {
    attempt.close("cancelled");
    server.requests.delete(attempt.id);
  });
  pending.work = work;
  // The review has ended by then: an open question takes no review slot.
  return work.then(() => run.question);
}

const ISOLATED_EXTRA_ROOTS = ["/tmp/opencode"];

/** Fork patch (see ADAPTATIONS.md): mutating GitHub MCP tools always
 *  go through the review pipeline. The host degrades static "ask" rules
 *  for MCP actions to allow, so evaluatePermission forces "ask" for
 *  these actions; the reviewer judges them with the conversation
 *  transcript as intent context. Read-only GitHub tools are untouched
 *  (always allowed), and a static deny always wins over this force. */
const GREY_GITHUB_ACTIONS: ReadonlySet<string> = new Set([
  "github_add_comment_to_pending_review",
  "github_add_issue_comment",
  "github_add_reply_to_pull_request_comment",
  "github_create_branch",
  "github_create_or_update_file",
  "github_create_pull_request",
  "github_create_repository",
  "github_delete_file",
  "github_delete_repository",
  "github_fork_repository",
  "github_issue_write",
  "github_merge_pull_request",
  "github_pull_request_review_write",
  "github_push_files",
  "github_request_copilot_review",
  "github_run_secret_scanning",
  "github_sub_issue_write",
  "github_update_issue_comment",
  "github_update_issue_status",
  "github_update_pull_request",
  "github_update_pull_request_branch",
]);

/** True when the candidate's REAL path (symlinks resolved on the
 *  deepest existing ancestor, remainder re-appended) stays inside one of
 *  the roots (roots themselves realpath'd). Unresolvable -> false. */
function realpathConfined(candidate: string, roots: string[]): boolean {
  let current = candidate;
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(basename(current));
    current = parent;
  }
  let real: string;
  try {
    real = realpathSync(current);
  } catch {
    return false;
  }
  const resolved = resolve(rest.length ? join(real, ...rest) : real);
  return roots.some((root) => {
    let realRoot = root;
    try {
      realRoot = realpathSync(root);
    } catch {
      // Root does not exist (yet): fall back to its lexical form.
    }
    return resolved === realRoot || resolved.startsWith(realRoot + "/");
  });
}

/** Confines resources to the project directory plus the agent scratch
 *  dir, by REAL path (a symlink inside the roots pointing outside does
 *  not pass). Patterns count by their literal prefix before the first
 *  wildcard; a bare "*" confines nothing and is never allowed through. */
function isolatedResourcesConfined(
  resources: ReadonlyArray<string>,
  directory: string,
): boolean {
  if (!Array.isArray(resources)) return false;
  const roots = [directory, ...ISOLATED_EXTRA_ROOTS].map((root) =>
    root.replace(/\/+$/, ""),
  );
  const home = homedir();
  return resources.every((resource) => {
    const candidate = resource.split("*")[0] ?? "";
    if (candidate === "") return false;
    let absolute = candidate;
    if (candidate.startsWith("~/")) absolute = join(home, candidate.slice(2));
    else if (candidate === "~") absolute = home;
    else if (!isAbsolute(candidate)) absolute = join(directory, candidate);
    return realpathConfined(resolve(absolute), roots);
  });
}

/** The pending request of `input`, normalized exactly as a review would
 *  normalize it, without the review's side effects or its size limit.
 *  Undefined when it cannot be built. */
function normalizedRequest(
  server: ServerRuntime,
  input: PermissionEvaluation,
): PermissionRequest | undefined {
  try {
    const exact = exactToolInput(server, input);
    return normalizeV2Permission(
      input,
      {
        reviewID: randomUUID(),
        generation: server.generation,
        directory: server.directory,
        hostVersion: server.ctx.app.version,
      },
      exact,
    ).request;
  } catch {
    return undefined;
  }
}

/** Emergency brake for a session that would bypass review (unrestricted or
 *  isolated). Returns true when it denied `input`. Never throws: a
 *  normalization or brake failure fails closed with a clear deny. Non-shell
 *  requests return no finding naturally. */
function brakeBeforeBypass(
  server: ServerRuntime,
  input: PermissionEvaluation,
): boolean {
  const request = normalizedRequest(server, input);
  if (request === undefined) {
    input.effect = "deny";
    input.message = "Emergency brake could not evaluate the request";
    return true;
  }
  let finding: BrakeFinding | undefined;
  try {
    const { config } = buildReviewConfig(server);
    finding = brakeFinding(request, config.emergencyBrake);
  } catch {
    input.effect = "deny";
    input.message = "Emergency brake check failed";
    return true;
  }
  if (finding !== undefined) {
    input.effect = "deny";
    input.message = finding.reason;
    return true;
  }
  return false;
}

async function evaluatePermission(
  server: ServerRuntime,
  input: PermissionEvaluation,
): Promise<void> {
  // Before the effect check: the brake's own question can arrive as allow.
  if (settleOwnQuestion(server, input)) return;
  // Fork patch (see ADAPTATIONS.md): force grey-zone GitHub MCP actions
  // into the review pipeline (see GREY_GITHUB_ACTIONS). A static deny
  // is never softened; in unrestricted sessions the bypass below still
  // allows, matching unrestricted semantics.
  if (input.effect !== "deny" && GREY_GITHUB_ACTIONS.has(input.action)) {
    input.effect = "ask";
  }
  // Emergency brake before any bypass allowance: unrestricted and isolated
  // sessions allow without review, so the brake must refuse what it refuses
  // there too. Static denies (effect "deny") are not touched here; the flow
  // below leaves them deny with their original message.
  const isBypass =
    guardMode(input.sessionID) === "unrestricted" ||
    guardMode(input.sessionID) === "isolated";
  if (input.effect === "ask" && isBypass && brakeBeforeBypass(server, input))
    return;
  // Fork patch (see ADAPTATIONS.md): an isolated session confines file
  // access to the project directory and /tmp/opencode, and lets shell
  // commands run only through the bwrap wrapper (execute.before hook).
  // Static denies are never overridden.
  if (isGuardIsolated(input.sessionID)) {
    const action = input.action.toLowerCase();
    if (action === "shell") {
      if (input.effect !== "deny") input.effect = "allow";
      return;
    }
    if (
      action === "read" ||
      action === "edit" ||
      action === "external_directory"
    ) {
      if (isolatedResourcesConfined(input.resources, server.directory)) {
        if (input.effect !== "deny") input.effect = "allow";
      } else {
        input.effect = "deny";
        input.message =
          "Isolated mode: access is confined to the project directory and /tmp/opencode";
      }
      return;
    }
  }
  if (input.effect !== "ask") return;
  // Fork patch (see ADAPTATIONS.md): a session the USER marked
  // unrestricted in the GUI is allowed without review. Static config
  // denies never reach here (their effect is "deny", not "ask").
  if (isGuardUnrestricted(input.sessionID)) {
    input.effect = "allow";
    return;
  }
  if (refusedUnavailable(server, input)) return;
  if (server.requests.size >= MAX_PENDING_REVIEWS) {
    refuseOverload(server, input);
    return;
  }
  await startReview(server, input);
}

export async function registerPermissionHook(
  server: ServerRuntime,
): Promise<void> {
  server.registrations.push(
    await server.ctx.permission.hook("evaluate", (input) =>
      evaluatePermission(server, input),
    ),
  );
}
