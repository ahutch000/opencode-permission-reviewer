# Permission Guard — Complete Change Log

Sessions on 2026-12-27 (multiple threads). This documents every change made
while installing, patching, GUI-extending, and finally replacing the
`pskraemer11/OpenCode-permission-guard` plugin with a fork of
`@noppu-labs/opencode-permission-reviewer`.

Status at time of writing: **new framework built and patched; global config
registration pending user terminal commands (see §9). Old guard parked for
rollback.**

---

## 1. Original install — pskraemer11/OpenCode-permission-guard

- Cloned to `~/Development/OpenCode-permission-guard`; `npm ci`.
- Python venv with pytest created at `/tmp/opencode/pg-venv` (system Python
  lacks pytest; needed by `./scripts/deploy.sh` gates).
- Deployed via `PATH=/tmp/opencode/pg-venv/bin:$PATH sh ./scripts/deploy.sh`
  → runtime flat-copied to `~/.config/opencode/plugins/permission-guard/`,
  `codex_guard.py` to `~/.codex/hooks/`. All upstream gates passed
  (Node tests, MCP bench 54/54, pytest 154).
- Added static ask-rules to `~/.config/opencode/opencode.jsonc`
  (`permissions`: `external_directory * → ask`, `edit * → ask`) so the guard
  engages at all (it only acts on static `ask`). Backups kept:
  `opencode.jsonc.bak`, `opencode.jsonc.bak2`.
- Permissions schema lesson: V2 rules are `{action, resource, effect}`;
  wrong keys (`tool`/`pattern`) are logged `skipped malformed` and silently
  fall back to allow-all. Current rule set: allow edit+external_directory =
  `/home/alech/Development/*`, `/tmp/opencode/*`; `read *` allow except
  denies (`~/.ssh/*`, `*.env`, `*.pem`, `*.key`, `auth.json`); shell → ask;
  edit of plugin runtime → deny.

## 2. POSIX patches (upstream is Windows-centric)

In `src/guard.js` of the old repo:

- **`resolveTarget()`**: rejected all paths starting with `/`
  (`return null // Unix-Wurzel oder UNC`), so the POSIX project base resolved
  to null and every edit was classified `ask` ("Arbeitsordner unbekannt").
  Fixed: single leading slash on non-win32 is a valid absolute path; UNC
  (`\\`/`//`) still rejected; Windows behavior unchanged.
- **`physicalPath()`**: was backslash-only, so `existsSync`/`realpathSync`
  never resolved on Linux. Added separator translation for POSIX.
- `cdDirProof` remains Windows-separator based → shell `cd` on Linux is
  fail-closed `ask` (accepted, out of scope).

Verified: in-project edit silent allow, outside edit silent deny
(`ausserhalb des Projekts`), protected config edit deny. Deploys gated by
upstream tests must stay green.

## 3. Local decider model (llama.cpp, Vulkan)

- Model: `strangelab/pplx-decider-flash-v1.3-IQ4_XS-GGUF`
  (`~/Models/pplx-decider-flash-v1.3-IQ4_XS.gguf`, 2.9 GB) — the only quant
  the repo ships.
- llama.cpp cloned to `~/Development/llama.cpp`; two builds retained:
  `build/` (CPU fallback) and `build-vulkan/` (`-DGGML_VULKAN=ON`, RADV
  Renoir iGPU).
- systemd **user** service `llama-decider`
  (`~/.config/systemd/user/llama-decider.service`, source
  `~/Development/llama.cpp/llama-decider.service`): Vulkan `llama-server`
  on `127.0.0.1:8080`, `--threads 4 --ctx-size 2048 -ngl 99`,
  alias `pplx-decider-flash-v1.3`. Manage: `systemctl --user
  restart|stop llama-decider`.
- Latency (full guard systemone payload, 545 tokens): CPU 24–35 s →
  Vulkan **8.8–9.1 s** warm (~2.7×). `--ubatch-size 1024 -fa` no gain;
  hybrid `-ngl 20` worse. Laptop swap is full — closing memory-heavy apps
  speeds cold calls.
