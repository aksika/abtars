/**
 * Manual sleep control and progress for the Pi extension era (#1975).
 *
 * abmind owns sleep timing through the standing lease the Pi extension holds.
 * abtars no longer schedules cycles or pumps provider requests: `/sleep now`
 * and `/sleep resume` issue the daemon start/resume directly and follow the
 * run's events for the Kanban card, progress, and report delivery.
 */

import type { AbmindClientLike } from "../../components/abmind-client-contract.js";
import { getEnv } from "../../components/env-schema.js";
import { logInfo, logWarn, redactSecrets } from "../../components/logger.js";
import { writeSleepStatus } from "../../components/transport/bridge-lock-transport.js";
import { buildPolicy, type SandboxPolicy } from "../../components/tool-sandbox.js";
import { startSleepCard, type SleepCard } from "./sleep-card.js";

export type SleepUnavailableCode =
  | "memory_disabled"
  | "abmind_not_loaded"
  | "daemon_not_connected"
  | "heartbeat_unavailable"
  | "sleep_not_initialized";

export interface SleepUnavailable {
  status: "unavailable";
  code: SleepUnavailableCode;
  reason: string;
}

export interface SleepCycleOutcome {
  status: "completed" | "no_work" | "partial" | "failed" | "cancelled" | "unknown";
  failedSteps: readonly string[];
  report?: string;
}

export interface SleepStartOptions {
  onProgress?: () => void;
  signal?: AbortSignal;
}

export type SleepStartResult =
  | { status: "accepted"; completion: Promise<SleepCycleOutcome> }
  | { status: "already_running" }
  | SleepUnavailable;

export interface SleepProgress {
  percent: number;
  step: string;
}

export interface SleepHandle {
  readonly isActive: boolean;
  readonly progress: SleepProgress | null;
  startManual(options: { fresh: boolean; resume: boolean }, runOptions?: SleepStartOptions): Promise<SleepStartResult>;
  /** Progress for runs served by the Pi extension (abmind decides timing). */
  notifyExternal(event: { type: string; stepId?: string; reason?: string }): void;
}

export interface SleepOpts {
  client: AbmindClientLike;
  memoryEnabled: boolean;
  onComplete: () => void;
  onCycleEnd?: () => void;
  bufferSystemEvent: (report: string) => void | Promise<void>;
  bufferAgentNotice: (from: string, text: string) => void | Promise<void>;
}

export function unavailable(code: SleepUnavailableCode): SleepUnavailable {
  const reasons: Record<SleepUnavailableCode, string> = {
    memory_disabled: "memory is disabled",
    abmind_not_loaded: "abmind did not initialize during boot",
    daemon_not_connected: "abmind daemon is not connected",
    heartbeat_unavailable: "heartbeat is unavailable",
    sleep_not_initialized: "sleep did not initialize during boot",
  };
  return { status: "unavailable", code, reason: reasons[code] };
}

const POLL_INTERVAL_MS = 3000;
const EVENTS_LIMIT = 50;

/**
 * #1859: proposal-only turn policy for the host model runner. Only tools
 * known to be read-only remain available; abmind applies only validated
 * proposals. Kept here because the runner is composed from the same boundary.
 */
export const PROPOSAL_ONLY_TOOLS: Readonly<SandboxPolicy> = buildPolicy("peer", { allowedTools: ["memory_recall"] });

