import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../components/env-schema.js", () => ({
  getEnv: vi.fn(() => ({ sleepQuality: "normal" })),
}));

vi.mock("../../components/system-event-buffer.js", () => ({
  bufferSystemEvent: vi.fn(),
}));

vi.mock("../../components/logger.js", () => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  redactSecrets: (value: string) => value,
}));

vi.mock("../../components/transport/bridge-lock-transport.js", () => ({
  writeSleepStatus: vi.fn(),
}));

const sleepCard = vi.hoisted(() => ({ onEvent: vi.fn(), complete: vi.fn() }));
vi.mock("./sleep-card.js", () => ({
  startSleepCard: () => sleepCard,
}));

import { createSleepHandle } from "./index.js";

function client(): any {
  return {
    sleep: {
      start: vi.fn(),
      resume: vi.fn(),
      status: vi.fn(),
      events: vi.fn(),
    },
  };
}

describe("manual sleep control (#1975)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("starts a manual run, follows events, and delivers the report once", async () => {
    const c = client();
    c.sleep.start.mockResolvedValue({ status: "accepted", runId: "run-1" });
    c.sleep.events.mockResolvedValueOnce({
      runId: "run-1",
      events: [{ seq: 1, at: Date.now(), event: { type: "cycle_finished", detail: "completed" } }],
      nextSeq: 2,
      gap: false,
      terminal: true,
    });
    c.sleep.status.mockResolvedValue({ state: "terminal", last: { status: "completed", report: "done", resumable: false, completedSteps: 1, failedSteps: 0 } });
    const bufferSystemEvent = vi.fn();
    const handle = createSleepHandle({
      client: c,
      memoryEnabled: true,
      onComplete: vi.fn(),
      bufferSystemEvent,
      bufferAgentNotice: vi.fn(),
    });

    const started = await handle.startManual({ fresh: true, resume: false });
    expect(started.status).toBe("accepted");
    if (started.status !== "accepted") return;
    const outcome = await started.completion;

    expect(c.sleep.start).toHaveBeenCalledWith("manual", "ultimate", true);
    expect(outcome.status).toBe("completed");
    expect(bufferSystemEvent).toHaveBeenCalledWith("done");
    expect(handle.isActive).toBe(false);
  });

  it("reports a run already active elsewhere without starting local progress", async () => {
    const c = client();
    c.sleep.start.mockResolvedValue({ status: "already_running" });
    const handle = createSleepHandle({
      client: c,
      memoryEnabled: true,
      onComplete: vi.fn(),
      bufferSystemEvent: vi.fn(),
      bufferAgentNotice: vi.fn(),
    });

    await expect(handle.startManual({ fresh: true, resume: false })).resolves.toEqual({ status: "already_running" });
    expect(c.sleep.events).not.toHaveBeenCalled();
    expect(handle.isActive).toBe(false);
  });

  it("lets the manual poller own the card while the extension observes the same run", async () => {
    const c = client();
    c.sleep.start.mockResolvedValue({ status: "accepted", runId: "run-1" });
    c.sleep.events.mockImplementation(() => new Promise(() => { /* hold the poller open */ }));
    const handle = createSleepHandle({
      client: c,
      memoryEnabled: true,
      onComplete: vi.fn(),
      bufferSystemEvent: vi.fn(),
      bufferAgentNotice: vi.fn(),
    });
    const started = await handle.startManual({ fresh: true, resume: false });
    expect(started.status).toBe("accepted");
    handle.notifyExternal({ type: "request", stepId: "step-1" });
    expect(sleepCard.onEvent).not.toHaveBeenCalled();
  });

  it("closes an extension-served card when the standing lease is lost", () => {
    const c = client();
    const handle = createSleepHandle({
      client: c,
      memoryEnabled: true,
      onComplete: vi.fn(),
      bufferSystemEvent: vi.fn(),
      bufferAgentNotice: vi.fn(),
    });

    handle.notifyExternal({ type: "request", stepId: "step-1" });
    expect(handle.isActive).toBe(true);
    expect(sleepCard.complete).not.toHaveBeenCalled();

    handle.notifyExternal({ type: "lease_lost", reason: "lease_expired" });
    expect(sleepCard.complete).toHaveBeenCalledTimes(1);
    expect(sleepCard.onEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "cycle_finished",
      detail: "cancelled",
    }));
    expect(handle.progress).toBeNull();
    expect(handle.isActive).toBe(false);
  });

  it("maps a daemon refusal to an unavailable result", async () => {
    const c = client();
    c.sleep.resume.mockResolvedValue({ status: "not_resumable", reason: "no failed steps" });
    const handle = createSleepHandle({
      client: c,
      memoryEnabled: true,
      onComplete: vi.fn(),
      bufferSystemEvent: vi.fn(),
      bufferAgentNotice: vi.fn(),
    });

    const result = await handle.startManual({ fresh: false, resume: true });
    expect(result).toMatchObject({ status: "unavailable", reason: "no failed steps" });
    expect(handle.isActive).toBe(false);
  });
});
