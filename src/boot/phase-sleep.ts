/**
 * phase-sleep — boot composition of manual sleep control (#1975).
 *
 * abmind owns sleep timing through the standing lease held by the Pi
 * extension. abtars composes only the manual `/sleep` surface, progress and
 * report delivery here; there is no scheduled heartbeat task and no provider
 * pump.
 */

import { logInfo, logWarn } from "../components/logger.js";
import type { BootCtx, PhaseResult } from "./context.js";
import type { AbmindClientLike } from "../components/abmind-client-contract.js";
import { resetAllCtxStarts } from "./ctx-start.js";
import { unavailable, createSleepHandle } from "../capabilities/sleep/index.js";

/** Synchronous, idempotent sleep composition over the current client.
 *  Safe to call again after late memory publication (#1706). */
export function composeSleep(ctx: BootCtx, client: AbmindClientLike | null): void {
  if (ctx.sleepHandle) return; // already composed for this generation

  const { memoryConfig } = ctx;
  ctx.sleepHandle = null;
  ctx.sleepUnavailable = null;

  const markUnavailable = (code: string, reason: string): void => {
    ctx.sleepUnavailable = unavailable(code as never);
    ctx.phaseHealth.set("sleep", { status: "skipped", error: code });
    logWarn("boot", `sleep: not composed — ${reason}`);
  };

  if (!memoryConfig.memoryEnabled) {
    markUnavailable("memory_disabled", "memory disabled");
    return;
  }
  if (!client) {
    markUnavailable("daemon_not_connected", "daemon not connected");
    return;
  }

  ctx.sleepHandle = createSleepHandle({
    client,
    memoryEnabled: memoryConfig.memoryEnabled,
    onComplete: () => {
      resetAllCtxStarts(memoryConfig.memoryDir);
    },
    onCycleEnd: () => {},
    bufferSystemEvent: async (report: string) => {
      const { bufferSystemEvent } = await import("../components/system-event-buffer.js");
      bufferSystemEvent(report);
    },
    bufferAgentNotice: async (from: string, text: string) => {
      const { bufferAgentNotice } = await import("../components/system-event-buffer.js");
      bufferAgentNotice(from, text);
    },
  });
  ctx.phaseHealth.set("sleep", { status: "ok" });
  ctx.sleepReporter = (event) => ctx.sleepHandle?.notifyExternal(event);
  logInfo("boot", "manual sleep control composed");
}

export async function phaseSleep(ctx: BootCtx): Promise<PhaseResult> {
  composeSleep(ctx, ctx.client);
  return ctx.sleepHandle ? "ran" : "skipped";
}
