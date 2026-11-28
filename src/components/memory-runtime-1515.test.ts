/**
 * memory-runtime-1515.test.ts — #1515/#1965 dreamQuestions capability
 * projection and normalized runtime methods. Asking is abmind-owned; the host
 * runtime keeps list/dismiss only.
 */

import { describe, expect, it, vi } from "vitest";
import { createClientRuntime, createDisabledRuntime, createUnavailableRuntime } from "./memory-runtime.js";

function mockClient(overrides: Record<string, unknown> = {}) {
  const dreamQuestions = {
    list: vi.fn().mockResolvedValue({ questions: [] }),
    dismiss: vi.fn().mockResolvedValue({ status: "dismissed" }),
    ...(overrides.dreamQuestions ?? {}),
  };
  return {
    capabilities: { version: 1, methods: ["private.dreamQuestions.list", "private.dreamQuestions.dismiss"], features: {} },
    privateMemory: { ...(overrides.privateMemory ?? {}), dreamQuestions },
    sleep: { status: vi.fn().mockResolvedValue({ state: "idle" }) },
    routeSnapshot: { version: 1, state: "ready", generation: 1, retryEligible: 0, terminalUnknown: 0 },
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as import("abmind").AbmindClient;
}

describe("dreamQuestions capability projection", () => {
  it("adds the dreamQuestions capability only when list and dismiss are negotiated", () => {
    const full = createClientRuntime(mockClient());
    expect(full.supports("dreamQuestions")).toBe(true);

    const partial = createClientRuntime(mockClient({
      capabilities: {
        version: 1,
        methods: ["private.dreamQuestions.list"],
        features: {},
      },
    }));
    expect(partial.supports("dreamQuestions")).toBe(false);

    const none = createClientRuntime(mockClient({ capabilities: { version: 1, methods: [], features: {} } }));
    expect(none.supports("dreamQuestions")).toBe(false);
  });

  it("disabled and unavailable runtimes never support dream questions", () => {
    expect(createDisabledRuntime().supports("dreamQuestions")).toBe(false);
    expect(createUnavailableRuntime().supports("dreamQuestions")).toBe(false);
  });
});

describe("dreamQuestions runtime methods", () => {
  it("dismiss uses a stable per-question idempotency key", async () => {
    const client = mockClient();
    const rt = createClientRuntime(client);
    await rt.dreamQuestions.dismiss("master", "q-1");
    expect(client.privateMemory.dreamQuestions.dismiss).toHaveBeenCalledWith(
      { userId: "master", questionId: "q-1" },
      "dream-question-dismiss-q-1",
    );
  });

  it("bounds derived idempotency keys for maximum-sized identifiers", async () => {
    const dismiss = vi.fn().mockResolvedValue({ status: "dismissed" });
    const client = mockClient({ dreamQuestions: { dismiss } });
    const rt = createClientRuntime(client);
    const questionId = "q".repeat(128);
    await rt.dreamQuestions.dismiss("master", questionId);
    const dismissKey = dismiss.mock.calls[0]?.[1] as string;
    expect(dismissKey.length).toBeLessThanOrEqual(128);
    expect(dismissKey).toMatch(/^dream-question-dismiss-v1-/);
  });

  it("list passes the status filter and bounded limit through", async () => {
    const client = mockClient({ dreamQuestions: { list: vi.fn().mockResolvedValue({ questions: [] }) } });
    const rt = createClientRuntime(client);
    await rt.dreamQuestions.list("master", "pending", 5);
    expect(client.privateMemory.dreamQuestions.list).toHaveBeenCalledWith("master", "pending", 5);
  });

  it("malformed responses fail closed instead of fabricating data", async () => {
    const badStatus = createClientRuntime(mockClient({ dreamQuestions: { dismiss: vi.fn().mockResolvedValue({ status: "bogus" }) } }));
    await expect(badStatus.dreamQuestions.dismiss("master", "q-1")).rejects.toThrow();
  });

  it("rejects oversized or otherwise unbounded wire projections", async () => {
    const tooMany = createClientRuntime(mockClient({ dreamQuestions: {
      list: vi.fn().mockResolvedValue({ questions: Array.from({ length: 51 }, () => ({
        id: "q-1", memoryAId: 10, memoryBId: 20, question: "bounded question?",
        status: "pending", createdAt: 1000, expiresAt: 2000,
      })) }),
    } }));
    await expect(tooMany.dreamQuestions.list("master")).rejects.toThrow();
  });
});
