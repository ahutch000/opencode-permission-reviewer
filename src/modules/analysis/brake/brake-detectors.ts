// The detectors the brake's rules run on one reading of a command, and which of their findings stay refused when a rule is set to ask.

import type { BrakeRule } from "../../../kernel/emergency-brake-settings.ts";
import type { Redirection } from "../capability/models/capability-types.ts";
import type { ShellToken } from "../shell/shell-token.ts";
import type { AnalyzedSegment } from "./brake-analyzed-segments.ts";
import { commandName, splitArguments } from "./brake-arguments.ts";
import {
  isBlockDeviceTarget,
  redirectionWritesBlockDevice,
  redirectTargetsBlockDevice,
} from "./brake-block-device.ts";
import type { AskedRules, BrakeChecks } from "./brake-checks.ts";
import { commandDestroysDevice } from "./brake-device-tools.ts";
import { deletesNamedFilesOnly } from "./brake-find-by-name.ts";
import { isRootFind } from "./brake-find-root.ts";
import { mayUploadKey } from "./brake-key-upload.ts";
import { commandExportsSecret } from "./brake-network-export.ts";
import { keysInText, namesPrivateKey } from "./brake-private-key.ts";
import { definesCommand } from "./brake-request-scan.ts";
import {
  isRootRm,
  isSelfProtectionDestruction,
  isXargsRmDestruction,
} from "./brake-root-rm.ts";
import {
  isProtectedHomeTarget,
  targetsHome,
  targetsHomeSubtree,
} from "./brake-root-target.ts";
import { plainlyRun } from "./brake-trusted-hosts.ts";

interface JudgedReading {
  text: string;
  analyzed: AnalyzedSegment[];
  checks: BrakeChecks;
}

type Judge = (reading: JudgedReading) => boolean;

interface Detector {
  rule: BrakeRule;
  fires: Judge;
  /** Whether the reading holds something that stays refused when the rule is set to ask. */
  bars: Judge;
}

/** In the order they are checked; the first rule that refuses gives the reason. */
const DETECTORS: readonly Detector[] = [
  {
    rule: "systemDestruction",
    fires: isRmRootDestruction,
    bars: isRmRootDestruction,
  },
  {
    rule: "systemDestruction",
    fires: isFindRootDestruction,
    bars: isBroadFindRootDestruction,
  },
  {
    rule: "deviceDestruction",
    fires: isDeviceDestruction,
    bars: (): boolean => false,
  },
  { rule: "systemDestruction", fires: isForkBomb, bars: isForkBomb },
  {
    rule: "credentialExport",
    fires: isObviousSecretExport,
    bars: ({ analyzed, checks }: JudgedReading): boolean =>
      namesPrivateKey(analyzed, checks.refusedPart?.textKeys ?? 0) ||
      mayUploadKey(analyzed),
  },
  // System tamper: patterns a sysadmin legitimately runs, but that are
  // destructive enough to require evidence and a reviewer's decision. They are
  // never barred: under `ask` they escalate; under `on` (unrestricted /
  // isolated via `withoutAsk`) they refuse like any other finding.
  { rule: "systemDestruction", fires: isSystemTamperAsk, bars: () => false },
  // Self-protection and true catastrophes: always refused, even under `ask`.
  {
    rule: "systemDestruction",
    fires: isXargsRmDestructionReading,
    bars: isXargsRmDestructionReading,
  },
  {
    rule: "systemDestruction",
    fires: isSelfProtectionDestructionReading,
    bars: isSelfProtectionDestructionReading,
  },
  {
    rule: "systemDestruction",
    fires: isMassKillDestruction,
    bars: isMassKillDestruction,
  },
  {
    rule: "systemDestruction",
    fires: isSystemHaltDestruction,
    bars: isSystemHaltDestruction,
  },
  // Device administration tools on real block devices: always refused, even
  // under `ask`. The generic `isDeviceDestruction` detector (mkfs, dd onto a
  // single device, tee/cp to a device) stays ask-able; these wildcard and
  // partition-table tools are not.
  {
    rule: "deviceDestruction",
    fires: isDeviceWildcardDeny,
    bars: isDeviceWildcardDeny,
  },
  { rule: "deviceDestruction", fires: isFdiskDeny, bars: isFdiskDeny },
  { rule: "deviceDestruction", fires: isLvmDeny, bars: isLvmDeny },
  {
    rule: "deviceDestruction",
    fires: isCryptsetupDeny,
    bars: isCryptsetupDeny,
  },
];

