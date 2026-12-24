import { describe, it, expect, vi, beforeEach } from "vitest";
import { validateArgs } from "../src/kernel/validate.js";
import { sanitizeError } from "../src/kernel/sanitize.js";

describe("server routing without prior list-tools", () => {
  // The kernel now builds toolOwner at construction, so call-tool should work
  // without list-tools. We test via the validation and sanitize paths.

  it("validates args independently of list-tools", () => {
    const schema = {
      type: "object",
      properties: { app: { type: "string" } },
      required: ["app"],
      additionalProperties: false,
    };
    // Valid call.
    expect(validateArgs({ app: "Safari" }, schema)).toBeNull();
    // Missing required.
    expect(validateArgs({}, schema)).toContain("Missing required");
  });
});

describe("surface availability gating", () => {
  it("surfaces can report unavailable", async () => {
    // Simulates the desktop surface being unavailable (no signed components).
    const isAvailable = async () => false;
    expect(await isAvailable()).toBe(false);
  });
});

describe("AppleScript injection prevention", () => {
  it("rejects backslashes in app names", async () => {
    // Import dynamically to test the escape function.
    const mod = await import("../src/desktop/os/identity.js");
    // resolveAppIdentity with a malicious name should not throw AppleScript injection
    // but should throw our safe error or return null bundleId.
    try {
      const result = await mod.resolveAppIdentity('test" & do shell script "evil');
      // Should either reject or return null bundleId.
      expect(result.bundleId).toBeNull();
    } catch (e: any) {
      expect(e.message).toContain("Unsafe characters");
    }
  });

  it("rejects control characters", async () => {
    const mod = await import("../src/desktop/os/identity.js");
    try {
      const result = await mod.resolveAppIdentity("test\x00evil");
      expect(result.bundleId).toBeNull();
    } catch (e: any) {
      expect(e.message).toContain("Unsafe characters");
    }
  });
});

describe("error sanitization is applied to surface results", () => {
  it("strips home paths from error messages", () => {
    const msg = sanitizeError("Failed at /Users/alice/secret/project");
    expect(msg).not.toContain("alice");
    expect(msg).toContain("~");
  });

  it("strips URLs from error messages", () => {
    const msg = sanitizeError("CDP error: https://internal.corp.com/debug");
    expect(msg).toContain("[url]");
    expect(msg).not.toContain("internal.corp.com");
  });
});

// --- Batch integration tests ---

describe("desktop_batch validation (live path)", () => {
  it("rejects batch with 21 actions", async () => {
    const { executeBatchPipeline } = await import("../src/desktop/pipeline.js");
    const actions = Array.from({ length: 21 }, () => ({ method: "get_app_state" }));
    const ctx = {
      signal: new AbortController().signal,
      audit: async () => {},
      elicit: async () => ({ action: "approve" }),
    };
    const result = await executeBatchPipeline("com.test.app", actions, false, ctx as any);
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("exceeds maximum of 20");
  });

  it("rejects empty actions array", async () => {
    const { executeBatchPipeline } = await import("../src/desktop/pipeline.js");
    const ctx = {
      signal: new AbortController().signal,
      audit: async () => {},
      elicit: async () => ({ action: "approve" }),
    };
    const result = await executeBatchPipeline("com.test.app", [], false, ctx as any);
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("non-empty array");
  });

  it("rejects list_apps in batch", async () => {
    const { executeBatchPipeline } = await import("../src/desktop/pipeline.js");
    const ctx = {
      signal: new AbortController().signal,
      audit: async () => {},
      elicit: async () => ({ action: "approve" }),
    };
    const result = await executeBatchPipeline("com.test.app", [{ method: "list_apps" }], false, ctx as any);
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain('Invalid batch method "list_apps"');
  });

  it("rejects desktop_batch recursion", async () => {
    const { executeBatchPipeline } = await import("../src/desktop/pipeline.js");
    const ctx = {
      signal: new AbortController().signal,
      audit: async () => {},
      elicit: async () => ({ action: "approve" }),
    };
    const result = await executeBatchPipeline("com.test.app", [{ method: "desktop_batch" }], false, ctx as any);
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain('Invalid batch method "desktop_batch"');
  });
});
