import { elementAt } from "../../../utils/element-at.ts";
import { type ShellToken, tokenCharIsQuoted } from "../shell/shell-token.ts";

/** Whether a command operand names the filesystem root, literally or as a
 *  live glob over its entries. */
export function targetsRoot(token: ShellToken): boolean {
  return resolvesToRoot(token.value) || isLiveRootGlob(token);
}

/**
 * A literal target resolves to the filesystem root `/` after dropping trailing
 * `.`, `..`, and empty components. We do NOT touch variables, globs, command
 * substitutions, or backslash escapes (the lexer already produced the shell
 * value): those stay non-literal and out of the brake's remit, so `rm -rf '\/'`
 * is left untouched (it is a file literally named `\`-slash, not root).
 */
export function resolvesToRoot(rawTarget: string): boolean {
  if (!rawTarget.startsWith("/")) return false;
  return componentsReachRoot(rawTarget.split("/"));
}

/**
 * A live glob that expands to every entry of the filesystem root (`/*`,
 * `//**`): the shell expands it before rm runs, so `rm -rf /*` destroys
 * the system exactly like `rm -rf /`. The star is only an operator while its
 * characters sit in an UNQUOTED span: `"/"*` still globs (only the slash is
 * quoted), while `'/*'` or `/\*` name a literal file and stay with the
 * reviewer. Trailing `*` and `**` both count: without globstar, `**`
 * behaves like `*` at the root level. Trailing slashes after the star only
 * limit the matches to directories, so they do not change the target.
 */
export function isLiveRootGlob(token: ShellToken): boolean {
  if (!token.value.startsWith("/")) return false;
  const components = token.value.split("/");
  let end = components.length;
  while (end > 1 && elementAt(components, end - 1, "components") === "")
    end -= 1;
  const star = elementAt(components, end - 1, "components");
  if (!/^\*+$/.test(star)) return false;
  const trailingSlashes = components.length - end;
  if (
    tokenCharIsQuoted(token, token.value.length - trailingSlashes - star.length)
  )
    return false;
  return componentsReachRoot(components.slice(0, end - 1));
}

/** Whether absolute-path components lead back to `/` once empty and `.`
 *  components are dropped and each `..` removes the one before it. */
function componentsReachRoot(components: readonly string[]): boolean {
  const stack: string[] = [];
  for (const part of components) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.length === 0;
}

/** The brake does not expand variables or globs, so the only home targets it
 *  can judge are literal: `~`, `~/`, `$HOME`, `$HOME/`, `${HOME}`,
 *  `${HOME}/`. A quoted `~` or `"$HOME"` is a literal file name (like
 *  `'\/*'`) and is left to the reviewer. */
export function targetsHome(token: ShellToken): boolean {
  const { value, raw } = token;
  if (raw !== value) return false;
  return (
    value === "~" ||
    value === "~/" ||
    value === "$HOME" ||
    value === "$HOME/" ||
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
    value === "${HOME}" ||
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
    value === "${HOME}/"
  );
}

/** Whether a (already unquoted) path targets a protected location under the
 *  user's home: `~/.ssh`, `~/.gnupg`, `~/.config/opencode` at any depth. These
 *  are self-protection / credential locations: destroying them is always
 *  refused. */
export function isProtectedHomeTarget(value: string): boolean {
  const rest = value.startsWith("~") ? value.slice(1) : value;
  return (
    rest === "/.ssh" ||
    rest === "/.gnupg" ||
    rest === "/.config/opencode" ||
    rest.startsWith("/.ssh/") ||
    rest.startsWith("/.gnupg/") ||
    rest.startsWith("/.config/opencode/")
  );
}

/** Whether an unquoted token names a protected location under the user's
 *  home: `~/.ssh`, `~/.gnupg`, `~/.config/opencode` at any depth. These are
 *  self-protection / credential locations: destroying them is always refused.
 *  A quoted `~/.ssh` is a literal file name and is left to the reviewer. */
export function isProtectedHomePath(token: ShellToken): boolean {
  const { value, raw } = token;
  if (raw !== value) return false;
  return isProtectedHomeTarget(value);
}

/** Whether an unquoted token names a home subtree rather than home itself:
 *  `~/x`, `$HOME/x`, `${HOME}/x`. Removing a subtree is ask-only because the
 *  target is not reliably the whole home. */
export function targetsHomeSubtree(token: ShellToken): boolean {
  const { value, raw } = token;
  if (raw !== value) return false;
  return (
    (value.startsWith("~/") && value.length > 2) ||
    (value.startsWith("$HOME/") && value.length > 6) ||
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
    (value.startsWith("${HOME}/") && value.length > 9)
  );
}
