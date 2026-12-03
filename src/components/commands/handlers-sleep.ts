import { logAndSwallow } from "../log-and-swallow.js";
import { readBridgeLockField } from "../transport/bridge-lock-transport.js";
import { localDateTime } from "../../utils/local-time.js";
import type { SleepStatusLike, SleepStatusLastLike } from "../abmind-client-contract.js";
import type { CommandContext } from "./types.js";

const TAG = "cmd";

async function readDaemonSleepStatus(ctx: CommandContext): Promise<SleepStatusLike | null> {
  if (ctx.memoryRuntime.state !== "ready") return null;
  try {
    return await ctx.memoryRuntime.getSleepStatus();
  } catch (err) {
    logAndSwallow(TAG, "readSleepStatus", err);
    return null;
  }
}

function formatLastCycle(status: SleepStatusLike | null): string {
  const last: SleepStatusLastLike | undefined = status?.last;
  if (!status) return "(daemon unavailable)";
  if (!last) return "(none recorded)";

  const timestamp = last.finishedAt ?? last.attemptedAt;
  const when = Number.isFinite(timestamp) ? localDateTime(new Date(timestamp)) : "unknown time";
  const resumable = last.resumable ? "; resumable" : "";
  const base = `${when} — ${last.status} (${last.completedSteps} completed, ${last.failedSteps} failed${resumable})`;
  if (last.report) {
    const capped = last.report.length > 800 ? `${last.report.slice(0, 800)}…` : last.report;
    return `${base}\n${capped}`;
  }
  return base;
}

export async function handleSleep(_text: string, ctx: CommandContext): Promise<boolean> {
  const sleepStatus = readBridgeLockField<string>("sleepStatus") ?? "awake";
  const progress = ctx.sleepProgress?.();
  const daemonStatus = await readDaemonSleepStatus(ctx);

  const lines: string[] = ["😴 Sleep status"];
  let stateLabel: string;
  if (progress) {
    stateLabel = `🧠 Sleep cycle running (${progress.step}, ${progress.percent}%)`;
  } else if (sleepStatus === "sleeping") {
    stateLabel = "💤 Dreaming";
  } else {
    stateLabel = "👋 Awake";
  }
  lines.push(`  State: ${stateLabel}`);
  lines.push(`  Last cycle: ${formatLastCycle(daemonStatus)}`);
  lines.push("");
  lines.push("/sleep resume — retry failed steps");
  lines.push("/sleep now — full fresh cycle");
  await ctx.reply(lines.join("\n"));
  return true;
}

export async function handleSleepSub(text: string, ctx: CommandContext): Promise<boolean> {
  const sub = text.replace(/^\/sleep\s+/i, "").trim().toLowerCase();
  const sleepStatus = readBridgeLockField<string>("sleepStatus") ?? "awake";

  if (sleepStatus === "sleeping") {
    await ctx.reply("😴 Sleep already running.");
    return true;
  }

  if (sub === "resume" || sub === "now") {
    const resume = sub === "resume";
    const r = await ctx.startSleep?.({ fresh: !resume, resume }) as
      | { status: "accepted" | "already_running" | "unavailable"; reason?: string }
      | undefined;
    if (!r) {
      await ctx.reply("😴 Sleep unavailable: sleep did not initialize during boot.");
      return true;
    }
    if (r.status === "accepted") {
      await ctx.reply(resume ? "😴 Sleep resume started." : "💤 Full sleep cycle started.");
      return true;
    }
    if (r.status === "already_running") {
      await ctx.reply("😴 Sleep already running.");
      return true;
    }
    await ctx.reply(`😴 Sleep unavailable: ${r.reason ?? "daemon unavailable"}.`);
    return true;
  }

  await ctx.reply("Unknown subcommand. Use /sleep, /sleep resume, or /sleep now.");
  return true;
}
