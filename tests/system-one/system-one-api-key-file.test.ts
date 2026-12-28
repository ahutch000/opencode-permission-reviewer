import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../../src/modules/config/services/config.ts";
import { systemOneProviderIssue } from "../../src/modules/config/models/system-one-provider-config.ts";
import { createSystemOneInvoker } from "../../src/modules/reviewer/services/system-one-invoker.ts";
import { genericEndpoint, readKeyFile } from "../../src/modules/reviewer/services/system-one-endpoint.ts";
import type { Fetch } from "../../src/modules/reviewer/services/system-one-endpoint.ts";
import { systemOneResponse } from "./system-one-fixtures.ts";

const OPENROUTER_MODEL = "openrouter/liquid/d1.3";

describe("systemOneProvider.apiKeyFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "reviewer-keyfile-"));
  const key = "sk-or-v1-" + "0".repeat(64);
  const saved = { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };

  beforeEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  afterEach(() => {
    if (saved.OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved.OPENROUTER_API_KEY;
  });

  const file = (name: string, mode: number): string => {
    const path = join(dir, name);
    writeFileSync(path, key);
    chmodSync(path, mode);
    return path;
  };

  describe("readKeyFile (the resolver the invoker uses)", () => {
    test("a 0600 temp file resolves to its trimmed key", () => {
      const path = file("owner-only", 0o600);
      expect(readKeyFile(path)).toBe(key);
    });

    test("a 0644 file is rejected", () => {
      const path = file("world-readable", 0o644);
      expect(() => readKeyFile(path)).toThrow(/systemOneProvider\.apiKeyFile/);
    });

    test("a missing file is rejected naming apiKeyFile", () => {
      expect(() => readKeyFile(join(dir, "does-not-exist"))).toThrow(
        /systemOneProvider\.apiKeyFile/,
      );
    });

    test("an empty file is rejected naming apiKeyFile", () => {
      const path = file("empty", 0o600);
      writeFileSync(path, "");
      expect(() => readKeyFile(path)).toThrow(/systemOneProvider\.apiKeyFile/);
    });

    test("a directory is rejected naming apiKeyFile", () => {
      const sub = join(dir, "subdir");
      mkdirSync(sub, { recursive: true });
      expect(() => readKeyFile(sub)).toThrow(/systemOneProvider\.apiKeyFile/);
    });

    test("a symlink to a valid 0600 key file is rejected (no follow)", () => {
      const real = file("real-key", 0o600);
      const link = join(dir, "link-to-key");
      symlinkSync(real, link);
      expect(() => readKeyFile(link)).toThrow(/systemOneProvider\.apiKeyFile/);
    });

    test("errors never contain the key material", () => {
      const path = file("world-readable", 0o644);
      try {
        readKeyFile(path);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        expect(text).not.toContain(key);
        expect(text).toContain("apiKeyFile");
      }
    });
  });

  describe("genericEndpoint key precedence", () => {
    const baseURL = "https://openrouter.ai/api";
    const label = OPENROUTER_MODEL;

    test("env fallback still works when apiKeyFile is unset", () => {
      process.env.OPENROUTER_API_KEY = key;
      expect(
        genericEndpoint({
          generic: { providerID: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY", baseURL },
          label,
        }).apiKey,
      ).toBe(key);
    });

    test("the file takes precedence over env when both are set", () => {
      process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "e".repeat(64);
      const path = file("wins", 0o600);
      // The invoker resolves keyFromFile once via readKeyFile and passes it in.
      const keyFromFile = readKeyFile(path);
      expect(
        genericEndpoint({
          generic: { providerID: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY", baseURL },
          host: undefined,
          label,
          keyFromFile,
        }).apiKey,
      ).toBe(key);
    });
  });

  describe("createSystemOneInvoker built-in openrouter route", () => {
    const signal: AbortSignal = new AbortController().signal;
    const state = {
      trustedPolicy: { reviewer: "policy", tenant: "tenant" },
      untrustedEvidence: "evidence",
    };
    type Call = { url: string; authorization: string | null };
    const recorder = (): { calls: Call[]; fetchImpl: Fetch } => {
      const calls: Call[] = [];
      return {
        calls,
        fetchImpl: async (
          url: string | URL | Request,
          init?: RequestInit,
        ): Promise<Response> => {
          calls.push({
            url: String(url),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return systemOneResponse("d1.3-20261227");
        },
      };
    };

    test("the file wins over OPENROUTER_API_KEY in the environment", async () => {
      process.env.OPENROUTER_API_KEY = "sk-or-v1-" + "e".repeat(64);
      const path = file("invoker-wins", 0o600);
      const { calls, fetchImpl } = recorder();
      const config = resolveConfig({
        model: OPENROUTER_MODEL,
        systemOneProvider: {
          providerID: "openrouter",
          apiKeyEnv: "OPENROUTER_API_KEY",
          apiKeyFile: path,
        },
      });
      await createSystemOneInvoker(config, fetchImpl)(state, signal);
      expect(calls).toEqual([
        { url: expect.stringContaining("/v1/systemone"), authorization: `Bearer ${key}` },
      ]);
    });

    test("a 0644 file fails the invoker before any request", async () => {
      const path = file("invoker-rejects", 0o644);
      const config = resolveConfig({
        model: OPENROUTER_MODEL,
        systemOneProvider: { providerID: "openrouter", apiKeyFile: path },
      });
      expect(() => createSystemOneInvoker(config)).toThrow(/apiKeyFile/);
    });
  });
});
