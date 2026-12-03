import { describe, it, expect, vi, beforeEach } from "vitest";
import { Spin } from "./spin.js";
const SessionManager = Spin;

vi.mock("node:child_process", () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
    cb(null, "{}");
    return { stderr: { resume: vi.fn() } };
  }),
  spawn: vi.fn(() => ({ pid: 1, unref: vi.fn(), stderr: { resume: vi.fn() } })),
}));

const bridgeLock = vi.hoisted(() => ({
  readBridgeLockField: vi.fn().mockReturnValue(null),
  writeSleepStatus: vi.fn(),
}));
vi.mock("./transport/bridge-lock-transport.js", () => bridgeLock);

const fsMock = vi.hoisted(() => ({
  readFileSync: vi.fn().mockReturnValue("{}"),
  readdirSync: vi.fn().mockReturnValue([] as string[]),
  unlinkSync: vi.fn(),
  existsSync: vi.fn().mockReturnValue(false),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  statSync: vi.fn(),
}));
vi.mock("node:fs", () => fsMock);

import { handleCommand } from "./commands/index.js";
import type { CommandContext } from "./commands/types.js";
import type { IdleSave } from "./idle-save.js";

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    sessionKey: "telegram:123",
    chatId: 123,
    userId: "master",
    platform: "telegram",
    reply: vi.fn().mockResolvedValue(undefined),
    transport: {
      sendPrompt: vi.fn().mockResolvedValue("ok"),
      resetSession: vi.fn().mockResolvedValue(undefined),
      sendInterrupt: vi.fn().mockResolvedValue(undefined),
      initialize: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      isReady: true,
      transportCommands: [],
      contextPercent: -1,
      answerOnly: "",
      toolCallsSucceeded: 0,
      intermediateDeliveredText: "",
    },
    config: { workingDir: "/tmp" },
    startedAt: Date.now(),
    memoryRuntime: {
      state: "ready",
      getSleepStatus: vi.fn().mockResolvedValue({
        state: "terminal",
        last: {
          attemptedAt: 1_000,
          finishedAt: 2_000,
          status: "failed",
          resumable: true,
          completedSteps: 5,
          failedSteps: 1,
        },
      }),
    } as unknown as CommandContext["memoryRuntime"],
    memoryConfig: { memoryEnabled: true, memoryDir: "/tmp/mem" },
    nlmConfig: { enabled: false },
    idleSave: { reset: vi.fn(), stop: vi.fn(), save: vi.fn().mockResolvedValue(undefined) } as unknown as IdleSave,
    sessionManager: new SessionManager(),
    updateCtxStart: vi.fn(),
    startSleep: vi.fn().mockReturnValue({
      status: "accepted",
      admission: Promise.resolve({ status: "accepted", runId: "test-run" }),
    }),
    ...overrides,
  };
}

/**
 * #1321: /sleep now and /sleep resume call ctx.startSleep() (→ sleepHandle.startManual())
 * directly and return promptly. There is no bridge-lock forceSleep flag, no heartbeat
 * polling, and no manual unlinkSync of the sleep lock file from the command handler.
 */
