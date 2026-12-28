import type { ShellToken } from "../shell/shell-token.ts";
import { commandName, splitArguments } from "./brake-arguments.ts";
import { hasRmFlags } from "./brake-rm-flags.ts";
import {
  isLiveRootGlob,
  isProtectedHomePath,
  resolvesToRoot,
  targetsHome,
} from "./brake-root-target.ts";

export function isRootRm(command: ShellToken[]): boolean {
  if (commandName(command) !== "rm") return false;
  const flags = hasRmFlags(command);
  if (!flags.recursive) return false;
  const rootProtectionOff = flags.force || flags.noPreserveRoot;
  return splitArguments(command).operands.some(
    (operand) =>
      isLiveRootGlob(operand) ||
      (rootProtectionOff &&
        (resolvesToRoot(operand.value) || targetsHome(operand))),
  );
}

/** `xargs rm -rf /` (or `~` / `$HOME`): `xargs` is not the destructive
 *  executable itself, so `isRootRm` never sees it. Peel the `rm` word out of
 *  xargs's arguments and reuse the root-rm logic on what follows. */
export function isXargsRmDestruction(command: readonly ShellToken[]): boolean {
  if (commandName(command) !== "xargs") return false;
  const args = command.slice(1);
  const rmAt = args.findIndex((token) => token.value.toLowerCase() === "rm");
  if (rmAt < 0) return false;
  const sub = [args[rmAt], ...args.slice(rmAt + 1)];
  return (
    isRootRm(sub as ShellToken[]) ||
    isSelfProtectionDestruction(sub as ShellToken[])
  );
}

/** Self-protection: rm/shred tearing up the reviewer's own credential and
 *  config locations (`~/.ssh`, `~/.gnupg`, `~/.config/opencode`), and
 *  `history -c` wiping the shell's own history. Always refused. */
export function isSelfProtectionDestruction(
  command: readonly ShellToken[],
): boolean {
  const base = commandName(command)?.toLowerCase();
  const operands = splitArguments(command).operands;
  if (base === "rm" || base === "shred") {
    return operands.some(isProtectedHomePath);
  }
  if (base === "tee" || base === "cp" || base === "mv" || base === "install") {
    return operands.some(isProtectedHomePath);
  }
  if (base === "history") {
    return command.some((token, index) => index > 0 && token.value === "-c");
  }
  return false;
}