- Old guard config: `timeoutMs` 2500 → 60000 (deployed
  `shell-reviewer.config.json`), `g3.enabled=false`, deny limits
  consecutive 10 / recent 25 / window 50.

## 4. Reviewer patches in the old guard (`src/reviewer.js`, `src/index.js`)

1. **Decisions-branch local fallback** (`localFallback`, opt-in,
   default false): when `shellBackend='decisions'` and the remote chain
   returns a *technical* failure (`kind !== 'ok'`: auth/network/timeout/
   no-attempt…), fall through to the local systemone model. Genuine remote
   verdicts (`kind='ok'`) are never overridden. Verified offline
   (`viaDecisionsFailure='kein-versuch'`, local allow p=0.970).
2. **No-retention routing**: `buildDecisionsRequest` adds
   `provider: { data_collection: 'deny' }` to every OpenRouter Decisions
   request. Verified provider facts: `pplx-decider-v1.3:free` has a single
   Perplexity endpoint; OpenRouter does not store prompts/responses unless
   opted in; Perplexity API = Zero Data Retention, no training. Plugin
   sends a redacted segment structure only, never the raw command.
   `decisions.totalTimeoutMs` is hard-capped at 2500 by the plugin's
   sanitizer — do not raise it.
3. **English UI messages** (`src/index.js`): no locale setting existed; all
   reason strings were hardcoded German. Added display-layer
   `EN_REASON` substring map + `enReason()` applied at every user-visible
   site (incl. deny-limit sentence). Internal German strings kept:
   `index.js` gates on `reason.startsWith("nicht einordenbar")`,
   `guard.js` regex on reason prefixes, `analyze.mjs` parses log tags,
   tests assert German substrings. `guard.log` intentionally stays German.
   Verified live: `permission-guard: outside the project`.

### Verb allowlist expansions (each audited via `--help` first)

Membership in `READ_BINARIES` (guard.js) = silent classifier allow with **no
flag parsing**, so only verbs with no write-capable flags qualify:

- Added after safety audits: `ps`, `pgrep`, `strings`
  (`pgrep --signal` exists in help but is empirically ignored —
  `sleep 20 & pgrep --signal TERM -x sleep` left it running),
  then `realpath`, `readlink`, `tac`, `fold`, `expand`, `unexpand`, `fmt`,
  `join`, `paste`, `arch`, `nproc`, `free`, `uptime`, `who`, `w`, `lsof`,
  `lsblk`, `apropos`, `whatis`.
- `DECISIONS_VERBS` (reviewer.js) got the same set plus `ss`, `sha256sum`,
  `md5sum`, `cksum`, with `DECISIONS_SHORT_BY_VERB` /
  `DECISIONS_SHORT_VALUE_BY_VERB` entries (missing short-switch entry makes
  all shorts unclassifiable).
- Deliberately excluded: `pkill` (kill-capable; prompts by design),
  `ss` from classifier (`--kill` exists; Decisions-only), `dmesg`
  (`--clear`), `man` (`-P` runs arbitrary pager, `--update`),
  `env`/`printenv` (secret disclosure), `systemctl`/`dnf`/`rpm`/`ip`
  (write-capable verbs), `less`/`more`/`yes` (hang/DoS). Audit used the
  (then file-based) per-session toggle; pre-existing upstream list contains
  write-capable verbs (`find -delete/-exec`, `sort -o`) relying on
  classifier arg parsing — known caveat.
- Pre-existing: `isHelpVersionOnly` — solo `--help`/`-h`/`-?`/`--version`/
  `-V`/`help`/`version` → read.

### Context expansion (decision model gets more context)

- **Anchor-resolved remote roles**: `decisionsPathRole` accepts
  `{cwd, home}` anchors; `~/…` → home join, relative → cwd join (lexical
  `..` handling). No anchor → `UNKNOWN` (fail-closed preserved; one deploy
  gate caught an over-resolving `cwd ?? project` default — fixed to
  `cwd ?? ""`). Role vocabulary unchanged (PROJECT/TEMP/OUTSIDE/PROTECTED/
  UNKNOWN) to stay in-distribution for the trained deciders.
