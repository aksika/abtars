/**
 * Common interface for communicating with kiro-cli.
 * Both ACP and tmux transports implement this contract.
 */

import type { ToolExecutionScope } from "../tasks/task-package.js";

/**
 * Per-call request metadata threaded from the pipeline through to the
 * transport. `userId` replaces the previous positional 4th argument so call-site
 * readability and tool-execution delivery are preserved.
 */
export interface PromptRequestContext {
  userId?: string;
  /** #1552: trusted session type from Spin's allocated ManagedSession. Never
   *  selectable by model arguments; transports may use it to scope tools. */
  sessionType?: import("../spin-types.js").SessionType;
  /** #1445: execution ID for Pi-core host correlation. */
  executionId?: string;
  /** #1506: caller-owned absolute execution deadline. */
  deadlineAt?: number;
  /** #1611: maximum provider silence for this call. When omitted, transports
   * retain their normal default. Dreamy supplies its remaining provider window
   * so a long logical step is not clipped by the unrelated 180s default. */
  providerInactivityTimeoutMs?: number;
  /**
   * #1338: call-local observer for live TUI output mirroring. Set by Spin per
   * model call/round; transports invoke it alongside existing transport-wide
   * callbacks. Never alters execution, ownership, or results.
   */
  outputObserver?: import("../session-output-feed.js").OutputObserver;
  /** #1335: structured current turn components for Direct API cache-stable assembly. */
  directContextTurn?: {
    rawUserText: string;
    volatileBlocks: ReadonlyArray<{ kind: string; content: string }>;
  };
  /** #1444: execution telemetry scope for provider-call correlation. */
  executionTelemetry?: import("../execution-telemetry.js").ExecutionTelemetryScope;
  /** #1975: host facts for the Pi extension's memory hooks. Raw text is the
   * inbound user text before abtars-added context; memory is off for group,
   * guest and skill-isolated turns. */
  hostTurn?: {
    kind: "user" | "scheduled" | "synthetic";
    rawText: string;
    /** Historical text to archive when it differs from the live prompt. */
    captureText?: string;
    /** Whether this turn may recall/capture. */
    memory: boolean;
    /** Whether the session may use memory at all. This decides whether the
     *  extension is loaded; `memory` above decides each turn. */
    sessionMemory?: boolean;
    /** Configured automatic-write owner; the sender stays the message author. */
    owner?: string;
    recallObserver?: (packet: import("../abmind-client-contract.js").OwnedRecallPacketLike) => void;
  };
  /** #1502 Task 10: task-local cwd/env; never mutate process.env. */
  executionScope?: ToolExecutionScope;
  /**
   * #1786: per-execution sandbox override from Spin (`spec.tools`). When
   * present the transport must prefer it over its constructed default for
   * both tool schema presentation and dispatch. A transport that cannot
   * honor it must reject before generation.
   */
  sandboxPolicy?: import("../tool-sandbox.js").SandboxPolicy;
  /** #1480: Orc invocation context for durable project ownership fencing. */
  orcContext?: import("../orc-project/orc-project-contracts.js").OrcInvocationContextV2;
  /** #1850: trusted worker origin descriptor for relay containment, resolved
   *  at dispatch for card-backed worker turns; absent elsewhere. */
  workOrigin?: import("./tool-registry.js").WorkOrigin;
  /** #1680: host-owned one-shot turn control for the bound Orc turn. The Pi
   *  transport stops the active turn when its durable intent completes; other
   *  transports carry it unchanged so the same signal reaches every adapter. */
  orcTurnControl?: import("../orc-project/orc-project-contracts.js").OrcTurnControl;
  /** #1680: policy-derived prompt-round bound for the bound Orc turn. When
   *  present it overrides transport defaults so contract authoring stays at
   *  its narrow 3-round ceiling while execution turns keep the wide bound. */
  maxPromptRounds?: number;
  /** #1629: trusted authorization mode derived by Spin from durable Kanban
   *  provenance. Optional so callers outside Spin fail closed at the
   *  ActionGate default; production Spin executions always set it. */
  authorizationMode?: import("../action-gate.js").ToolAuthorizationMode;
}

export interface RuntimeUsageSnapshot {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** #1619: session-scoped reasoning effort vocabulary (abtars subset of Pi's). */
export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh";

/** #1619: typed stream delta emitted by transports to shared consumers. */
export interface OutputDelta {
  kind: "text" | "thinking";
  text: string;
}

/** #1619: requested vs Pi-clamped effective reasoning level. */
export interface ReasoningEffortState {
  requested: ReasoningEffort;
  effective: ReasoningEffort;
}

export interface RuntimeStatusSnapshot {
  route?: import("../transport-config.js").ExecutionRoute;
  provider?: string;
  model?: string;
  contextPercent?: number;
  contextWindow?: number;
  autoCompaction?: boolean;
  reasoning?: "off" | "low" | "medium" | "high" | "xhigh" | "default";
  /** #1619: requested level when Pi clamped it to a different effective value. */
  reasoningRequested?: ReasoningEffort;
  lastTurnUsage?: RuntimeUsageSnapshot;
}

export interface IKiroTransport {
  /** Initialize the transport (spawn process, verify tmux session, etc.) */
  initialize(): Promise<void>;