describe("/sleep commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeLock.readBridgeLockField.mockReturnValue(null);
  });

  it("/sleep renders daemon last-cycle status", async () => {
    const ctx = makeCtx();
    const handled = await handleCommand("/sleep", ctx);
    expect(handled).toBe(true);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("Sleep status");
    expect(reply).toContain("Awake");
    expect(reply).toContain("Last cycle:");
    expect(reply).toContain("failed (5 completed, 1 failed; resumable)");
    expect(reply).not.toContain("owner-side sleep status is available through the daemon");
    expect(reply).toContain("/sleep resume");
    expect(reply).toContain("/sleep now");
  });

  it("/sleep resume calls startSleep({ fresh: false, resume: true }) when failed steps exist", async () => {
    fsMock.readdirSync.mockReturnValue(["sleep_20260421.lock"]);
    fsMock.readFileSync.mockReturnValue(JSON.stringify({
      status: "suspended", steps: { "gc-noise": { status: "failed" }, "daily-summary": { status: "ok" } },
    }));
    const ctx = makeCtx();
    await handleCommand("/sleep resume", ctx);
    expect(ctx.startSleep).toHaveBeenCalledWith({ fresh: false, resume: true });
  });



  it("/sleep now calls startSleep({ fresh: true, resume: false }) directly — no lock-file deletion", async () => {
    const ctx = makeCtx();
    await handleCommand("/sleep now", ctx);
    expect(ctx.startSleep).toHaveBeenCalledWith({ fresh: true, resume: false });
    // #1321: manual start no longer deletes the sleep lock file from the handler —
    // startManual()/runSleepCycle own that lifecycle.
    expect(fsMock.unlinkSync).not.toHaveBeenCalled();
  });

  it("/sleep now reports already running without calling startSleep, when sleepStatus is sleeping", async () => {
    bridgeLock.readBridgeLockField.mockImplementation((key: string) => key === "sleepStatus" ? "sleeping" : null);
    const ctx = makeCtx();
    await handleCommand("/sleep now", ctx);
    expect(ctx.startSleep).not.toHaveBeenCalled();
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("already running");
  });

  it("/sleep now reports already_running when startSleep itself reports it (race with a scheduled cycle)", async () => {
    const ctx = makeCtx({ startSleep: vi.fn().mockReturnValue({ status: "already_running" }) });
    await handleCommand("/sleep now", ctx);
    expect(ctx.startSleep).toHaveBeenCalledWith({ fresh: true, resume: false });
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("already running");
  });

  it("#1975: /sleep now reports another harness serving sleep distinctly", async () => {
    const ctx = makeCtx({
      startSleep: vi.fn().mockReturnValue({
        status: "accepted",
        admission: Promise.resolve({ status: "rejected", code: "served_elsewhere", reason: "sleep is already running elsewhere" }),
      }),
    });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toBe("😴 Sleep is already running elsewhere.");
  });

  it("does not claim a cycle started when an accepted handle has no daemon admission", async () => {
    const ctx = makeCtx({ startSleep: vi.fn().mockReturnValue({ status: "accepted" }) });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("daemon admission missing");
    expect(reply).toContain("invalid_response");
    expect(reply).not.toContain("Full sleep cycle started");
  });

  it("/sleep now reports unavailable when startSleep is not wired (sleep capability disabled)", async () => {
    const ctx = makeCtx({ startSleep: undefined });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("sleep did not initialize");
  });

  it("/sleep now reports memory_disabled reason from structured result", async () => {
    const ctx = makeCtx({
      startSleep: vi.fn().mockReturnValue({
        status: "unavailable", code: "memory_disabled", reason: "memory is disabled",
      }),
    });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("Sleep unavailable");
    expect(reply).toContain("memory is disabled");
  });

  it("/sleep now reports abmind_not_loaded reason from structured result", async () => {
    const ctx = makeCtx({
      startSleep: vi.fn().mockReturnValue({
        status: "unavailable", code: "abmind_not_loaded", reason: "abmind did not initialize during boot",
      }),
    });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("Sleep unavailable");
    expect(reply).toContain("abmind did not initialize");
  });

  it("/sleep now reports heartbeat_unavailable reason from structured result", async () => {
    const ctx = makeCtx({
      startSleep: vi.fn().mockReturnValue({
        status: "unavailable", code: "heartbeat_unavailable", reason: "heartbeat is unavailable",
      }),
    });
    await handleCommand("/sleep now", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("Sleep unavailable");
    expect(reply).toContain("heartbeat is unavailable");
  });

  it("/sleep resume reports structured unavailable reason", async () => {
    fsMock.readdirSync.mockReturnValue(["sleep_20260421.lock"]);
    fsMock.readFileSync.mockReturnValue(JSON.stringify({
      status: "suspended", steps: { "gc-noise": { status: "failed" }, "daily-summary": { status: "ok" } },
    }));
    const ctx = makeCtx({
      startSleep: vi.fn().mockReturnValue({
        status: "unavailable", code: "abmind_not_loaded", reason: "abmind did not initialize during boot",
      }),
    });
    await handleCommand("/sleep resume", ctx);
    const reply = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(reply).toContain("Sleep unavailable");
    expect(reply).toContain("abmind did not initialize");
  });
});
