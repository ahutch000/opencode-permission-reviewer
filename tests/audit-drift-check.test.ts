import { describe, expect, test } from "bun:test"
import { summarizeAuditLines } from "../scripts/audit-drift-check.ts"

const ALLOWED_LIQUID = {
  reviewerModel: "openrouter/liquid/d1.3",
  outcome: "allow",
  decisionSource: "system-one-reviewer",
  timestamp: "2026-12-27T20:59:45.012Z",
}

const ALLOWED_DEEPSEEK = {
  reviewerModel: "openrouter/deepseek/deepseek-chat-v3.1",
  outcome: "allow",
  decisionSource: "llm-reviewer",
  timestamp: "2026-12-27T21:49:46.569Z",
}

function line(record: unknown): string {
  return JSON.stringify(record)
}

describe("summarizeAuditLines", () => {
  test("a clean set of allowed models reports no drift", () => {
    const summary = summarizeAuditLines([
      line(ALLOWED_LIQUID),
      line({ ...ALLOWED_DEEPSEEK, outcome: "deny" }),
    ])

    expect(summary.checked).toBe(2)
    expect(summary.malformed).toBe(0)
    expect(summary.driftCount).toBe(0)
    expect(summary.hasDrift).toBe(false)
    expect(summary.timeRange.first).toBe("2026-12-27T20:59:45.012Z")
    expect(summary.timeRange.last).toBe("2026-12-27T21:49:46.569Z")
  })

  test("unexpected non-empty reviewerModel is flagged as drift", () => {
    const summary = summarizeAuditLines([
      line(ALLOWED_LIQUID),
      line({
        reviewerModel: "openrouter/google/gemini-decision-1",
        outcome: "allow",
        decisionSource: "llm-reviewer",
        timestamp: "2026-12-27T21:01:00.000Z",
      }),
      line({
        reviewerModel: "opencode-go/deepseek-v4-flash",
        outcome: "deny",
        decisionSource: "failure-safe",
        timestamp: "2026-12-27T21:08:00.000Z",
      }),
    ])

    expect(summary.checked).toBe(3)
    expect(summary.driftCount).toBe(2)
    expect(summary.drift.map((entry) => entry.model)).toEqual([
      "openrouter/google/gemini-decision-1",
      "opencode-go/deepseek-v4-flash",
    ])
    expect(summary.drift[0]!.outcome).toBe("allow")
    expect(summary.drift[1]!.outcome).toBe("deny")
    // Drift lines never include reason/evidence/prompt fields.
    for (const entry of summary.drift) {
      expect(Object.keys(entry).sort()).toEqual([
        "line",
        "model",
        "outcome",
        "timestamp",
      ])
    }
  })

  test("escalation path model ids that match the allowed set are not drift", () => {
    const summary = summarizeAuditLines([
      line({
        ...ALLOWED_DEEPSEEK,
        reviewerEscalatedFrom: {
          model: "openrouter/liquid/d1.3",
          reason: "System One decision is uncertain",
          trigger: "jev-uncertain-allow",
        },
      }),
    ])

    expect(summary.checked).toBe(1)
    expect(summary.driftCount).toBe(0)
  })

  test("a nested escalation model outside the allowed set is drift", () => {
    const summary = summarizeAuditLines([
      line({
        reviewerModel: "openrouter/liquid/d1.3",
        reviewerEscalatedFrom: {
          model: "openrouter/google/gemini-decision-1",
          reason: "System One decision is uncertain",
          trigger: "jev-uncertain-allow",
        },
        outcome: "allow",
        decisionSource: "system-one-reviewer",
        timestamp: "2026-12-27T21:01:00.000Z",
      }),
    ])

    expect(summary.checked).toBe(1)
    expect(summary.driftCount).toBe(1)
    expect(summary.drift[0]!.model).toBe("openrouter/google/gemini-decision-1")
    expect(summary.drift[0]!.outcome).toBe("allow")
  })

  test("a nested escalation model in the allowed set is not drift", () => {
    const summary = summarizeAuditLines([
      line({
        reviewerModel: "openrouter/liquid/d1.3",
        reviewerEscalatedFrom: {
          model: "openrouter/liquid/d1.3",
          reason: "System One decision is uncertain",
          trigger: "jev-uncertain-allow",
        },
        outcome: "deny",
        decisionSource: "llm-reviewer",
        timestamp: "2026-12-27T21:10:58.020Z",
      }),
    ])

    expect(summary.checked).toBe(1)
    expect(summary.driftCount).toBe(0)
  })

  test("malformed lines are counted and tolerated, never fatal", () => {
    const summary = summarizeAuditLines([
      line(ALLOWED_LIQUID),
      "{ not valid json",
      "",
      "   ",
      line({
        reviewerModel: "openrouter/nvidia/nemotron-3.5-super-vl:free",
        outcome: "allow",
        decisionSource: "system-one-reviewer",
        timestamp: "2026-12-27T21:03:00.000Z",
      }),
      line([1, 2, 3]),
    ])

    expect(summary.checked).toBe(2)
    expect(summary.malformed).toBe(2)
    expect(summary.driftCount).toBe(1)
    expect(summary.drift[0]!.model).toBe(
      "openrouter/nvidia/nemotron-3.5-super-vl:free",
    )
  })

  test("a missing or empty reviewerModel is not drift", () => {
    const summary = summarizeAuditLines([
      line({
        outcome: "allow",
        decisionSource: "emergency-brake",
        timestamp: "2026-12-27T21:00:01.166Z",
      }),
      line({
        reviewerModel: "",
        outcome: "deny",
        decisionSource: "emergency-brake",
        timestamp: "2026-12-27T21:00:02.000Z",
      }),
    ])

    expect(summary.checked).toBe(2)
    expect(summary.driftCount).toBe(0)
  })
})