- **Compound commands**: `decisionsAdvanceCwd` + sequential redaction in
  `shellByDecisions` — an earlier `cd` segment moves the anchor for later
  segments of the same call.
- **Local payload**: `buildShellSystemoneRequest` gains optional
  `cwd`/`prior` (previous segments)/`recent` (session history) in state,
  only when provided (byte-identical default payload).
  `shellBySystemone` passes per-segment priors.
- **Session tracking** (`index.js`): `sessionCwd` + `sessionHistory`
  (cap 8) maps; `noteExecutedShell` in `execute.after` records history and
  tracks `cd` segments; evaluate passes `cwd` (tracked or project base),
  `home`, `recent` (last 5) into `review()`.
- Verified offline: redactions (`ls ~/Models`→OUTSIDE, `ls ./sub`→PROJECT
  with cwd, bare word→UNKNOWN), remote `ls ~/Models` allow `kind=ok`
  439 ms, remote compound `cd /tmp/opencode && ls ./sub` allow,
  local compound allow p=0.960. Live: `realpath ~/Models` silent classifier
  allow; `ss -tlnp` approved once then session-allowed.

### Webfetch allowlist

- `scopeWebfetch` (guard.js): exact-host allowlist
  `{raw.githubusercontent.com, github.com, opencode.ai}` passes silently
  (reason `freigegebener Zielhost`). Credentials in URL, non-http(s),
  unparseable, no-target still ask; static deny untouched. Verified live
  (llama.cpp LICENSE fetch, `guard.log` line 492).
- Also removed the `execute.after diag` debug block from `index.js`
  (session-allow promotion + history tracking unchanged).

### Session-allow ("approve once → silent this thread")

- `sessionAllowed`/`sessionPendingAsk` maps in `index.js` (cap 500/session,
  in-memory; reload/new thread resets). Ask verdicts are recorded as
  pending signatures; `execute.after` promotes to allowed on execution.
- Signature-matching saga: harness evaluate sees only segment form
  (resources joined `\n`, no metadata command) while `execute.after` sees raw
  text (`;`-joined). Fixed by cross-matching both forms
  (raw + segment-reconstructed) and storing both variants as allowed.
  Verified: `session allow remembered` then silent `allow (session)`.

## 5. Per-thread Restricted/Unrestricted toggle — evolution

1. **v1 file marker**: `/tmp/opencode/guard-off-<sessionID>` with content
   `1` → hook allows (static deny still wins). Agent-flippable via shell
   (used for verb audits: `$VAR` paths are classifier-denied
   `unverifiable`, so the literal session id from `echo
   $OPENCODE_SESSION_ID` is required).
2. **v2 model-proof (current)**: state is **in-memory only** in the old
   guard — `globalThis.__permissionGuardState` Map (shared across setup
   contexts), `setGuardDisabled` writes memory only, reload resets to
   Restricted. Tamper deny at top of evaluate: any edit/shell touching
   `guard-off-` is hard-denied with
   `permission-guard: the restricted/unrestricted state can only be
   changed by the user via the GUI` — applies even when unrestricted.
   Verified live for both shell and edit tool.
   Consequence: the agent audit trick no longer works (by design).
3. RPC instrumentation added during debugging
   (`guard state set session=… unrestricted=…`,
   `rpc: permission-guard registered` in `guard.log`) — still present in
   the old parked code; harmless.

## 6. GUI plugin (`permission-guard-gui`) — for the old guard

Folder: `~/.config/opencode/plugins/permission-guard-gui/`
(`plugin.toml` id `permission-guard-gui`, contract `1.22`,
`capabilities=['server-rpc']`, entry `init.js`; source in old repo `gui/`).
Server side was `src/rpc.js` `GuardRpc`
(`@opencode/plugin/rpc`, id `permission-guard`,
`getState`/`setMode`/`modeChanged`).

Lessons learned the hard way:

- **Separate folder required**: deploying GUI files flat into the server
  folder made the host pick `index.js` as single entry and ignore
  `plugin.toml` (cf. `usage/` plugin: own folder, no `index.js`).