export function createSleepHandle(opts: SleepOpts): SleepHandle {
  const { client } = opts;
  let running = false;
  let starting = false;
  let progress: SleepProgress | null = null;
  let currentRunId: string | null = null;
  /** A run served by the extension, without a local startManual() call. */
  let externalActive = false;
  let abortController = new AbortController();
  let settleCompletion: (outcome: SleepCycleOutcome) => void = () => {};
  let completion = Promise.resolve<SleepCycleOutcome>({ status: "unknown", failedSteps: [] });
  let settled = false;
  let externalCard: SleepCard | null = null;
  let externalSeq = 0;

  function cleanup(): void {
    running = false;
    progress = null;
    currentRunId = null;
    writeSleepStatus("awake");
  }

  function finish(outcome: SleepCycleOutcome): void {
    if (settled) return;
    settled = true;
    settleCompletion(outcome);
    cleanup();
    try { opts.onCycleEnd?.(); } catch (err) { logWarn("sleep", `onCycleEnd callback threw: ${(err as Error).message}`); }
  }

  async function eventPoller(onProgress: (() => void) | undefined, failedSteps: string[]): Promise<string | null> {
    let afterSeq = 0;
    let sleepCard: SleepCard | null = null;
    let observedTerminal: string | null = null;

    while (!abortController.signal.aborted && currentRunId && !observedTerminal) {
      try {
        const eventsResult = await client.sleep.events(afterSeq, EVENTS_LIMIT, POLL_INTERVAL_MS);
        currentRunId = eventsResult.runId;

        if (!sleepCard && eventsResult.events.length > 0) sleepCard = startSleepCard();

        for (const ev of eventsResult.events) {
          afterSeq = ev.seq;
          if (ev.event.type === "cycle_started") progress = { percent: 0, step: "starting" };
          if (ev.event.type === "step_started") {
            progress = {
              percent: "totalSteps" in ev.event ? Math.round((ev.seq / (ev.event as { totalSteps: number }).totalSteps) * 100) : 50,
              step: ev.event.detail ?? "running",
            };
          }
          if (ev.event.type === "step_failed" && ev.event.detail) failedSteps.push(ev.event.detail);
          if (ev.event.type === "cycle_finished") observedTerminal = ev.event.detail ?? null;
          sleepCard?.onEvent({ seq: ev.seq, at: ev.at, type: ev.event.type, detail: ev.event.detail } as never);
        }

        if (eventsResult.events.length > 0) onProgress?.();
        if (eventsResult.terminal) break;
      } catch {
        break;
      }
    }

    sleepCard?.complete();
    return observedTerminal;
  }

  async function startRun(mode: "manual" | "resume", level: string, fresh: boolean | undefined, options?: SleepStartOptions): Promise<SleepStartResult> {
    if (running || starting) return { status: "already_running" };
    starting = true;
    const externalSignal = options?.signal;
    let result: Awaited<ReturnType<AbmindClientLike["sleep"]["start"]>>;
    try {
      result = mode === "resume"
        ? await client.sleep.resume(undefined, level)
        : await client.sleep.start("manual", level, fresh);
    } catch (err) {
      const reason = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
      starting = false;
      logWarn("sleep", `Sleep start failed: ${reason}`);
      return { status: "unavailable", code: "daemon_not_connected", reason };
    }
    if (result.status === "already_running") {
      starting = false;
      logInfo("sleep", "Sleep is already running elsewhere — manual start ignored");
      return { status: "already_running" };
    }
    if (result.status !== "accepted" || typeof result.runId !== "string" || result.runId.length === 0) {
      starting = false;
      const reason = result.reason ?? `daemon refused sleep start (${result.status})`;
      logWarn("sleep", `Sleep start rejected: ${reason}`);
      if (result.status === "unavailable") return { status: "unavailable", code: "daemon_not_connected", reason };
      return { status: "unavailable", code: "sleep_not_initialized", reason };
    }

    starting = false;
    running = true;
    progress = { percent: 0, step: "starting" };
    abortController = new AbortController();
    writeSleepStatus("sleeping");
    logInfo("sleep", `😴 Sleep starting (mode=${mode})`);
    if (externalSignal) {
      if (externalSignal.aborted) abortController.abort(externalSignal.reason);
      else externalSignal.addEventListener("abort", () => abortController.abort(externalSignal.reason), { once: true });
    }

    completion = new Promise<SleepCycleOutcome>((resolve) => { settleCompletion = resolve; });
    settled = false;

    void (async () => {
      currentRunId = result.runId as string;
      const failedSteps: string[] = [];
      const observed = await eventPoller(options?.onProgress, failedSteps).catch(() => null);
      const terminalSet: ReadonlySet<string> = new Set(["completed", "no_work", "partial", "failed", "cancelled"]);
      let status: SleepCycleOutcome["status"] = observed && terminalSet.has(observed) ? observed as SleepCycleOutcome["status"] : "unknown";
      let report: string | undefined;
      try {
        const st = await client.sleep.status();
        if (!observed && st.last?.status) status = st.last.status as SleepCycleOutcome["status"];
        report = st.last?.report;
      } catch { /* status unavailable */ }

      const outcome: SleepCycleOutcome = { status, failedSteps: [...failedSteps], report };
      try {
        if (outcome.report) {
          if (outcome.status === "partial" || outcome.status === "failed") await opts.bufferAgentNotice("dreamy", outcome.report);
          else await opts.bufferSystemEvent(outcome.report);
        }
      } catch (err) { logWarn("sleep", `Report delivery failed: ${(err as Error).message}`); }
      try {
        if (outcome.status === "completed" || outcome.status === "partial" || outcome.status === "no_work") opts.onComplete();
      } catch (err) { logWarn("sleep", `onComplete callback threw: ${(err as Error).message}`); }
      finish(outcome);
    })();

    return { status: "accepted", completion };
  }

  return {
    get isActive() { return running || externalActive; },
    get progress() { return progress; },
    async startManual({ fresh, resume }, runOptions?): Promise<SleepStartResult> {
      const env = getEnv();
      const level = fresh ? "ultimate" : (env.sleepQuality ?? "normal");
      return startRun(resume ? "resume" : "manual", level, fresh, runOptions);
    },
    notifyExternal(event): void {
      // #1975 M5: abmind's standing lease runs cycles without an abtars
      // dispatcher; the extension reports lifecycle so the Kanban card and
      // /sleep progress stay truthful.
      // A manual run already has its own event poller and card; the extension
      // observes the same run and must not create a second card or clear the
      // local progress.
      if (running) return;
      if (event.type === "request") {
        externalActive = true;
        writeSleepStatus("sleeping");
        progress = { percent: 50, step: event.stepId ?? "sleep" };
        if (externalCard === null) externalCard = startSleepCard();
        externalCard.onEvent({
          seq: ++externalSeq,
          at: Date.now(),
          type: "step_started",
          detail: event.stepId ?? "sleep",
        } as never);
        return;
      }
      if (event.type === "completed" || event.type === "failed" || event.type === "stopped" || event.type === "lease_lost") {
        externalActive = false;
        progress = null;
        writeSleepStatus("awake");
        if (externalCard !== null) {
          externalCard.onEvent({
            seq: ++externalSeq,
            at: Date.now(),
            type: "cycle_finished",
            detail: event.type === "completed" ? "completed" : event.type === "failed" ? "failed" : "cancelled",
          } as never);
          externalCard.complete();
          externalCard = null;
        }
      }
    },
  };
}

export function register(_api: unknown): void {}