/** Operators run together. barByForm keeps rules from asking about them. */
const JOINED_OPERATORS = /[<>][&|]{2}/;
/** Where curl and wget look for their configuration. */
const CONFIG_PLACE =
  /(?<!\w)(?:HOME|CURL_HOME|XDG_CONFIG_HOME|WGETRC|SYSTEM_WGETRC)=/;

/** The first rule in force that refuses the reading. A rule set to ask only
 *  notes what it finds in `checks`, and refuses once it is also barred. */
export function judgeReading(reading: JudgedReading): BrakeRule | undefined {
  const { rules, refusedPart } = reading.checks;
  if (refusedPart)
    for (const { segment } of reading.analyzed)
      for (const { value } of segment.tokens)
        barByForm(value, refusedPart.barred);
  return DETECTORS.find((detector) => {
    if (!rules.has(detector.rule)) return false;
    return refusedPart?.rules.has(detector.rule)
      ? noteAskedFinding(detector, reading, refusedPart)
      : detector.fires(reading);
  })?.rule;
}

function noteAskedFinding(
  { rule, fires, bars }: Detector,
  reading: JudgedReading,
  { found, barred }: AskedRules,
): boolean {
  if (bars(reading)) barred.add(rule);
  if (fires(reading)) found.add(rule);
  return found.has(rule) && barred.has(rule);
}

/** Notes the rules the text of a whole request bars from asking. */
export function barByText(text: string, asked: AskedRules): void {
  barByForm(text, asked.barred);
  asked.textKeys = keysInText(text);
  if (CONFIG_PLACE.test(text)) asked.barred.add("credentialExport");
}

/** Asked for the text and for each word, which a reading may give another text.
 *  A definition can change what find is. */
function barByForm(text: string, barred: Set<BrakeRule>): void {
  const joined = JOINED_OPERATORS.test(text);
  if (joined) barred.add("credentialExport");
  if (joined || definesCommand(text)) barred.add("systemDestruction");
}

function isRmRootDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) => effective.some(isRootRm));
}

function isFindRootDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ finds }) => finds.some(isRootFind));
}

/** Whether one of the finds that delete from the root is not limited to files
 *  of a narrow name. */
function isBroadFindRootDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some((segment) =>
    segment.finds.some(
      (find) => isRootFind(find) && !deletesNamedFilesOnly(find, segment),
    ),
  );
}

function isDeviceDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some(
    ({ segment, effective, redirections, segmentRedirections }) =>
      redirectTargetsBlockDevice(segment.tokens) ||
      segmentRedirections.some(redirectionWritesBlockDevice) ||
      effective.some((command, commandIndex) =>
        commandDestroysDevice(command, redirections[commandIndex] ?? []),
      ),
  );
}

/** Read in the text, quoted or not. Block-device formatting and overwrite and
 *  rm and find destruction are left to the lexer-based detectors, so that
 *  `echo "mkfs …"` and other non-executable mentions do not trip the brake. */
function isForkBomb({ text }: JudgedReading): boolean {
  return /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(text);
}

/** A segment whose wrappers do more than run the next word trusts no host. */
function isObviousSecretExport({ analyzed, checks }: JudgedReading): boolean {
  return analyzed.some(({ effective, redirections, heads }) => {
    const segmentChecks = plainlyRun(heads)
      ? checks
      : { ...checks, trustedHosts: [], cutTransfers: false };
    return effective.some((command, commandIndex) =>
      commandExportsSecret(
        command,
        redirections[commandIndex] ?? [],
        segmentChecks,
      ),
    );
  });
}

/** System directories whose files are not development territory: overwriting
 *  them is system tampering, reviewed case by case. */