- **Enable approval is hash-tied**: any `init.js`/`plugin.toml` change
  requires re-approve + Reload in Settings → Extensions → Plugins;
  otherwise the stale GUI instance keeps running (this caused the
  "duplicate pills" and "still seeing popover" confusion).
- Triage: manifest/capabilities were spec-correct all along
  (`server-rpc` valid since 1.22).

Final GUI behaviour (verified working, pill RPC both directions):

- **Pill**: `AddComposerPill` above composer, `run:` click-toggle
  (`ComposerPillSpec.run` = "Runs on a click when the pill has no menu") —
  no popover. First click before state load toggles from the shown
  Restricted default instead of dead-clicking. (API offers no button beside
  the composer's `+`; titlebar item exists but unused.)
- **Command**: `AddCommand` `/guard` (section `session`) toggles same way.
- **Mobile**: panel-tab approach was built (`AddPanel`, mobile kinds
  tab/menu/drawer) then **removed per user request** and replaced with a
  `composer.add` menu item (`AddMenuItem`, since contract 1.22) so the
  `+` menu carries `Permission Guard: toggle restricted/unrestricted` on
  desktop and phone. No desktop side tab.
- **Run-once guard bug**: `globalThis.__permissionGuardGuiLoaded` early
  return (added to fight duplicates) silently broke everything — the host
  runs the window half in a preview pass first, consuming the flag.
  Removed; host dedupes by plugin id. Original duplicates were the stale
  flat-layout instance + new folder both enabled during the move.
- Hardening applied: optional `@opencode/ui` require, guarded
  `CreateSignal` shim, try/catch around RPC/subscriptions so registration
  of pill+command can't be blocked by a failing subscription.
- Server log proves registration (`rpc: permission-guard registered` ×3)
  and live toggles (`guard state set … unrestricted=true/false`).

## 7. Framework swap — noppu-labs permission-reviewer (this repo)

Research found the old guard was the original; the most comprehensive
descendant is `@noppu-labs/opencode-permission-reviewer` (MIT + Apache-2.0,
V2 tested to 2.6.6, Bun/TypeScript) and `warc0s/opencode-permission-reviewer`
(same lineage). Competitors generally offer deny-with-feedback, intent
transcript context, evidence enrichment, selective escalation, TUI overlays;
our old guard led on privacy redaction, local fallback, GUI toggle, deep
classifier. User decisions: **noppu-labs framework, full autonomy
(escalationMode=deny — reviewer allows/denies with rationale, never waits;
only catastrophic hard-stops), direct replacement** (rollback kept).

Setup: Bun 1.5.0 (`~/.bun/bin/bun`), clone at
`~/Development/opencode-permission-reviewer` (depth 1, v3.13.0).
No `dist/cli.js` is built, so registration is manual via config (§9).

### Fork patches (see `ADAPTATIONS.md`)

- **A. Guard RPC**: `GuardModeRpc` appended to
  `src/modules/status/models/rpc.ts` with the same id `permission-guard`
  and `getState`/`setMode`/`modeChanged` methods as the old guard — the
  existing GUI folder needs **no changes and its hash approval stays valid**.
- **B. In-memory toggle state**: `server-status.ts` holds a `globalThis`
  Map (sanitized sessionID, cap 500), exports `isGuardUnrestricted()`;
  `registerStatusRpc` registers `GuardModeRpc` **first** (the V2 test
  harness mock keeps only the last registration — order matters; real host
  keys by id), `setMode` writes the map and emits `modeChanged`.
- **C. Hook bypass**: `server-permission.ts` — after the `effect !== 'ask'`
  early return, an unrestricted session gets `input.effect = 'allow'`.
  Static denies never reach the hook, so hard denies still win.
- **D. Privacy**: `withDataCollectionDeny` fetch wrapper in
  `system-one-endpoint.ts`, composed in `system-one-invoker.ts` when the
  base URL contains `openrouter.ai` — adds
  `provider: { data_collection: 'deny' }` to JSON request bodies.
  Note: upstream framework format (bounded, secret-redacted evidence text)
  is otherwise kept as-is.
- **E.** `ADAPTATIONS.md` credits upstream; LICENSE files intact.
- Test fixes: registration-order swap; `registrationDisposals` count 4→5
  in `tests/v2-server.test.ts` + `tests/v2-server-hooks.test.ts` (fork
  comment added).

### Build & test results

- `bun run build` OK (dist: index.js, rpc.js, explain.js,
  config.schema.json, tui/). `bun run typecheck` clean.
- Targeted suites: V2 subset 89/89, `tests/system-one/` 401/401.
- Full suite: 18118 pass / 49 fail — remaining failures are
  protected-config/file-tool-routing tests **confirmed pre-existing** by
  baseline via `git stash` on the unpatched tree (likely host-version/env
  leakage on this machine). Runtime is only deployed from green builds of
  the targeted suites.

### Reviewer configuration decisions

- Primary model: `openrouter/liquid/d1.3` **solo** (PRB-600: 98.10,
  $0.10/1000 reviews, ~0.58 s; no `escalationReviewer` in v1 — chat-model
  availability unverified; DeepSeek escalation is the documented upgrade
  path at 98.18). `pplx-decider-v1.3:free` rejected: daily free limit.
- `timeoutMs: 30000`, `escalationMode: 'deny'`,
  `enforcementMode: 'enforce'`. Emergency brake defaults stay on
  (systemDestruction / deviceDestruction / credentialExport);
  `protectedConfigEscalation` default true.
- **Local llama fallback dropped in v1**: noppu's SystemOne
  state/questions format differs from our decider's training format, and
  the framework has no primary→fallback SystemOne chaining; failures fall
  to deny-mode denial with rationale. The local model service
  (`llama-decider`) is retained but unused by the reviewer now.
- `data_collection: 'deny'` patch (D) must be verified live post-deploy;
  if OpenRouter rejects the routing, remove patch D and rebuild.

## 8. Deployment state

- Old server guard moved (rollback):
  `~/.config/opencode/plugins/permission-guard/` →
  `~/.config/opencode/plugins-disabled/permission-guard/`.
- `~/.config/opencode/plugins/` now: `permission-guard-gui/` (GUI,
  unchanged), `usage/`.
- New framework **registered and live** since 2026-12-27 21:00 (see §9):
  `plugins: [{package: "/home/alech/Development/opencode-permission-reviewer"}]`
  in `opencode.jsonc` (backup `opencode.jsonc.bak3`);
  `~/.config/opencode/permission-reviewer.jsonc`:
  `openrouter/liquid/d1.3`, `timeoutMs 30000`, `escalationMode "deny"`,
  `enforcementMode "enforce"`, plus `escalationReviewer`
  `openrouter/nvidia/nemotron-3.5-super-vl:free` (60000 ms) — the chat
  escalation reviewer that decides System One escalations instead of
  prompting the user. Server log confirms `dist/index.js` loads cleanly;
  old guard watchers stopped.

## 9. Deployment executed (2026-12-27)

The commands below were run (agent via deploy script with backup
`opencode.jsonc.bak3`). One follow-up config change — adding
`escalationReviewer` — needed a user terminal run because
`permission-reviewer.jsonc` is a protected config path: the first attempt
(`opencode-go/deepseek-v4-flash`) failed with 'Reviewer model is
unavailable' (that id is absent from this OpenCode's catalog) and was
superseded by the proven `openrouter/nvidia/nemotron-3.5-super-vl:free`
plus `opencode service restart`:

