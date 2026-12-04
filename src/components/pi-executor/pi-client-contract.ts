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
