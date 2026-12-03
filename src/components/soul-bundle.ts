/**
 * soul-bundle.ts — Unified SOUL bundle builder for all session types.
 * One function, one matrix. Replaces scattered injection logic.
 */
import { logAndSwallow } from "./log-and-swallow.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logInfo, logDebug, logWarn, logError } from "./logger.js";
import { abtarsHome, abtarsRoot, abmindHome } from "../paths.js";
import { loadUsers, buildUsersBlock } from "./user-registry.js";
import { describeSoulInputs } from "./soul-input-manifest.js";
import type { SessionType } from "./spin-types.js";
import { type SessionSoulBundle } from "./memory-runtime.js";

const TAG = "soul-bundle";

function readOr(path: string): string {
  try { return existsSync(path) ? readFileSync(path, "utf-8").trim() : ""; } catch { return ""; }
}

/** Type identity — hardcoded one-liners for non-Main sessions. */
const TYPE_IDENTITY: Record<SessionType, string | null> = {
  A: null, // uses full SOUL.md
  B: "I am a browse agent. I fetch web content and return results. No memory access.",
  C: "I am a coding agent. I write and fix code. Be concise.",
  T: "I am a task agent. I execute scheduled tasks. Write all output to $WORKSPACE.",
  S: null, // reserved — not actively used
  P: "I am responding to a peer agent request. Be precise and technical.",
  O: null, // Orchestrator — dedicated prompt loaded separately
  W: null, // Worker — dedicated prompt file (core/prompts/worker.md)
  D: null, // Dreamy — sleep prompt loaded separately
  H: "I am the Healer. I stand at the edge of the abyss and look for cracks. I diagnose system failures from the symptoms, logs, and error messages given to me — trace them to the root, attempt a repair, and act now. Do not ask for symptoms or introduce yourself. If unfixable by available means, state plainly: Requires human intervention.",
  K: null, // Skill — skill instructions define behavior; never loads A's SOUL
};

