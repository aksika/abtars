/**
 * In-process Pi AgentSession client for coding cards, `/pi run`, supervised
 * workers and remote peer Pi control (#1975 M6). No child process, no RPC,
 * no JSONL: Pi's AgentSession owns the turn, tools and compaction, and this
 * adapter keeps the executor's existing lifecycle contract.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { logDebug, logWarn } from "../logger.js";
import { loadPiModule, resolvePiInstallation } from "../pi-installation.js";
import type { PiModuleSpecifier } from "../pi-installation.js";
import { createAbtarsPiExtension } from "../../utils/abmind-pi-extension.js";
import { buildPolicy } from "../tool-sandbox.js";
import type { PiCoreToolContext } from "../transport/pi-core-tools.js";
import { checkTool } from "../tool-sandbox.js";
import { checkToolAvailability } from "../transport/tool-registry.js";
import type {
  NormalizedPiCompactionResult,
  PiAgentEvent,
  PiProcessTermination,
  PiSessionClient,
  PiSessionState,
  PiUiRequest,
  UiResponseResult,
} from "./pi-client-contract.js";
import type { PiUiReply } from "./types.js";

const TAG = "pi-in-process";

interface PiSessionLike {
  prompt(text: string, options?: Record<string, unknown>): Promise<void>;
  steer(text: string, images?: unknown, options?: Record<string, unknown>): void;
  followUp(text: string, images?: unknown, options?: Record<string, unknown>): void;
  abort(): Promise<void>;
  compact(customInstructions?: string): Promise<Record<string, unknown>>;
  dispose(): void;
  subscribe(listener: (event: { type: string } & Record<string, unknown>) => void): () => void;
  setModel(model: unknown): Promise<void>;
  setThinkingLevel(level: string): void;
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly sessionId: string;
  readonly model?: { provider?: string; id?: string };
  getSessionStats(): Record<string, unknown>;
  getLastAssistantText(): string | undefined;
  bindExtensions(bindings: Record<string, unknown>): Promise<void>;
}

interface PiSessionManagerLike {
  getSessionId(): string;
  getSessionFile(): string | undefined;
  appendCustomEntry?(customType: string, data?: unknown): string;
}

interface PiFactoryLike {
  createAgentSession(options: Record<string, unknown>): Promise<{ session: PiSessionLike }>;
  SessionManager: {
    create(cwd: string, sessionDir?: string, options?: { id?: string }): PiSessionManagerLike;
    open(path: string, sessionDir?: string, cwdOverride?: string): PiSessionManagerLike;
  };
  SettingsManager: { inMemory(settings?: Record<string, unknown>): unknown };
  ModelRuntime: {
    create(options?: Record<string, unknown>): Promise<{
      getModel(provider: string, id: string): unknown;
      getModels(provider?: string): Array<{ provider?: string; id: string }>;
    }>;
  };
  DefaultResourceLoader: new (options: Record<string, unknown>) => { reload(): Promise<void> };
  getAgentDir?: () => string;
}

type PendingUi = {
  resolve(value: string | number | boolean | undefined): void;
};

export class InProcessPiClient implements PiSessionClient {
  private factory: PiFactoryLike | null = null;
  private runtime: Awaited<ReturnType<PiFactoryLike["ModelRuntime"]["create"]>> | null = null;
  private manager: PiSessionManagerLike | null = null;
  private session: PiSessionLike | null = null;
  private settingsManager: unknown = null;
  private readonly eventListeners = new Set<(event: PiAgentEvent) => void>();
  private readonly uiListeners = new Set<(request: PiUiRequest) => void>();
  private readonly terminationListeners = new Set<(event: PiProcessTermination) => void>();
  private readonly pendingUi = new Map<string, PendingUi>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly cwd: string;
  private sessionDir: string | undefined;
  private agentDir: string;
  private principal = "owner";
  private memory = false;
  private closed_ = false;
  private ready_ = false;
  private lastAssistantText = "";
  private lastPrompt = "";
  private extensionFactory: ((pi: unknown) => void) | null = null;

  constructor() {
    this.cwd = process.cwd();
    this.agentDir = join(homedir(), ".pi", "agent");
  }

  get closed(): boolean { return this.closed_; }
  get ready(): boolean { return this.ready_; }
  get pid(): number | undefined { return undefined; }

  onTermination(listener: (event: PiProcessTermination) => void): () => void {
    this.terminationListeners.add(listener);
    return () => { this.terminationListeners.delete(listener); };
  }

  async launch(_command: string, args: string[], cwd: string, env: Record<string, string>): Promise<void> {
    if (this.session !== null) throw new Error("Pi session client is already running");
    this.sessionDir = argValue(args, "--session-dir");
    const sessionId = argValue(args, "--session-id");
    this.principal = env["ABMIND_USER_ID"] ?? "owner";
    this.memory = env["ABMIND_HOOKS_DISABLED"] !== "true";

    const factory = await this.loadFactory();
    this.runtime = await factory.ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    this.agentDir = factory.getAgentDir?.() ?? this.agentDir;
    this.settingsManager = factory.SettingsManager.inMemory({
      cacheWarming: "off",
      // Coding runs are unattended: approval dialogs are surfaced through the
      // headless uiContext, never a terminal.
      defaultProjectTrust: "always",
    });
    this.manager = factory.SessionManager.create(cwd, this.sessionDir, sessionId !== undefined ? { id: sessionId } : undefined);
    // Persist the header before the first turn so the executor's session-file
    // proof sees a real file, exactly as the RPC process did at startup.
    this.manager.appendCustomEntry?.("abtars-session", { initializedAt: Date.now() });
    await this.openSession(factory, this.manager, cwd);
    this.ready_ = true;
    logDebug(TAG, `In-process Pi session ${this.manager.getSessionId()} opened (${cwd})`);
  }

  private async loadFactory(): Promise<PiFactoryLike> {
    if (this.factory !== null) return this.factory;
    const resolved = resolvePiInstallation();
    if (resolved.state !== "compatible") throw new Error(`Pi is unavailable (${resolved.state})`);
    const spec: PiModuleSpecifier = { package: "@earendil-works/pi-coding-agent" };
    const mod = await loadPiModule<Record<string, unknown>>(resolved.installation, spec);
    if (typeof mod.createAgentSession !== "function") throw new Error("Pi has no createAgentSession");
    this.factory = mod as unknown as PiFactoryLike;
    return this.factory;
  }

  private async openSession(factory: PiFactoryLike, manager: PiSessionManagerLike, cwd: string): Promise<void> {
    this.unsubscribers.splice(0).forEach(unsub => unsub());
    this.session?.dispose();
    this.pageTextReset();

    const extensionFactories = [
      ...(this.memory && this.extensionFactory !== null
        ? [{ name: "abmind-memory", factory: this.extensionFactory }]
        : []),
      { name: "abtars-coding-authorization", factory: codingAuthorizationExtension() },
    ];
    const loader = new factory.DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager: this.settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories,
    });
    await loader.reload();

    const customTools = codingCustomTools((request) => this.emitUiRequest(request), () => this.principal);
    const created = await factory.createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime: this.runtime,
      sessionManager: manager,
      settingsManager: this.settingsManager,
      resourceLoader: loader,
      customTools,
    });
    this.session = created.session;
    this.manager = manager;
    this.unsubscribers.push(created.session.subscribe(event => this.onSessionEvent(event)));
    await created.session.bindExtensions({
      mode: "rpc",
      uiContext: headlessUiContext(request => this.emitUiRequest(request)) as never,
      onError: (error: unknown) => this.emitEvent({ type: "extension_error", ...(error as Record<string, unknown>) } as unknown as PiAgentEvent),
    });
    // The abmind extension factory is created after the session manager exists
    // so its host seam can bind this coding session as work.
    if (this.extensionFactory === null && this.memory) {
      this.extensionFactory = createAbtarsPiExtension({
        principalId: this.principal,
        host: {
          session: () => ({
            principalId: this.principal,
            conversationId: manager.getSessionId(),
            purpose: "work" as const,
            origin: "main",
            memory: true,
            serveSleep: false,
          }),
          turn: () => ({ kind: "user" as const, prompt: this.lastPrompt }),
        },
      });
      const reloaded = await this.recreateForExtension(factory, cwd);
      if (reloaded) return;
    }
  }

  /** Re-open once after the extension factory is known, so its tools and
   *  hooks are present in a fresh session. */
  private async recreateForExtension(factory: PiFactoryLike, cwd: string): Promise<boolean> {
    this.session?.dispose();
    this.pageTextReset();
    const sessionId = this.manager?.getSessionId();
    const sessionFile = this.manager?.getSessionFile();
    if (sessionFile !== undefined) {
      this.manager = factory.SessionManager.open(sessionFile, this.sessionDir, cwd);
    } else if (sessionId !== undefined) {
      this.manager = factory.SessionManager.create(cwd, this.sessionDir, { id: sessionId });
    } else {
      return false;
    }
    await this.openSession(factory, this.manager, cwd);
    return true;
  }

  private pageTextReset(): void { this.lastAssistantText = ""; }

  private onSessionEvent(event: { type: string } & Record<string, unknown>): void {
    if (event.type === "message_end") {
      const text = assistantText((event as { message?: unknown }).message);
      if (text.trim() !== "") this.lastAssistantText = text;
    }
    this.emitEvent(event as PiAgentEvent);
  }

  private emitEvent(event: PiAgentEvent): void {
    for (const listener of this.eventListeners) {
      try { listener(event); } catch (error: unknown) { logWarn(TAG, `Event listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  private emitUiRequest(request: PiUiRequest): void {
    for (const listener of this.uiListeners) {
      try { listener(request); } catch (error: unknown) { logWarn(TAG, `UI listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  async getState(): Promise<PiSessionState> {
    if (this.session === null || this.manager === null) throw new Error("Pi session is not open");
    const model = this.session.model;
    return {
      sessionId: this.manager.getSessionId(),
      ...(this.manager.getSessionFile() !== undefined ? { sessionFile: this.manager.getSessionFile() } : {}),
      isStreaming: this.session.isStreaming,
      isCompacting: this.session.isCompacting,
      ...(model?.provider !== undefined && model.id !== undefined ? { model: { provider: model.provider, id: model.id } } : {}),
    };
  }

  async prompt(text: string): Promise<void> {
    this.lastPrompt = text;
    await this.requireSession().prompt(text);
  }
  async steer(text: string): Promise<void> { this.requireSession().steer(text); }
  async followUp(text: string): Promise<void> { this.lastPrompt = text; this.requireSession().followUp(text); }
  async abort(): Promise<void> { await this.requireSession().abort(); }

  async getAvailableModels(): Promise<Array<{ provider: string; id: string }>> {
    if (this.runtime === null) return [];
    return this.runtime.getModels().map(model => ({ provider: model.provider ?? "", id: model.id }));
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    if (this.runtime === null) throw new Error("Pi runtime is not ready");
    const model = this.runtime.getModel(provider, modelId);
    if (model === undefined) throw new Error(`Pi model not found: ${provider}/${modelId}`);
    await this.requireSession().setModel(model);
  }

  async setThinkingLevel(level: string): Promise<void> { this.requireSession().setThinkingLevel(level); }
  async getLastAssistantText(): Promise<string | null> {
    const text = this.session?.getLastAssistantText() ?? this.lastAssistantText;
    return text === "" ? null : text;
  }
  async getSessionStats(): Promise<Record<string, unknown>> {
    return this.session?.getSessionStats() ?? {};
  }

  async respondToUi(requestId: string, value: PiUiReply): Promise<UiResponseResult> {
    if (this.closed_) return { ok: false, delivery: "not_written", error: "closed" };
    const toolResolver = pendingAsk.get(requestId);
    if (toolResolver !== undefined) {
      pendingAsk.delete(requestId);
      toolResolver(value === null ? undefined : value);
      return { ok: true, delivery: "written_unacknowledged" };
    }
    const pending = this.pendingUi.get(requestId);
    if (pending === undefined) return { ok: false, delivery: "not_written", error: "unknown_request" };
    this.pendingUi.delete(requestId);
    pending.resolve(value === null ? undefined : value);
    return { ok: true, delivery: "written_unacknowledged" };
  }

  async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
    if (this.factory === null) throw new Error("Pi factory is not ready");
    const manager = this.factory.SessionManager.open(sessionFile, this.sessionDir, this.cwd);
    await this.openSession(this.factory, manager, this.cwd);
    return { cancelled: false };
  }

  async compact(customInstructions?: string): Promise<NormalizedPiCompactionResult> {
    const result = await this.requireSession().compact(customInstructions);
    return {
      summary: typeof result["summary"] === "string" ? result["summary"] : "",
      firstKeptEntryId: typeof result["firstKeptEntryId"] === "string" ? result["firstKeptEntryId"] : "",
      tokensBefore: typeof result["tokensBefore"] === "number" ? result["tokensBefore"] : 0,
      ...(typeof result["estimatedTokensAfter"] === "number" ? { estimatedTokensAfter: result["estimatedTokensAfter"] } : {}),
    };
  }

  subscribe(listener: (event: PiAgentEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onUiRequest(listener: (request: PiUiRequest) => void): () => void {
    this.uiListeners.add(listener);
    return () => { this.uiListeners.delete(listener); };
  }

  async close(): Promise<void> {
    if (this.closed_) return;
    this.closed_ = true;
    this.ready_ = false;
    for (const unsub of this.unsubscribers.splice(0)) {
      try { unsub(); } catch { /* best effort */ }
    }
    this.session?.dispose();
    this.session = null;
    for (const pending of this.pendingUi.values()) pending.resolve(undefined);
    this.pendingUi.clear();
    const event: PiProcessTermination = { kind: "exit", code: null, signal: null };
    for (const listener of this.terminationListeners) {
      try { listener(event); } catch { /* best effort */ }
    }
    this.terminationListeners.clear();
    this.eventListeners.clear();
    this.uiListeners.clear();
  }

  async closeAndWait(_timeoutMs?: number): Promise<void> {
    await this.close();
  }

  private requireSession(): PiSessionLike {
    if (this.session === null) throw new Error("Pi session is not open");
    return this.session;
  }
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index !== -1 && index + 1 < args.length ? args[index + 1] : undefined;
}

function assistantText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => (
      typeof block === "object" && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ))
    .map(block => block.text)
    .join("");
}

function codingAuthorizationExtension() {
  return (pi: { on(event: "tool_call", handler: (event: { toolName?: unknown }) => unknown): void }): void => {
    const policy = buildPolicy("owner", { allowedTools: ["*"] });
    const fakeContext = { sandboxPolicy: policy } as unknown as PiCoreToolContext;
    pi.on("tool_call", (event) => {
      const name = typeof event.toolName === "string" ? event.toolName : "";
      const tool = checkTool(name, policy);
      if (!tool.allowed) return { block: true, reason: tool.reason ?? "tool not allowed" };
      const available = checkToolAvailability(name, fakeContext);
      if (!available.allowed) return { block: true, reason: available.reason ?? "tool unavailable" };
      return undefined;
    });
  };
}

function codingCustomTools(emit: (request: PiUiRequest) => void, principal: () => string) {
  return [
    {
      name: "tell_orc",
      label: "Tell Orc",
      description: "Report one consequential finding to Orc and continue working.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["message"],
        properties: { message: { type: "string", minLength: 1, maxLength: 1000 } },
      },
      async execute(_id: string, params: Record<string, unknown>) {
        const message = typeof params["message"] === "string" ? params["message"].trim() : "";
        return {
          content: [{ type: "text" as const, text: message ? "Notification submitted to Orc; continue working." : "Error: message must contain text." }],
          details: { protocol: 1, kind: "tell_orc", submitted: message.length > 0, principal: principal() },
        };
      },
    },
    {
      name: "ask_orc",
      label: "Ask Orc",
      description: "Ask Orc a question and wait for the answer.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["question"],
        properties: { question: { type: "string", minLength: 1, maxLength: 2000 } },
      },
      async execute(_id: string, params: Record<string, unknown>) {
        const question = typeof params["question"] === "string" ? params["question"].trim() : "";
        if (!question) return { content: [{ type: "text" as const, text: "Error: question must contain text." }], details: {} };
        const id = `ask_orc_${randomUUID()}`;
        const answer = await new Promise<string | number | boolean | undefined>((resolve) => {
          emit({ type: "extension_ui_request", id, method: "input", title: "Orc", placeholder: question });
          // The headless UI resolver is installed by the client's respondToUi.
          pendingAsk.set(id, resolve);
        });
        pendingAsk.delete(id);
        return { content: [{ type: "text" as const, text: typeof answer === "string" ? answer : "(no answer)" }], details: {} };
      },
    },
  ];
}

