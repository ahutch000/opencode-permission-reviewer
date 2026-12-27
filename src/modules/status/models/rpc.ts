/** Portable, read-only protocol. No UI message can approve a permission. */
export const ReviewerRpc = {
  id: "opencode-permission-reviewer",
  methods: {
    identity: {
      input: { type: "object", additionalProperties: false },
      output: { type: "string" },
    },
    status: {
      input: { type: "object", additionalProperties: false },
      output: { type: "object" },
    },
    snapshot: {
      input: { type: "object", additionalProperties: false },
      output: { type: "object" },
    },
  },
  events: { "review.updated": { schema: { type: "object" } } },
} as const;

/** Fork patch (see ADAPTATIONS.md): protocol for the companion GUI's
 *  per-session Restricted/Unrestricted toggle. */
export const GuardModeRpc = {
  id: "permission-guard",
  methods: {
    getState: {
      input: { type: "object" },
      output: { type: "object" },
    },
    setMode: {
      input: { type: "object" },
      output: { type: "object" },
    },
  },
  events: { modeChanged: { schema: { type: "object" } } },
} as const;