function buildCurrentTime(): string {
  const now = new Date();
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return `[CURRENT TIME] ${now.toLocaleDateString("en-GB")} ${days[now.getDay()]}, ${now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/**
 * Where the mutable sleep-curated parts (profile, notes, core facts) live.
 * New daemons serve the addressable parts map, so session-start owns them
 * ("session-start"); older daemons serve only the legacy fields, so the
 * system prompt keeps carrying them ("system-prompt") — exactly today's
 * behavior, stale copy and duplication included, but no part dropped during
 * rollout.
 */
export type MutablePartsOwner = "session-start" | "system-prompt";

/**
 * Build the SOUL bundle for any session type.
 *
 * Main (A): system-prompt authority keeps the immutable, human-managed parts
 * (SOUL.md, memory-tools.md) plus skills, model instructions, users and time.
 * The mutable sleep-curated parts (profile, notes, core facts) live here only
 * for older daemons; with a parts-capable daemon session-start assembly owns
 * them via the addressable map, read fresh every session (#1869 — kills the
 * double injection and the stale boot copy).
 * Others: identity one-liner + skills + time (non-Main types never carried
 * core files; the old header comment claiming core facts here was stale).
 */
export function buildSoulBundle(type: SessionType, bundle?: SessionSoulBundle | null, mutableOwner: MutablePartsOwner = "session-start"): string | null {
  const parts: string[] = [];

  if (type === "A") {
    const memoryMode = bundle ? "available" : "unavailable";
    const inputs = describeSoulInputs({
      memoryMode,
      abtarsHome: abtarsHome(),
      abtarsRoot: abtarsRoot(),
      abmindHome: abmindHome(),
    });

    if (!bundle) {
      // No memory provider — use default-minimal.md fallback bundle (#1164)
      const fallback = inputs.find(i => i.id === "main.minimal-fallback");
      const minimal = fallback ? readOr(fallback.path) : "";
      if (minimal) parts.push(minimal);
      else parts.push("[SYSTEM] Memory unavailable. Operate without persistent memory.");
    } else if (mutableOwner === "system-prompt") {
      // Older daemon without the parts map: the full legacy bundle. The
      // stale copy and the session-start duplication persist exactly as
      // today — working, and no part dropped during rollout.
      if (bundle!.soul) parts.push(bundle!.soul);
      if (bundle!.profile) parts.push(bundle!.profile);
      if (bundle!.notes) parts.push(bundle!.notes);
      if (bundle!.memoryTools) parts.push(bundle!.memoryTools);
      if (bundle!.coreFacts) parts.push(bundle!.coreFacts);
    } else {
      // Normal: system-prompt-owned parts only. Profile/notes/coreFacts
      // arrive via session-start parts (#1869); pushing them here too would
      // inject every mutable file twice per session (stale + fresh copies).
      if (bundle!.soul) parts.push(bundle!.soul);
      if (bundle!.memoryTools) parts.push(bundle!.memoryTools);
    }

    const skillsCatalog = readOr(join(abtarsHome(), "skills", "skills_catalog.md"));
    if (skillsCatalog) parts.push(skillsCatalog);

    try {
      const registry = loadUsers();
      if (registry.users.length > 0) parts.push(buildUsersBlock(registry));
    } catch (err) { logAndSwallow(TAG, "op", err); }
  } else if (type === "W") {
    const inputs = describeSoulInputs({
      memoryMode: "unavailable",
      abtarsHome: abtarsHome(),
      abtarsRoot: abtarsRoot(),
      abmindHome: abmindHome(),
    });
    const w = inputs.find(i => i.id === "worker.prompt");
    const workerPrompt = w ? readOr(w.path) : "";
    if (workerPrompt) parts.push(workerPrompt);
  } else if (type === "O") {
    const inputs = describeSoulInputs({
      memoryMode: "unavailable",
      abtarsHome: abtarsHome(),
      abtarsRoot: abtarsRoot(),
      abmindHome: abmindHome(),
    });
    const o = inputs.find(i => i.id === "orc.prompt");
    const orcPrompt = o ? readOr(o.path) : "";
    if (orcPrompt) parts.push(orcPrompt);
  } else {
    // Lightweight bundle: identity + skills
    const identity = TYPE_IDENTITY[type];
    if (identity) parts.push(identity);

    // #1786: P answers peer chat with zero tools — the private skills catalog
    // is neither needed nor disclosed to the answering turn.
    if (type !== "P") {
      const skillsCatalog = readOr(join(abtarsHome(), "skills", "skills_catalog.md"));
      if (skillsCatalog) parts.push(skillsCatalog);
    }
  }

  parts.push(buildCurrentTime());

  if (parts.length === 0) {
    logWarn(TAG, "No bundle parts generated");
    return null;
  }

  logInfo(TAG, `Bundle [${type}]: ${parts.length} parts`);
  logDebug(TAG, `Parts: ${parts.map((p, i) => `${i}:${p.length}ch`).join(", ")}`);
  return resolveVariables(parts.join("\n\n---\n\n"));
}

/**
 * #1975: Main's host-owned prompt parts. abtars supplies the skills catalog,
 * users block and time; the abmind Pi extension adds the persona (soul and
 * memory tools). Without a working memory extension the minimal fallback is
 * the only identity available, so it is included then.
 */
export function buildMainHostBundle(memoryAvailable: boolean): string {
  const parts: string[] = [];
  if (!memoryAvailable) {
    const inputs = describeSoulInputs({
      memoryMode: "unavailable",
      abtarsHome: abtarsHome(),
      abtarsRoot: abtarsRoot(),
      abmindHome: abmindHome(),
    });
    const fallback = inputs.find(i => i.id === "main.minimal-fallback");
    const minimal = fallback ? readOr(fallback.path) : "";
    parts.push(minimal || "[SYSTEM] Memory unavailable. Operate without persistent memory.");
  }
  const skillsCatalog = readOr(join(abtarsHome(), "skills", "skills_catalog.md"));
  if (skillsCatalog) parts.push(skillsCatalog);
  try {
    const registry = loadUsers();
    if (registry.users.length > 0) parts.push(buildUsersBlock(registry));
  } catch (err) { logAndSwallow(TAG, "op", err); }
  parts.push(buildCurrentTime());
  return resolveVariables(parts.join("\n\n---\n\n"));
}

function resolveVariables(text: string): string {
  return text.replaceAll("{instance_name}", getInstanceName());
}

/** #1009: Instance identity from peers.json self.name. */
export function getInstanceName(): string {
  try {
    const { loadPeerConfig } = require("./peer-config.js") as typeof import("./peer-config.js");
    const name = loadPeerConfig().self.name;
    if (!name || name === "default") {
      logError(TAG, "Instance name not configured — set self.name in peers.json");
      return "unknown";
    }
    return name;
  } catch { return "unknown"; }
}