const pendingAsk = new Map<string, (value: string | number | boolean | undefined) => void>();

function headlessUiContext(emit: (request: PiUiRequest) => void): Record<string, unknown> {
  const ask = (method: "select" | "confirm" | "input" | "editor", title: string, detail?: Record<string, unknown>): Promise<unknown> => {
    const id = `ui_${randomUUID()}`;
    return new Promise((resolve) => {
      pendingAsk.set(id, resolve);
      emit({
        type: "extension_ui_request",
        id,
        method,
        title,
        ...(method === "select" ? { options: (detail?.["options"] as string[]) ?? [] } : {}),
        ...(method === "confirm" ? { message: (detail?.["message"] as string) ?? "" } : {}),
        ...(method === "input" ? { placeholder: detail?.["placeholder"] as string | undefined } : {}),
        ...(method === "editor" ? { prefill: detail?.["prefill"] as string | undefined } : {}),
      } as PiUiRequest);
    });
  };
  return {
    select: (title: string, options: string[]) => ask("select", title, { options }),
    confirm: (title: string, message: string) => ask("confirm", title, { message }),
    input: (title: string, placeholder?: string) => ask("input", title, { placeholder }),
    editor: (title: string, prefill?: string) => ask("editor", title, { prefill }),
    notify: (message: string, type?: string) => emit({ type: "extension_ui_request", id: `ui_${randomUUID()}`, method: "notify", message, ...(type ? { notifyType: type } : {}) } as PiUiRequest),
    setStatus: (statusKey: string, statusText: string | undefined) => emit({ type: "extension_ui_request", id: `ui_${randomUUID()}`, method: "setStatus", statusKey, statusText } as PiUiRequest),
    setWidget: (widgetKey: string, widgetLines: string[] | undefined) => emit({ type: "extension_ui_request", id: `ui_${randomUUID()}`, method: "setWidget", widgetKey, widgetLines } as PiUiRequest),
    setTitle: (title: string) => emit({ type: "extension_ui_request", id: `ui_${randomUUID()}`, method: "setTitle", title } as PiUiRequest),
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    onTerminalInput: () => () => {},
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
  };
}
