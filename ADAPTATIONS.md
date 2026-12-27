# Fork adaptations

This checkout is a fork of `@noppu-labs/opencode-permission-reviewer`
(upstream: https://github.com/noppu-labs/opencode-permission-reviewer,
MIT AND Apache-2.0 — upstream LICENSE files are kept intact). It adds the
Permission Guard extras the upstream does not ship:

1. **GUI Restricted/Unrestricted toggle (server side).** A second RPC
   protocol, `GuardModeRpc` (id `permission-guard`, methods
   `getState`/`setMode`, event `modeChanged`) is registered next to the
   reviewer's own status RPC. Per-session mode lives in memory only
   (`globalThis.__permissionGuardState`): the user flips it via the
   companion GUI plugin's pill / `/guard` command / composer `+` menu item;
   the model can never change it, and a reload resets every session to
   Restricted. In `evaluatePermission`, an unrestricted session is allowed
   without review (static config denies still win — they never reach the
   hook as `ask`).

2. **OpenRouter no-retention routing.** System One requests to an
   `openrouter.ai` base URL get `provider: { data_collection: "deny" }`
   injected into the JSON body (best-effort; non-JSON bodies pass through).

Everything else — reviewer, evidence building, escalation modes, audit,
emergency brake, TUI — is upstream code.