const SYSTEM_DIRS = ["/etc", "/boot", "/usr", "/bin", "/sbin"];

function isSystemDir(value: string): boolean {
  return SYSTEM_DIRS.some(
    (dir) => value === dir || value.startsWith(`${dir}/`),
  );
}

/** Write redirections: `>`, `>>`, `>|`, `&>`, `&>>`, `<>` and `>&` to a file
 *  (an `&>`/`>&` whose target is a file descriptor number never names a path). */
function redirectWritesTo(
  redirections: readonly Redirection[],
  test: (target: string) => boolean,
): boolean {
  return redirections.some((redirection) => {
    const operator = redirection.operator.replace(/^\d+/, "");
    return (
      (">>|&<>".includes(operator) ||
        operator === ">" ||
        operator === "&>" ||
        operator === ">&") &&
      test(redirection.target)
    );
  });
}

/** tee/cp/mv/install with an in-place or destructive write flag is not
 *  relevant here; these tools always write their file operands. */
function isCopyTool(base: string): boolean {
  return base === "tee" || base === "cp" || base === "mv" || base === "install";
}

function hasInPlaceFlag(command: readonly ShellToken[]): boolean {
  return command.some(({ value }) => {
    const lowered = value.toLowerCase();
    return (
      lowered === "-i" ||
      lowered === "--in-place" ||
      lowered.startsWith("-i") ||
      lowered.startsWith("--in-place")
    );
  });
}

/** `-R`/`--recursive` or a short cluster containing `r`/`R`. */
function hasRecursiveFlag(command: readonly ShellToken[]): boolean {
  return command.some(({ value }) => {
    if (value === "-R" || value === "--recursive") return true;
    if (value.startsWith("-") && !value.startsWith("--"))
      return /[rR]/.test(value.slice(1));
    return false;
  });
}

/** `git clean -f*d*x` (force, recurse, ignored) in any flag order. */
function cleanHasFdx(flags: readonly ShellToken[]): boolean {
  const values = flags.map(({ value }) => value.toLowerCase());
  const clusters = values
    .filter((value) => value.startsWith("-") && !value.startsWith("--"))
    .map((value) => value.slice(1))
    .join("");
  const force = values.includes("--force") || clusters.includes("f");
  const dirs =
    values.includes("-d") ||
    values.includes("--recursive") ||
    clusters.includes("d");
  const ignored = values.includes("--ignored") || clusters.includes("x");
  return force && dirs && ignored;
}

function isGitCleanRoot(command: readonly ShellToken[]): boolean {
  const args = command.slice(1);
  const cleanAt = args.findIndex(
    ({ value }) => value.toLowerCase() === "clean",
  );
  if (cleanAt < 0) return false;
  const others = args.filter((_, index) => index !== cleanAt);
  const flags = others.filter(({ value }) => value.startsWith("-"));
  if (!cleanHasFdx(flags)) return false;
  return splitArguments(command).operands.some(
    (operand) => operand.value === "/" || targetsHome(operand),
  );
}

/** Extraction into `/` or `~`, or a command whose text holds `../` traversal
 *  (archive members can not be inspected, so the command line is the signal). */