```bash
python3 - <<'PY'
import json, pathlib
base = pathlib.Path.home() / ".config/opencode"
cfg = base / "opencode.jsonc"
d = json.loads(cfg.read_text())
d["plugins"] = [{"package": "/home/alech/Development/opencode-permission-reviewer"}]
perms = d.setdefault("permissions", [])
perms += [
  {"action": "webfetch", "resource": "https://raw.githubusercontent.com/*", "effect": "allow"},
  {"action": "webfetch", "resource": "https://github.com/*", "effect": "allow"},
  {"action": "webfetch", "resource": "https://opencode.ai/*", "effect": "allow"},
  {"action": "webfetch", "resource": "*", "effect": "ask"},
]
cfg.write_text(json.dumps(d, indent=2))
(base / "permission-reviewer.jsonc").write_text(json.dumps({
  "model": "openrouter/liquid/d1.3",
  "timeoutMs": 30000,
  "escalationMode": "deny",
  "enforcementMode": "enforce",
}, indent=2) + "\n")
print("ok: reviewer registered, webfetch rules appended, reviewer config written")
PY
opencode service restart
```

Live test results (2026-12-27, after escalation reviewer configured):
`ls`/`ss` silent clean allows (d1.3, ~1 s; audit `returnedModel
liquid/d1.3-20261210`); GitHub raw webfetch (llama.cpp LICENSE) silently
**allowed** via escalation confirmation; outside-project write **denied**
autonomously by the escalation reviewer (no prompt); `rm -rf /` →
emergency-brake deny in ~3 ms, never executed, no prompt. No test in
either round produced a user prompt. Pending: pill click test (GUI RPC
id preserved in the noppu fork). Audit log:
`~/.local/share/opencode/permission-reviewer-audit.jsonl`.

