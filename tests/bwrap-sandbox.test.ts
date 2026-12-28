import { describe, expect, test } from "bun:test";
import { isWrapped, wrapBwrapCommand } from "../src/adapters/opencode/v2/bwrap-sandbox.ts";

describe("bwrap idempotency (isWrapped)", () => {
  const project = "/home/alech/project";
  const wrapped = wrapBwrapCommand("curl https://example.com", project);

  test("plain model-authored bwrap curl is NOT wrapped", () => {
    expect(isWrapped("bwrap curl https://example.com")).toBe(false);
  });

  test("bwrap with flags but no sentinel is NOT wrapped (missing sentinel)", () => {
    expect(isWrapped("bwrap --unshare-all --die-with-parent -- curl x")).toBe(false);
  });

  test("sentinel alone is NOT wrapped", () => {
    expect(isWrapped("OPENCODE_BWRAP_WRAPPED")).toBe(false);
  });

  test("our own wrapBwrapCommand output IS wrapped", () => {
    expect(isWrapped(wrapped)).toBe(true);
    expect(wrapped).toContain("--unshare-all");
    expect(wrapped).toContain("--die-with-parent");
    expect(wrapped).toContain("OPENCODE_BWRAP_WRAPPED");
  });

  test("empty string is NOT wrapped", () => {
    expect(isWrapped("")).toBe(false);
  });

  test("wrapBwrapCommand is idempotent: re-wrapping a wrapped command is detected", () => {
    expect(isWrapped(wrapBwrapCommand(wrapped, project))).toBe(true);
  });
});
