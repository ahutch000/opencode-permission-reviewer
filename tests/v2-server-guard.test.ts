// Fork patch (see ADAPTATIONS.md): the emergency brake must also apply to
// sessions that bypass review (unrestricted / isolated), and guarded modes
// expire back to review after GUARD_MODE_EXPIRY_MS.
import { expect, spyOn, test } from "bun:test";
import { setupWithServices } from "../src/adapters/opencode/v2/server.ts";
import {
  type Context,
  canAskBrake,
} from "../src/adapters/opencode/v2/server-state.ts";
import {
  DEFAULT_EMERGENCY_BRAKE,
  type EmergencyBrakeSettings,
} from "../src/kernel/emergency-brake-settings.ts";
import type { LiveSettings } from "../src/modules/config/models/live-keys.ts";
import { createBrakeSettingsSource } from "../src/modules/config/services/brake-settings-source.ts";
import {
  GUARD_MODE_EXPIRY_MS,
  guardMode,
  isGuardUnrestricted,
  type GuardMode,
} from "../src/adapters/opencode/v2/server-status.ts";
import { decision, systemOneScores } from "./helpers.ts";
import {
  type FixtureOptions,
  fixture,
  type Input,
  type ServerFixture,
} from "./v2-server-fixture.ts";

type GuardEntry = { mode: GuardMode; setAt: number };

function guardMap(): Map<string, GuardEntry> | undefined {
  return (globalThis as {
    __permissionGuardState?: Map<string, GuardEntry>;
  }).__permissionGuardState;
}

function seedGuard(sessionID: string, mode: GuardMode): void {
  guardMap()?.set(sessionID, { mode, setAt: Date.now() });
}

function clearGuard(...sessionIDs: string[]): void {
  const map = guardMap();
  if (map) for (const id of sessionIDs) map.delete(id);
}

const ROOT_REFUSAL =
  "Emergency brake: command contains unmistakable broad system destruction.";
const refusedCommand = (harness: ServerFixture): Input => ({
  ...harness.input(),
  resources: ["rm *"],
  metadata: { command: "rm -rf /" },
});

test("unrestricted session: catastrophic shell command is brake-denied, not allowed", async () => {
  const harness = await fixture();
  try {
    seedGuard("ses_main", "unrestricted");
    const input = refusedCommand(harness);
    await harness.evaluate(input);
    expect(input.effect).toBe("deny");
    expect(input.message).toBe(ROOT_REFUSAL);
    expect(harness.reviews()).toBe(0);
  } finally {
    clearGuard("ses_main");
    await harness.cleanup();
  }
});

test("isolated session: catastrophic shell command is brake-denied, not allowed", async () => {
  const harness = await fixture();
  try {
    seedGuard("ses_main", "isolated");
    const input = refusedCommand(harness);
    await harness.evaluate(input);
    expect(input.effect).toBe("deny");
    expect(input.message).toBe(ROOT_REFUSAL);
    expect(harness.reviews()).toBe(0);
  } finally {
    clearGuard("ses_main");
    await harness.cleanup();
  }
});

test("unrestricted session: benign command is still allowed without review", async () => {
  const harness = await fixture();
  try {
    seedGuard("ses_main", "unrestricted");
    const input = harness.input();
    await harness.evaluate(input);
    expect(input.effect).toBe("allow");
    expect(harness.reviews()).toBe(0);
  } finally {
    clearGuard("ses_main");
    await harness.cleanup();
  }
});

test("guard mode expires to review after GUARD_MODE_EXPIRY_MS and logs it", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const harness = await fixture(); // registers the guard RPC, capturing its logger
  try {
    const expired = "ses_guard_expired";
    const fresh = "ses_guard_fresh";
    const legacy = "ses_guard_legacy";
    try {
      guardMap()?.set(expired, {
        mode: "unrestricted",
        setAt: Date.now() - GUARD_MODE_EXPIRY_MS - 1,
      });
      guardMap()?.set(fresh, { mode: "unrestricted", setAt: Date.now() });
      // Legacy pre-expiry shape: a raw string is treated as just set.
      guardMap()?.set(legacy, "unrestricted" as unknown as GuardEntry);

      expect(guardMode(expired)).toBe("review");
      expect(isGuardUnrestricted(expired)).toBe(false);
      // The expired entry is replaced in place.
      expect(guardMap()?.get(expired)).toMatchObject({ mode: "review" });
      expect(guardMode(fresh)).toBe("unrestricted");
      expect(isGuardUnrestricted(fresh)).toBe(true);
      expect(guardMode(legacy)).toBe("unrestricted");

      const messages = errors.mock.calls.map((c) => String(c[0])).join(" ");
      expect(messages).toContain("guard state expired");
    } finally {
      clearGuard(expired, fresh, legacy);
    }
  } finally {
    errors.mockRestore();
    await harness.cleanup();
  }
});
// Fork patch (see ADAPTATIONS.md): grey-zone GitHub MCP actions are
// forced into the review pipeline even when the host default effect is
// allow; read-only GitHub actions stay allowed without review; a
// static deny always wins over the force.
test("grey GitHub MCP action is forced into review despite allow effect", async () => {
  const harness = await fixture();
  try {
    const input = {
      ...harness.input(),
      action: "github_create_or_update_file",
      effect: "allow" as const,
    };
    await harness.evaluate(input);
    expect(harness.reviews()).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("read-only GitHub MCP action stays allowed without review", async () => {
  const harness = await fixture();
  try {
    const input = {
      ...harness.input(),
      action: "github_search_code",
      effect: "allow" as const,
    };
    await harness.evaluate(input);
    expect(input.effect).toBe("allow");
    expect(harness.reviews()).toBe(0);
  } finally {
    await harness.cleanup();
  }
});

test("static deny wins over the GitHub grey-zone force", async () => {
  const harness = await fixture();
  try {
    const input = {
      ...harness.input(),
      action: "github_delete_repository",
      effect: "deny" as const,
    };
    await harness.evaluate(input);
    expect(input.effect).toBe("deny");
    expect(harness.reviews()).toBe(0);
  } finally {
    await harness.cleanup();
  }
});
