// Isolated mode: wrap shell commands in a bubblewrap sandbox so the
// command runs with only the project directory (and /tmp/opencode)
// writable, no network, and the user's home invisible. The argv below
// was verified empirically on bubblewrap 0.13.1 (Fedora).
import { existsSync } from "node:fs";

const TMP_OPENCODE = "/tmp/opencode";

/** POSIX single-quoting for embedding a string in a shell command. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap a shell command string in a bwrap invocation. All paths are
 * single-quoted; the original command is passed to bash -c quoted, so
 * its content is never re-parsed by the outer shell.
 */
export function wrapBwrapCommand(command: string, projectDir: string): string {
  const project = shellQuote(projectDir);
  const parts = [
    "bwrap",
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind /usr /usr",
    "--ro-bind /etc /etc",
    "--symlink usr/bin /bin",
    "--symlink usr/lib /lib",
    "--symlink usr/lib64 /lib64",
    "--symlink usr/sbin /sbin",
    "--dev /dev",
    "--tmpfs /dev/shm",
    "--proc /proc",
    "--tmpfs /tmp",
  ];
  if (existsSync(TMP_OPENCODE)) {
    parts.push(`--bind ${shellQuote(TMP_OPENCODE)} ${shellQuote(TMP_OPENCODE)}`);
  }
  parts.push(
    `--bind ${project} ${project}`,
    `--chdir ${project}`,
    "--clearenv",
    `--setenv HOME ${project}`,
    "--setenv TMPDIR /tmp",
    "--setenv PATH /usr/bin:/bin",
    "--setenv OPENCODE_BWRAP_WRAPPED 1",
    "--",
    "bash",
    "-c",
    shellQuote(command),
  );
  return parts.join(" ");
}

/** True when the command is already bwrap-wrapped (idempotency guard).
 *  A model-authored `bwrap ...` must not pass as wrapped: require the
 *  full marker set our own wrapBwrapCommand emits.
 */
export function isWrapped(command: string): boolean {
  return (
    command.startsWith("bwrap ") &&
    command.includes("--unshare-all") &&
    command.includes("--die-with-parent") &&
    command.includes("OPENCODE_BWRAP_WRAPPED")
  );
}
