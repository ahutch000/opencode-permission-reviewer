// Base URL and key for the generic System One provider, from the trusted config
// and environment or from host provider settings. Errors name the setting to
// fix and never carry a key. Also the fetch wrappers for System One requests.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import type { TypeSafeClient } from "@typesafe-ai/sdk";
import packageInfo from "../../../../package.json";
import { O_NOFOLLOW, O_RDONLY } from "../../../utils/descriptor-io.ts";
import type { SystemOneProviderConfig } from "../../../kernel/reviewer-config.ts";
import { normalizeSystemOneBaseURL } from "../../config/models/system-one-provider-config.ts";
import { shownKeyVariable } from "../../config/services/provider-loosening.ts";
import type { ProviderCredentials } from "../ports.ts";

const ENV_REFERENCE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Trimmed text; an exact `{env:NAME}` reads the environment. Text with any
 *  other `{env:` or `{file:` counts as absent. */
export const resolveConfigReference = (
  value: string | undefined,
): string | undefined => {
  const text = value?.trim();
  if (text === undefined || text === "") return;
  const name = ENV_REFERENCE.exec(text)?.[1];
  if (name !== undefined) return process.env[name]?.trim() || undefined;
  if (text.includes("{env:") || text.includes("{file:")) return;
  return text;
};

/** Reads and validates the key held in the file named by `apiKeyFile`, fail
 *  closed: the file must exist, be a regular file, and (off Windows) be
 *  owner-only (mode & 0o077 === 0). The trimmed contents must be non-empty.
 *  Errors name the setting and never the key material or file contents.
 */
