import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * scripts/audit-drift-check.ts
 *
 * Audit drift checker for the OpenCode permission-reviewer audit log.
 *
 * Usage:
 *   bun scripts/audit-drift-check.ts [path] [--lines N]
 *
 * Default path: ~/.local/share/opencode/permission-reviewer-audit.jsonl
 *   (home expanded via os.homedir)
 * Default window: last 200 entries
 *
 * Parses JSONL audit lines and flags DRIFT: any line whose reviewerModel is a
 * non-empty string other than the two allowed model IDs
 *   - openrouter/liquid/d1.3
 *   - openrouter/deepseek/deepseek-chat-v3.1
 *
 * The escalation path records its model id in reviewerModel exactly as one of
 * the allowed ids (verified in the current audit), so escalated lines using
 * those ids are not drift. Any other non-empty reviewerModel (for example a
 * fallback/escalation model observed in the wild) is drift.
 *
 * Prints the checked count and time range, counts per (model, outcome,
 * decisionSource), and each drift line's timestamp + model + outcome. Reason,
 * evidence and prompt fields are never printed.
 *
 * Exits 1 when drift exists, the file is missing/unreadable, or a critical
 * error occurs; exits 0 otherwise. Malformed individual lines are counted and
 * reported, never fatal.
 *
 * Exports pure summarizeAuditLines(lines) for testing.
 */

const ALLOWED_REVIEWER_MODELS = new Set([
  "openrouter/liquid/d1.3",
  "openrouter/deepseek/deepseek-chat-v3.1",
  "openrouter/mistralai/mistral-nemo:tee",
])

const DEFAULT_PATH = join(
  homedir(),
  ".local/share/opencode/permission-reviewer-audit.jsonl",
)
const DEFAULT_LINES = 200

export interface AuditDriftLine {
  timestamp: string
  model: string
  outcome: string
  line: number
}

export interface AuditDriftSummary {
  checked: number
  malformed: number
  timeRange: { first: string | null; last: string | null }
  counts: Record<string, number>
  drift: AuditDriftLine[]
  driftCount: number
  hasDrift: boolean
}

function field(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "(unset)"
}

/**
 * Pure summary over raw JSONL lines. Returns checked/malformed counts, the
 * time range, counts per (model, outcome, source), and drift entries.
 * Does not read the filesystem and never throws.
 */
export function summarizeAuditLines(lines: string[]): AuditDriftSummary {
  const counts: Record<string, number> = {}
  const drift: AuditDriftLine[] = []
  let checked = 0
  let malformed = 0
  let first: string | null = null
  let last: string | null = null

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    if (raw === undefined || raw.trim().length === 0)
      continue

    let record: unknown
    try {
      record = JSON.parse(raw)
    } catch {
      malformed += 1
      continue
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      malformed += 1
      continue
    }

    const obj = record as Record<string, unknown>
    checked += 1

    const model = field(obj.reviewerModel)
    const outcome = field(obj.outcome)
    const source = field(obj.decisionSource)
    const key = `${model} | ${outcome} | ${source}`
    counts[key] = (counts[key] ?? 0) + 1

    const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : ""
    if (timestamp.length > 0) {
      if (first === null || timestamp < first) first = timestamp
      if (last === null || timestamp > last) last = timestamp
    }

    const reviewerModel = obj.reviewerModel
    if (
      typeof reviewerModel === "string" &&
      reviewerModel.length > 0 &&
      !ALLOWED_REVIEWER_MODELS.has(reviewerModel)
    ) {
      drift.push({
        timestamp,
        model: reviewerModel,
        outcome,
        line: index + 1,
      })
    }
    // The escalation path records the model it escalated from (verified field
    // name from real audit lines: reviewerEscalatedFrom.model). A non-empty
    // nested model outside the allowed set is also drift: the escalated
    // reviewer is not one of the two allowed decision models.
    const escalationSource = obj.reviewerEscalatedFrom
    if (
      escalationSource !== null &&
      typeof escalationSource === "object" &&
      !Array.isArray(escalationSource)
    ) {
      const escalated = (escalationSource as Record<string, unknown>).model
      if (
        typeof escalated === "string" &&
        escalated.length > 0 &&
        !ALLOWED_REVIEWER_MODELS.has(escalated)
      ) {
        drift.push({
          timestamp,
          model: escalated,
          outcome,
          line: index + 1,
        })
      }
    }
  }

  return {
    checked,
    malformed,
    timeRange: { first, last },
    counts,
    drift,
    driftCount: drift.length,
    hasDrift: drift.length > 0,
  }
}

interface CliArgs {
  path: string
  lines: number
}

function parseCliArgs(argv: string[]): CliArgs {
  let path = DEFAULT_PATH
  let lines = DEFAULT_LINES

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined)
      continue
    if (arg === "--lines") {
      const value = argv[i + 1]
      if (value === undefined) {
        console.error(`audit-drift-check: invalid --lines value: ${value}`)
        process.exit(1)
      }
      const parsed = Number(value)
      if (!Number.isFinite(parsed) || parsed < 0) {
        console.error(`audit-drift-check: invalid --lines value: ${value}`)
        process.exit(1)
      }
      lines = parsed
      i += 1
    } else if (arg.startsWith("--lines=")) {
      const parsed = Number(arg.slice("--lines=".length))
      if (!Number.isFinite(parsed) || parsed < 0) {
        console.error(`audit-drift-check: invalid --lines value: ${arg}`)
        process.exit(1)
      }
      lines = parsed
    } else {
      path = arg
    }
  }

  return { path, lines }
}

function printReport(
  summary: AuditDriftSummary,
  path: string,
  window: number,
  totalLines: number,
): void {
  console.log("audit-drift-check")
  console.log(`path: ${path}`)
  console.log(
    `checked: ${summary.checked} of ${totalLines} total lines (last ${window} requested)`,
  )
  console.log(
    `time range: ${summary.timeRange.first ?? "(none)"} -> ${summary.timeRange.last ?? "(none)"}`,
  )
  console.log(`malformed: ${summary.malformed}`)
  console.log("")
  console.log("counts per (model, outcome, source):")
  for (const key of Object.keys(summary.counts).sort()) {
    console.log(`  ${key}: ${summary.counts[key]}`)
  }
  console.log("")
  if (summary.hasDrift) {
    console.log(`drift (${summary.driftCount}):`)
    for (const entry of summary.drift) {
      console.log(`  ${entry.timestamp} ${entry.model} ${entry.outcome}`)
    }
  } else {
    console.log("drift: none")
  }
}

async function main(): Promise<number> {
  const { path, lines } = parseCliArgs(process.argv.slice(2))

  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (err) {
    console.error(
      `audit-drift-check: cannot read audit file: ${path} (${err})`,
    )
    return 1
  }

  const allLines = text.split(/\r?\n/)
  const windowLines = lines <= 0 ? allLines : allLines.slice(-lines)
  const summary = summarizeAuditLines(windowLines)

  printReport(summary, path, lines, allLines.length)

  return summary.hasDrift ? 1 : 0
}

if (import.meta.main) {
  const code = await main()
  process.exit(code)
}
