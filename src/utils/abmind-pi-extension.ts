/**
 * Structural access to abmind's Pi extension. abtars takes no npm dependency
 * on abmind and imports no implementation at build time; the installed
 * package is reached through the existing lazy loader.
 */

import { abmind } from "./abmind-lazy.js";
import type { OwnedRecallPacketLike } from "../components/abmind-client-contract.js";

export interface AbmindPiSessionHost {
  principalId: string;
  conversationId?: string;
  generation?: number;
  purpose?: "conversation" | "work";
  origin?: string;
  memory?: boolean;
  serveSleep?: boolean;
  personaTransform?: (text: string) => string;
}

export interface AbmindPiTurnHost {
  kind: "user" | "scheduled" | "synthetic";
  prompt: string;
  /** Text to archive when it differs from the live prompt. */
  captureText?: string;
  /** Per-turn memory admission (group/guest/skill turns stay out). */
  memory?: boolean;
  /** Configured automatic-write owner; the sender stays the message author. */
  owner?: string;
  recallObserver?: (packet: OwnedRecallPacketLike) => void;
}

export interface AbmindPiHostProvider {
  session(ctx: unknown): AbmindPiSessionHost;
  turn?(ctx: unknown, event: { messageType: "user" | "custom"; prompt?: string }): AbmindPiTurnHost;
}

export interface AbmindPiSleepRequest {
  prompt: string;
  deadline: number;
  proposalOnly: boolean;
  signal: AbortSignal;
}

export interface AbmindPiSleepEvent {
  type: "lease_opened" | "waiting_for_lease" | "lease_lost" | "request" | "completed" | "failed" | "stopped";
  runId?: string;
  stepId?: string;
  reason?: string;
}

export type AbmindPiSleepResult = string | { text: string; outcome?: string };

export interface AbmindPiExtensionOptions {
  host?: AbmindPiHostProvider;
  principalId?: string;
  sessionContextMaxChars?: number;
  sleepRunner?: (request: AbmindPiSleepRequest) => Promise<AbmindPiSleepResult>;
  /** Host-owned daemon client; the extension reuses it instead of opening a
   *  second default-socket connection. */
  client?: unknown;
  /** Late-bound client getter for hosts whose daemon connection composes
   *  after the first extension session. */
  getClient?: () => unknown;
  remote?: boolean;
  onSleepEvent?: (event: AbmindPiSleepEvent) => void;
  /** Successful explicit memory_recall packets, for answer-support evidence. */
  onRecallDelivered?: (packet: OwnedRecallPacketLike) => void;
}

export type AbmindPiExtensionFactory = (pi: unknown) => void;

interface AbmindPiModule {
  createAbmindPiExtension?: (options: AbmindPiExtensionOptions) => AbmindPiExtensionFactory;
}

/** Build the extension factory, or null when the installed abmind is older
 * than the Pi extension surface. */
export function createAbtarsPiExtension(options: AbmindPiExtensionOptions): AbmindPiExtensionFactory | null {
  const mod = abmind() as unknown as AbmindPiModule | null;
  const create = mod?.createAbmindPiExtension;
  if (typeof create !== "function") return null;
  return create(options);
}