export const readKeyFile = (apiKeyFile: string): string => {
  let fd: number | undefined;
  try {
    // O_NOFOLLOW rejects a symlinked key file: fail closed before any stat or
    // read of the target, so a symlink to a valid 0600 file is still rejected.
    try {
      fd = openSync(apiKeyFile, O_RDONLY | O_NOFOLLOW);
    } catch {
      throw new Error(
        `Missing credentials for systemOneProvider.apiKeyFile: the file "${apiKeyFile}" does not exist or cannot be opened`,
      );
    }
    const info = fstatSync(fd);
    if (!info.isFile())
      throw new Error(
        `Missing credentials for systemOneProvider.apiKeyFile: "${apiKeyFile}" is not a regular file`,
      );
    if (process.platform !== "win32") {
      const mode = info.mode & 0o777;
      if ((mode & 0o077) !== 0)
        throw new Error(
          `Missing credentials for systemOneProvider.apiKeyFile: "${apiKeyFile}" must be owner-only (chmod 600); it is readable/writable by others`,
        );
    }
    let text: string;
    try {
      text = readFileSync(fd, "utf8");
    } catch {
      throw new Error(
        `Missing credentials for systemOneProvider.apiKeyFile: the file "${apiKeyFile}" could not be read`,
      );
    }
    const key = text.trim();
    if (key === "")
      throw new Error(
        `Missing credentials for systemOneProvider.apiKeyFile: "${apiKeyFile}" is empty; it must hold the API key`,
      );
    return key;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const resolveKey = (
  generic: SystemOneProviderConfig,
  host: ProviderCredentials | undefined,
  /** Key pre-resolved from `systemOneProvider.apiKeyFile` (fail-closed at
   *  invoker creation). When set it wins over env and host settings. */
  keyFromFile: string | undefined,
): string | undefined =>
  keyFromFile !== undefined
    ? keyFromFile
    : generic.apiKeyEnv === undefined
      ? resolveConfigReference(host?.apiKey)
      : process.env[generic.apiKeyEnv]?.trim() || undefined;

const resolveBaseURL = (
  generic: SystemOneProviderConfig,
  host: ProviderCredentials | undefined,
  label: string,
  hostLookup: boolean,
): string => {
  if (generic.baseURL !== undefined) return generic.baseURL;
  const raw = resolveConfigReference(host?.baseURL);
  if (raw === undefined)
    throw new Error(
      hostLookup
        ? `Missing base URL for ${label}: set systemOneProvider.baseURL or the provider's base URL in the global OpenCode config`
        : `Missing base URL for ${label}: set systemOneProvider.baseURL`,
    );
  const normalized = normalizeSystemOneBaseURL(
    raw,
    generic.allowInsecureHTTP === true,
  );
  if (normalized === undefined)
    throw new Error(
      `Invalid base URL for ${label}: use an HTTPS URL without credentials or query, or set systemOneProvider.allowInsecureHTTP for plain HTTP on a trusted host`,
    );
  return normalized;
};

const missingKey = (
  generic: SystemOneProviderConfig,
  label: string,
  hostLookup: boolean,
): string => {
  if (generic.apiKeyFile !== undefined)
    return `Missing credentials for ${label}: the file named by systemOneProvider.apiKeyFile could not be used (it must exist, be a regular file, and be owner-only on non-Windows)`;
  if (generic.apiKeyEnv !== undefined)
    return `Missing credentials for ${label}: the variable named by systemOneProvider.apiKeyEnv (${shownKeyVariable(generic.apiKeyEnv)}) is not set in the OpenCode server's environment`;
  if (hostLookup)
    return `Missing credentials for ${label}: systemOneProvider "${generic.providerID}" has no API key the reviewer can read; set systemOneProvider.apiKeyEnv, because keys added with /connect may not be visible to plugins`;
  return `Missing credentials for ${label}: set systemOneProvider.apiKeyEnv to the name of an environment variable that holds the key`;
};

export const genericEndpoint = (input: {
  generic: SystemOneProviderConfig;
  host?: ProviderCredentials | undefined;
  label: string;
  /** Whether the host's provider settings were looked up. */
  hostLookup?: boolean;
  /** Key pre-resolved from `systemOneProvider.apiKeyFile` (fail-closed at
   *  invoker creation). When set it wins over env and host settings. */
  keyFromFile?: string | undefined;
}): { baseURL: string; apiKey: string } => {
  const { generic, host, label, hostLookup = false, keyFromFile } = input;
  const baseURL = resolveBaseURL(generic, host, label, hostLookup);
  const apiKey = resolveKey(generic, host, keyFromFile);
  if (apiKey === undefined)
    throw new Error(missingKey(generic, label, hostLookup));
  return { baseURL, apiKey };
};

export type Fetch = TypeSafeClient["fetch"];

const USER_AGENT = `noppu-permission-reviewer/${packageInfo.version}`;

/** Sends the plugin's own user agent. The SDK overwrites a `User-Agent` set
 *  through its `defaultHeaders`, so it is replaced on the way out. */
export const withUserAgent =
  (fetchImpl: Fetch | undefined): Fetch =>
  (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("User-Agent", USER_AGENT);
    return (fetchImpl ?? globalThis.fetch)(input, { ...init, headers });
  };

const REDIRECT_ERROR =
  "System One endpoint answered with a redirect; redirects are not followed";

export class RedirectNotFollowed extends Error {
  constructor() {
    super(REDIRECT_ERROR);
    this.name = "RedirectNotFollowed";
  }
}

/** Sends with `redirect: "manual"` and fails on a redirect answer, so a
 *  `Location` is never requested. */
export const withoutRedirects =
  (fetchImpl: Fetch | undefined): Fetch =>
  async (input: string, init?: RequestInit): Promise<Response> => {
    const response = await (fetchImpl ?? globalThis.fetch)(input, {
      ...init,
      redirect: "manual",
    });
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status <= 399)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new RedirectNotFollowed();
    }
    return response;
  };

/** Fork patch (see ADAPTATIONS.md): OpenRouter requests opt out of data
 *  retention/training routing. Best-effort body rewrite; any non-JSON or
 *  provider-carrying body passes through unchanged. */
export const withDataCollectionDeny =
  (fetchImpl: Fetch | undefined): Fetch =>
  (input: string, init?: RequestInit): Promise<Response> => {
    let next = init;
    const body = init?.body;
    if (typeof body === "string") {
      try {
        const parsed: unknown = JSON.parse(body);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          !("provider" in parsed)
        ) {
          (parsed as Record<string, unknown>).provider = {
            data_collection: "deny",
          };
          next = { ...init, body: JSON.stringify(parsed) };
        }
      } catch {
        // Not JSON: send unchanged.
      }
    }
    return (fetchImpl ?? globalThis.fetch)(input, next);
  };