function isUnsafeExtraction(
  text: string,
  command: readonly ShellToken[],
): boolean {
  if (/\.\.\//.test(text)) return true;
  return command
    .slice(1)
    .some(
      ({ value }) =>
        value === "/" ||
        value === "~" ||
        /^(?:--directory=|-C|-d)(?:\/|~)$/.test(value),
    );
}

function isSystemctlTamper(command: readonly ShellToken[]): boolean {
  const verb = command.slice(1).at(0)?.value?.toLowerCase();
  return verb === "mask" || verb === "stop" || verb === "disable";
}

function isSystemHaltVerb(command: readonly ShellToken[]): boolean {
  const verb = command.slice(1).at(0)?.value?.toLowerCase();
  return verb === "halt" || verb === "poweroff" || verb === "reboot";
}

function killSignalsAll(values: readonly string[]): boolean {
  const hasSignal9 = values.some(
    (value) =>
      value === "-9" ||
      value === "-KILL" ||
      (value.startsWith("-") &&
        !value.startsWith("--") &&
        /[9]/.test(value.slice(1).toLowerCase())),
  );
  const targetsAll = values.some(
    (value) => value === "-1" || value === "1" || value === ".",
  );
  return hasSignal9 && targetsAll;
}

/** System tamper: overwriting system files/dirs, recursive permission changes
 *  on system dirs, destructive root-scoped git clean, unsafe archive
 *  extraction, in-place edits of system files, home-subtree removals, and
 *  service masking/stopping. Escalates (`ask`) instead of refusing outright. */
function isSystemTamperAsk({ text, analyzed }: JudgedReading): boolean {
  return analyzed.some(
    ({ segmentRedirections: segmentRedirs, effective, redirections }) =>
      // A redirect-only segment (`> /etc/passwd`) carries no effective command.
      redirectWritesTo(segmentRedirs, (target) => isSystemDir(target)) ||
      effective.some((command, commandIndex) =>
        isSystemTamperCommand(command, redirections[commandIndex] ?? [], text),
      ),
  );
}

function isSystemTamperCommand(
  command: readonly ShellToken[],
  segmentRedirections: readonly Redirection[],
  text: string,
): boolean {
  const base = commandName(command)?.toLowerCase();
  const operands = splitArguments(command).operands;
  if (base === undefined) return false;
  return (
    overwritesSystemDir(base, operands) ||
    isInPlaceSystemEdit(command, operands) ||
    truncatesSystemDir(base, operands) ||
    recursiveSystemPerms(base, command, operands) ||
    isGitCleanRootCommand(base, command) ||
    isUnsafeArchiveCommand(base, command, text) ||
    isSystemctlTamperCommand(base, command) ||
    isHomeSubtreeRm(base, command, operands) ||
    redirectWritesTo(segmentRedirections, (target) => isSystemDir(target))
  );
}

function operandsTargetSystemDirs(operands: readonly ShellToken[]): boolean {
  return operands.some((t) => isSystemDir(t.value));
}

function overwritesSystemDir(
  base: string,
  operands: readonly ShellToken[],
): boolean {
  return isCopyTool(base) && operandsTargetSystemDirs(operands);
}

function isInPlaceSystemEdit(
  command: readonly ShellToken[],
  operands: readonly ShellToken[],
): boolean {
  const base = commandName(command)?.toLowerCase();
  return (
    (base === "sed" || base === "perl") &&
    hasInPlaceFlag(command) &&
    operandsTargetSystemDirs(operands)
  );
}

function truncatesSystemDir(
  base: string,
  operands: readonly ShellToken[],
): boolean {
  return base === "truncate" && operandsTargetSystemDirs(operands);
}

function recursiveSystemPerms(
  base: string,
  command: readonly ShellToken[],
  operands: readonly ShellToken[],
): boolean {
  return (
    (base === "chmod" || base === "chown" || base === "setfacl") &&
    hasRecursiveFlag(command) &&
    operandsTargetSystemDirs(operands)
  );
}

function isGitCleanRootCommand(
  base: string,
  command: readonly ShellToken[],
): boolean {
  return base === "git" && isGitCleanRoot(command);
}

function isUnsafeArchiveCommand(
  base: string,
  command: readonly ShellToken[],
  text: string,
): boolean {
  return (
    (base === "tar" || base === "unzip" || base === "bsdtar") &&
    isUnsafeExtraction(text, command)
  );
}

function isSystemctlTamperCommand(
  base: string,
  command: readonly ShellToken[],
): boolean {
  return base === "systemctl" && isSystemctlTamper(command);
}

function isHomeSubtreeRm(
  base: string,
  command: readonly ShellToken[],
  operands: readonly ShellToken[],
): boolean {
  return (
    base === "rm" &&
    hasRecursiveFlag(command) &&
    operands.some(targetsHomeSubtree)
  );
}

/** `xargs rm -rf /` (or `~` / `$HOME`): xargs is not itself rm, so the root-rm
 *  detector never sees it; peel the `rm` word and reuse that logic. */
function isXargsRmDestructionReading({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => isXargsRmDestruction(command)),
  );
}

