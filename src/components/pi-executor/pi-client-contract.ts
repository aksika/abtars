/**
 * Pi session client contract used by the executor host and every in-process
 * coding/worker consumer. The implementation is the in-process AgentSession
 * adapter; no subprocess RPC surface remains.
 */

import type { ExtensionError, RpcEventListener, RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import type { PiUiReply } from "./types.js";

/** Compatibility error shape for executor branches that inspect a code. */
export class PiRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PiRpcError";
    this.code = code;
  }
}

export type PiProcessTermination =
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "error"; error: Error };

export type PiAgentEvent =
  | Parameters<RpcEventListener>[0]
  | ({ type: "extension_error" } & ExtensionError);

export interface NormalizedPiCompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  estimatedTokensAfter?: number;
}

export interface PiSessionState {
  sessionId: string;
  sessionFile?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  model?: { provider: string; id: string };
}

export interface UiResponseResult {
  ok: boolean;
  delivery: "written_unacknowledged" | "not_written";
  error?: string;
}

/** Structural slice of Pi's extension runner needed for session teardown.
 *  `AgentSession.dispose()` invalidates extensions without emitting
 *  `session_shutdown`; the owner must emit it first so extension-held
 *  resources (memory session, sleep lease) are released. */
export interface PiSessionShutdownEmitter {
  emit(event: { type: "session_shutdown"; reason: string }): Promise<unknown>;
}

export interface PiSessionLifecycle {
  readonly extensionRunner?: PiSessionShutdownEmitter;
}

/** Emit `session_shutdown` before the session is disposed. Best effort: a
 *  teardown failure must not block the replacement session or process exit. */
export async function emitPiSessionShutdown(session: PiSessionLifecycle): Promise<void> {
  try {
    await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
  } catch {
    // The session is already being torn down; extension cleanup is best effort.
  }
}

/** The client surface the executor and coding service consume. */
export interface PiSessionClient {
  readonly closed: boolean;
  readonly ready: boolean;
  readonly pid: number | undefined;
  onTermination(listener: (event: PiProcessTermination) => void): () => void;
  launch(command: string, args: string[], cwd: string, env: Record<string, string>): Promise<void>;
  getState(): Promise<PiSessionState>;
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  getAvailableModels(): Promise<Array<{ provider: string; id: string }>>;
  setModel(provider: string, modelId: string): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  getLastAssistantText(): Promise<string | null>;
  getSessionStats(): Promise<Record<string, unknown>>;
  respondToUi(requestId: string, value: PiUiReply): Promise<UiResponseResult>;
  switchSession(sessionFile: string): Promise<{ cancelled: boolean }>;
  compact(customInstructions?: string): Promise<NormalizedPiCompactionResult>;
  subscribe(listener: (event: PiAgentEvent) => void): () => void;
  onUiRequest(listener: (request: RpcExtensionUIRequest) => void): () => void;
  close(): Promise<void>;
  closeAndWait(timeoutMs?: number): Promise<void>;
}

export type PiUiRequest = RpcExtensionUIRequest;