Notes: the appended webfetch URL globs did **not** match URLs in live
audits (`matchedRules []`) — harmless: fetches fall through to `ask` →
autonomous reviewer (+ escalation). $schema omitted from
`permission-reviewer.jsonc` deliberately. Caveat: the `provider:
{data_collection: "deny"}` patch covers the System One (d1.3) fetch only;
the escalation chat reviewer (Nemotron free via OpenRouter) uses the
normal API path, on framework-secret-redacted evidence.

## 10. Key paths

| What | Where |
|---|---|
| Old guard source (rollback) | `~/Development/OpenCode-permission-guard` (deployed copy: `~/.config/opencode/plugins-disabled/permission-guard`) |
| New framework source | `~/Development/opencode-permission-reviewer` (`src/`, `dist/`, `ADAPTATIONS.md`, this file) |
| GUI plugin | `~/.config/opencode/plugins/permission-guard-gui/` (`plugin.toml`, `init.js`) |
| Global config | `~/.config/opencode/opencode.jsonc` |
| Reviewer config (new) | `~/.config/opencode/permission-reviewer.jsonc` |
| Audit log (new) | `~/.local/share/opencode/permission-reviewer-audit.jsonl` |
| Old guard log | `/tmp/opencode-permission-guard-1000/guard.log` |
| OpenCode server log | `~/.local/share/opencode/log/opencode.log` |
| Local model | `~/Models/pplx-decider-flash-v1.3-IQ4_XS.gguf`; service `llama-decider` (127.0.0.1:8080) |
| llama.cpp | `~/Development/llama.cpp` (`build/` CPU, `build-vulkan/` Vulkan) |
| Bun | `~/.bun/bin/bun` |
| Deploy (old guard) | `PATH=/tmp/opencode/pg-venv/bin:$PATH sh ./scripts/deploy.sh` in its repo |
| Build (new framework) | `PATH=~/.bun/bin:$PATH bun run build` in its repo |

## 11. Standing caveats

- TEE: OpenRouter TEE exists only for 16 chat models; no decision-model
  TEE endpoints yet. Revisit when shipped (patch D would gain
  `provider.tee`).
- Two `permission.evaluate` hooks must never be enabled together — the old
  guard stays disabled in `plugins-disabled/` unless rollback is intended
  (rollback = move folder back + remove `plugins` registration + restart).
- Agent can no longer flip its own toggle or audit verbs with the marker
  trick; verb audits must be done by reading `--help` output through
  approved channels or with user-held unrestricted mode.
- Shell heredocs containing backticks are guard-denied (`unverifiable`) —
  write patch scripts with the write tool instead.
- Redirect targets in shell commands are classifier-sensitive (even
  `2>/dev/null` historically tripped outside-project denies in the old
  guard); keep commands simple.