  /**
   * Send a prompt to Kiro and return the complete response text.
   * For ACP: sends session/prompt and collects streaming chunks.
   * For tmux: sends via send-keys and polls capture-pane for output.
   * For Pi-core: rebuilds context from abmind (bounded by the durable
   * intent's before-message cursor when durable) and appends the current
   * augmented turn on top exactly once (#1529).
   */
  sendPrompt(
    sessionKey: string,
    message: string,
    image?: { mime: string; base64: string },
    context?: PromptRequestContext,
  ): Promise<string>;

  /** Reset/recreate the session for a given chat. */
  resetSession(sessionKey: string): Promise<void>;

  /** Send Ctrl+C interrupt to the running Kiro CLI process. */
  sendInterrupt(reason?: string): Promise<void>;

  /**
   * Queue an instruction on the active Pi execution, when supported. #1531:
   * per-lease acknowledgement — resolves only when the supplied lease reaches
   * a terminal backend acknowledgement, never the execution-wide latch, and
   * never returns response text.
   */
  steer?(content: string, lease: import("../spin-types.js").InstructionLease): Promise<void>;

  /** Queue a follow-up on the active Pi execution, when supported. Same per-lease acknowledgement contract. */
  followUp?(content: string, lease: import("../spin-types.js").InstructionLease): Promise<void>;

  /** Clean up resources (kill processes, etc.) */
  destroy(): void;

  /** Whether this transport is currently operational. */
  readonly isReady: boolean;

  /** Callback fired once when transport becomes operational. */
  onReady?: () => void;

  /** Context window usage percentage (0-100). Returns -1 if unknown/unsupported. */
  readonly contextPercent: number;

  /** Clean answer text from last response (stripped of tool output/noise). Empty if not available. */
  readonly answerOnly: string;

  /** Tool calls that succeeded (no error) in the last complete(). 0 if transport doesn't run tools. */
  readonly toolCallsSucceeded: number;

  /** Cumulative text delivered via intermediate streaming (for tail detection). Empty if not available. */
  readonly intermediateDeliveredText: string;

  /** Optional callback for streaming intermediate response chunks. Set by pipeline per-message. */
  onIntermediateResponse?: (text: string) => void;

  /** Optional callback fired at the start of each tool call. Passes tool name. Set by pipeline per-message. */
  onToolCallStart?: (toolName: string) => void;

  /** Optional callback fired when pre-tool text should be delivered before tool execution. */
  onSegmentBreak?: (text: string) => void | Promise<void>;

  /** #1619: typed live output deltas (text + thinking) for shared consumers. */
  onOutputDelta?: (event: OutputDelta) => void;

  /**
   * #1619: change the attached session's reasoning effort. Resolves against
   * the transport's model capability/clamping semantics and returns the
   * requested/effective pair. Optional: transports without runtime effort
   * support omit it and commands must report unsupported, never pretend.
   */
  setReasoningEffort?(level: ReasoningEffort): ReasoningEffortState;

  /** #1619: invalidate measured context usage (reset/compaction). */
  invalidateContextUsage?(): void;

  /** Transport-specific slash commands (e.g. /usage for kiro, /stats for gemini). */
  readonly transportCommands: string[];

  /** Get runtime status snapshot. Implementations return route/provider/model info. */

  /** Execute a transport-specific command. Returns output text. */
  executeCommand?(cmd: string): Promise<string>;

  /** Self-heal check — called by heartbeat. Transport detects and recovers from stuck states. */
  healthCheck?(): Promise<void>;

  /** Restart the CLI session (tmux-only). No-op if not supported. */
  restartSession?(workingDir: string, model?: string): Promise<void>;

  /** Hot-swap provider+model (API transports only). */
  switchProvider?(opts: { provider?: string; endpoint: string; apiKey?: string; model: string; maxContext: number; policy: unknown }): void;

  /** Temporarily override model API timeout for next call(s). null resets to config default. */
  setTimeoutOverride?(ms: number | null): void;

  /** Temporarily override max tool rounds (circuit breaker) for next call(s). null resets to config default. */
  setMaxToolRoundsOverride?(n: number | null): void;

  /** Token usage from the last completed provider call (legacy consumers). */
  lastUsage?(): RuntimeUsageSnapshot | null;

  /** Read-only status projection for operator-facing surfaces such as TUI. */
  getRuntimeStatus?(): RuntimeStatusSnapshot;
}