/** Self-protection and home destruction: rm/shred/cp/mv/install/tee touching
 *  `~/.ssh`, `~/.gnupg` or `~/.config/opencode`, `history -c`, and redirects
 *  truncating those locations. Always refused. */
function isSelfProtectionDestructionReading({
  analyzed,
}: JudgedReading): boolean {
  return analyzed.some(
    ({ segmentRedirections, effective, redirections }) =>
      redirectWritesTo(segmentRedirections, isProtectedHomeTarget) ||
      effective.some(
        (command, commandIndex) =>
          isSelfProtectionDestruction(command) ||
          redirectWritesTo(
            redirections[commandIndex] ?? [],
            isProtectedHomeTarget,
          ),
      ),
  );
}

/** `kill -9 -1`, `kill -9 1`, `kill -9 .`: mass process kill. */
function isMassKillDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => {
      if (commandName(command)?.toLowerCase() !== "kill") return false;
      return killSignalsAll(command.slice(1).map(({ value }) => value));
    }),
  );
}

/** `systemctl halt|poweroff|reboot`: brings the machine down. */
function isSystemHaltDestruction({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => {
      if (commandName(command)?.toLowerCase() !== "systemctl") return false;
      return isSystemHaltVerb(command);
    }),
  );
}

const WILD_DEVICE = /^\/dev\/\*+$/;

function isDeviceWildcardTarget(value: string): boolean {
  return WILD_DEVICE.test(value);
}

/** `dd of=/dev/*` / `/dev/**`, or any write redirection onto every device
 *  under `/dev`: never legitimate, always refused. */
function isDeviceWildcardDeny({ analyzed }: JudgedReading): boolean {
  return analyzed.some(
    ({ segmentRedirections, effective, redirections }) =>
      redirectWritesTo(segmentRedirections, isDeviceWildcardTarget) ||
      effective.some((command, commandIndex) => {
        const base = commandName(command)?.toLowerCase();
        if (base === "dd") {
          return command.slice(1).some(({ value }) => {
            const match = /^of=(.*)$/.exec(value);
            return match !== null && isDeviceWildcardTarget(match[1] ?? "");
          });
        }
        return redirectWritesTo(
          redirections[commandIndex] ?? [],
          isDeviceWildcardTarget,
        );
      }),
  );
}

/** `fdisk` on a block device, except the read-only `-l` listing. */
function isFdiskDeny({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => {
      if (commandName(command)?.toLowerCase() !== "fdisk") return false;
      const args = command.slice(1);
      if (args.some(({ value }) => value === "-l")) return false;
      return args.some(({ value }) => isBlockDeviceTarget(value));
    }),
  );
}

/** LVM tools (`pvcreate`, `pvremove`, `vgremove`, `lvremove`, `lvs`) aimed at
 *  a block device. `lvs` without a device operand just lists and passes. */
const LVM_TOOLS = new Set([
  "pvcreate",
  "pvremove",
  "vgremove",
  "lvremove",
  "lvs",
]);

function isLvmDeny({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => {
      const base = commandName(command)?.toLowerCase();
      if (base === undefined || !LVM_TOOLS.has(base)) return false;
      return command.slice(1).some(({ value }) => isBlockDeviceTarget(value));
    }),
  );
}

/** `cryptsetup erase|luksErase|decrypt|open` on a block device destroys
 *  access to its data. */
function isCryptsetupDeny({ analyzed }: JudgedReading): boolean {
  return analyzed.some(({ effective }) =>
    effective.some((command) => {
      if (commandName(command)?.toLowerCase() !== "cryptsetup") return false;
      const args = command.slice(1);
      const hasDestructive = args.some(({ value }) => {
        const sub = value.toLowerCase();
        return (
          sub === "erase" ||
          sub === "lukserase" ||
          sub === "decrypt" ||
          sub === "open"
        );
      });
      const hasDevice = args.some(({ value }) => isBlockDeviceTarget(value));
      return hasDestructive && hasDevice;
    }),
  );
}
