/**
 * Epic 37 / Lane B — abtars on the Pi extension, final E2E.
 *
 * Real abmind service/client and the real abtars Telegram reaction path; the
 * Pi API is the host seam test double, as in the abmind extension tests. The
 * model is scripted by invoking the registered tools directly. A scratch
 * database is used by default; ABMIND_LIVE_DB can point at a read-only live
 * database and is copied with SQLite's backup API before any write.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Database } from "better-sqlite3";
import {
  AbmindClient,
  AbmindService,
  EmbeddedTransport,
  MEMORY_CONFIG_DEFAULTS,
  MemoryManager,
  SHARED_TOOL_DEFINITIONS,
  buildRecallProjection,
  createAbmindPiExtension,
  ownedRefKey,
} from "abmind";
import type { ExecutionIdentity } from "abmind";
import { createClientRuntime } from "../../components/memory-runtime.js";
import { publishAnswerRecord, resolveReactionAnswer } from "../../components/answer-evidence.js";
import { getToolDefinitions } from "../../components/transport/tool-registry.js";
import type { PipelineDeps } from "../../components/message-pipeline.js";
import type { IKiroTransport } from "../../components/transport/kiro-transport.js";
import { TelegramAdapter, type TelegramAdapterConfig, type TelegramAdapterDeps } from "../../platforms/telegram/telegram-adapter.js";

const PRINCIPAL = "lane-b-owner";
const OTHER = "lane-b-other";

let capturedApi: Record<string, ReturnType<typeof vi.fn>> | null = null;
const TelegramPollerMock: { _handler?: (update: unknown) => Promise<void> } = {};

vi.mock("../../platforms/telegram/telegram-api.js", () => ({
  TelegramApi: vi.fn(function () {
    const api = {
      getMe: vi.fn().mockResolvedValue({ username: "lane-b-bot" }),
      setMyCommands: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue(1),
      sendChatAction: vi.fn().mockResolvedValue(undefined),
      setMessageReaction: vi.fn().mockResolvedValue(undefined),
      getFile: vi.fn().mockResolvedValue({ file_path: "voice/file.ogg" }),
      downloadFile: vi.fn().mockResolvedValue(Buffer.from("audio")),
      sendVoice: vi.fn().mockResolvedValue(undefined),
      answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
      getUpdates: vi.fn().mockResolvedValue([]),
    };
    capturedApi = api;
    return api;
  }),
}));

vi.mock("../../components/user-registry.js", () => ({
  loadUsers: () => ({
    users: [
      { userId: PRINCIPAL, role: "master", maxClass: 3, tools: ["all"], platforms: { telegram: 42 } },
      { userId: OTHER, role: "guest", maxClass: 1, tools: [], platforms: { telegram: 999 } },
    ],
    byPlatformId: new Map([
      ["telegram:42", { userId: PRINCIPAL, role: "master", maxClass: 3, tools: ["all"], platforms: { telegram: 42 } }],
      ["telegram:999", { userId: OTHER, role: "guest", maxClass: 1, tools: [], platforms: { telegram: 999 } }],
    ]),
    byUserId: new Map([
      [PRINCIPAL, { userId: PRINCIPAL, role: "master", maxClass: 3, tools: ["all"], platforms: { telegram: 42 } }],
      [OTHER, { userId: OTHER, role: "guest", maxClass: 1, tools: [], platforms: { telegram: 999 } }],
    ]),
  }),
}));

vi.mock("../../platforms/telegram/telegram-poller.js", () => ({
  TelegramPoller: vi.fn(function (this: unknown, _api: unknown, _timeout: number, handler: (update: unknown) => Promise<void>) {
    TelegramPollerMock._handler = handler;
    return { start: vi.fn(), stop: vi.fn() };
  }),
}));

type Handler = (event: any, ctx: any) => any;

class FakePi {
  readonly handlers = new Map<string, Handler[]>();
  readonly tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> = [];
  on(event: string, handler: Handler): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {};
  }
  registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }): void {
    this.tools.push(tool);
  }
  async emit(event: string, payload: any, ctx: any): Promise<any> {
    let last: any;
    for (const handler of this.handlers.get(event) ?? []) last = await handler(payload, ctx);
    return last;
  }
}

function toolText(result: unknown): string {
  if (typeof result === "string") return result;
  const blocks = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
  if (Array.isArray(blocks)) return blocks.map((block) => block.text ?? "").join("");
  return JSON.stringify(result);
}

function context(sessionId = "lane-b-session"): any {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => ({}),
    },
  };
}

function identity(executionId: string): ExecutionIdentity {
  return {
    principalId: PRINCIPAL,
    conversationId: "lane-b-conversation",
    executionId,
    host: "abtars",
    origin: "main",
    purpose: "conversation",
    automaticWriteOwner: PRINCIPAL,
  };
}

function mockTransport(): IKiroTransport {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    sendPrompt: vi.fn().mockResolvedValue("response"),
    resetSession: vi.fn().mockResolvedValue(undefined),
    sendInterrupt: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    transportCommands: [],
    get isReady() { return true; },
    get contextPercent() { return -1; },
    get answerOnly() { return ""; },
    get toolCallsSucceeded() { return 0; },
    get intermediateDeliveredText() { return ""; },
  };
}

function reactionUpdate(messageId: number, userId: number, emoji = "❤️", oldEmoji?: string): unknown {
  return {
    update_id: messageId,
    message_reaction: {
      chat: { id: 42, type: "private" },
      user: { id: userId, first_name: userId === 42 ? "Owner" : "Guest" },
      message_id: messageId,
      new_reaction: [{ type: "emoji", emoji }],
      old_reaction: oldEmoji === undefined ? [] : [{ type: "emoji", emoji: oldEmoji }],
      date: Math.floor(Date.now() / 1000),
    },
  };
}

describe("Lane B — abtars on the Pi extension", () => {
  let dir: string;
  let manager: MemoryManager;
  let db: Database;
  let service: AbmindService;
  let client: AbmindClient;
  let liveDb: string | null = null;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lane-b-"));
    const memoryDir = join(dir, "memory");
    mkdirSync(memoryDir, { recursive: true });
    liveDb = process.env["ABMIND_LIVE_DB"] ?? null;
    if (liveDb !== null && existsSync(liveDb)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        if (existsSync(`${liveDb}${suffix}`)) copyFileSync(`${liveDb}${suffix}`, join(memoryDir, `memory.db${suffix}`));
      }
    }
    process.env["ABMIND_USER_ID"] = PRINCIPAL;
    process.env["ABMIND_HOME"] = join(dir, "home");
    mkdirSync(process.env["ABMIND_HOME"]!, { recursive: true });
    writeFileSync(join(process.env["ABMIND_HOME"]!, "manifest.json"), JSON.stringify({ encryptionUser: PRINCIPAL }));
    manager = new MemoryManager({ ...MEMORY_CONFIG_DEFAULTS, memoryDir }, { ownerSnapshot: PRINCIPAL });
    await manager.initialize({ skipEmbeddingCheck: true });
    db = (manager as unknown as { db: Database }).db;
    service = new AbmindService({
      serverInstanceId: "lane-b",
      mode: "embedded",
      manager,
      operational: null,
      requestLedgerDb: db,
      lifecycleWriteOwners: [PRINCIPAL],
    });
    client = new AbmindClient(new EmbeddedTransport(service, {
      principalId: PRINCIPAL,
      role: "local_user",
      grantedDomains: new Set(["system", "private", "operational"]),
      authenticatedBy: "embedded",
    }));
    await client.negotiate();
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    manager?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env["ABMIND_USER_ID"];
    delete process.env["ABMIND_HOME"];
  });

  it("B1 stores metadata and recalls through the canonical Pi tools, and records answer support", async () => {
    const pi = new FakePi();
    const delivered: string[] = [];
    createAbmindPiExtension({
      client,
      host: {
        session: () => ({
          principalId: PRINCIPAL,
          conversationId: "lane-b-conversation",
          purpose: "conversation",
          origin: "main",
          serveSleep: false,
        }),
        turn: () => ({ kind: "user", prompt: "Remember the harbor plan and then search it." }),
      },
      onRecallDelivered: (packet) => {
        for (const item of packet.items) delivered.push(ownedRefKey(item.ref));
        publishAnswerRecord({
          platform: "telegram",
          channelId: "42",
          principal: PRINCIPAL,
          sessionId: "lane-b-session",
          executionId: "b1",
          support: packet.items.map((item) => ownedRefKey(item.ref)),
          messageIds: ["9001"],
        });
      },
    })(pi as never);

    expect(pi.tools.map((tool) => tool.name).sort()).toEqual(
      SHARED_TOOL_DEFINITIONS.map((definition) => definition.name).sort(),
    );
    const abtarsTools = getToolDefinitions().map((tool) => tool.name);
    for (const name of ["memory_store", "memory_recall", "memory_correct"]) {
      expect(abtarsTools).not.toContain(name);
    }

    const ctx = context();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await pi.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "Remember the harbor plan and then search it.",
      systemPrompt: "BASE",
    }, ctx);

    const store = pi.tools.find((tool) => tool.name === "memory_store")!;
    const storedText = await store.execute("b1-store", {
      text: "The owner's harbor plan is to build the north pier ferry terminal.",
      original: "The owner's harbor plan is to build the north pier ferry terminal.",
      memoryType: "goal",
      emotionScore: 3,
      emotionTags: ["hope"],
      confidence: 4,
      topic: "harbor-project",
      keywords: ["harbor", "ferry", "terminal"],
      importance: ["milestone"],
    });
    expect(JSON.parse(toolText(storedText))).toMatchObject({ stored: true });
    const stored = db.prepare(
      "SELECT id, memory_type, emotion_score, topic, keywords, importance_flags FROM long_term_memories WHERE user_id = ? ORDER BY id DESC LIMIT 1",
    ).get(PRINCIPAL) as Record<string, unknown>;
    expect(stored).toMatchObject({ memory_type: "goal", emotion_score: 3, topic: "harbor-project" });
    expect(JSON.parse(stored["keywords"] as string)).toEqual(expect.arrayContaining(["harbor", "ferry"]));
    expect(JSON.parse(stored["importance_flags"] as string)).toContain("milestone");

    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);
    const recall = pi.tools.find((tool) => tool.name === "memory_recall")!;
    const recalled = toolText(await recall.execute("b1-recall", { keywords: ["harbor", "ferry"] }));
    expect(recalled).toContain("north pier ferry terminal");
    expect(delivered.length).toBeGreaterThan(0);

    await pi.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "Stored and recalled the harbor plan." }] },
      toolResults: [],
    }, ctx);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    const conversation = await client.privateMemory.getRecentConversation({
      userId: PRINCIPAL, since: 0, limit: 20,
    });
    expect(conversation.some((row) => row.role === "user" && row.content.includes("harbor plan"))).toBe(true);
    expect(conversation.some((row) => row.role === "assistant" && row.content.includes("Stored and recalled"))).toBe(true);
    const answer = await resolveReactionAnswer("telegram", "42", "9001");
    expect(answer?.support).toContain(delivered[0]);
  }, 90_000);

  it("B2 applies an owner reaction, ignores redelivery, a non-owner reaction and an abmind outage", async () => {
    const runtime = createClientRuntime(client);
    const transport = mockTransport();
    const conversationBuffer = { push: vi.fn(), drain: vi.fn().mockReturnValue(null), clear: vi.fn() };
    const pipeline = {
      transport,
      codingMode: { has: () => false, getTransport: () => null },
      memoryRuntime: runtime,
      memoryConfig: { memoryEnabled: true, memoryDir: join(dir, "memory") },
      nlmConfig: { enabled: false },
      idleSave: { reset: vi.fn(), save: vi.fn(), getTimers: () => new Map(), clearAll: vi.fn() },
      conversationBuffer,
      config: { agentTransport: "tmux", workingDir: "/tmp" },
      startedAt: Date.now(),
      sttConfig: null,
      ttsConfig: null,
      sessionManager: { getActiveSessionId: () => "lane-b-session", getActiveSession: () => ({ id: "lane-b-session", type: "A", paused: false }) },
      updateCtxStart: vi.fn(),
    } as unknown as PipelineDeps;
    const deps: TelegramAdapterDeps = {
      pipeline,
      conversationBuffer: conversationBuffer as never,
      transport,
      memoryRuntime: runtime,
      sessionManager: { getActiveSessionId: () => "lane-b-session" } as never,
    };
    const adapter = new TelegramAdapter({
      botToken: "lane-b-token",
      allowedUserIds: new Set([42]),
      pollTimeoutS: 30,
    }, deps);
    const spin = await import("../../components/spin.js");
    vi.spyOn(spin.spin, "getSessionById").mockReturnValue({
      id: "lane-b-session", userId: PRINCIPAL, platform: "telegram", chatId: 42,
      delivery: "streaming", active: true, status: "ready", idleTimeoutMs: 0, lastActiveAt: Date.now(),
      messageCount: 0, tokenCount: 0, toolCallCount: 0, log: [], shortIndex: 1, showThinking: false,
      busy: false, queue: [], fullMode: false, pendingStart: false, seen: true, primingTerms: [], completions: [],
      instructionQueue: [], steeringAccepting: false,
    } as never);
    vi.spyOn(spin.spin, "spin").mockResolvedValue({ result: "" } as never);
    await adapter.start();

    const stored = await client.lifecycle.store({
      identity: identity("b2-store"),
      contentEn: "The owner keeps bees on the roof.",
      contentOriginal: "The owner keeps bees on the roof.",
      memoryType: "fact",
      emotionScore: 0,
      confidence: 3,
      topic: "bees",
      keywords: ["bees", "roof"],
    });
    if (!stored.stored) throw new Error(stored.message);
    const ref = `db:durable:${stored.memoryId}:${PRINCIPAL}:${stored.semanticRevision}`;
    publishAnswerRecord({
      platform: "telegram",
      channelId: "42",
      principal: PRINCIPAL,
      sessionId: "lane-b-session",
      executionId: "b2-reaction",
      support: [ref],
      messageIds: ["9002"],
    }, Date.now());

    const handler = TelegramPollerMock._handler;
    expect(handler).toBeDefined();
    await handler!(reactionUpdate(9002, 42));
    let row = db.prepare("SELECT emotion_score, emotion_tags, cited_count, revision FROM long_term_memories WHERE id = ?").get(stored.memoryId) as {
      emotion_score: number; emotion_tags: string; cited_count: number; revision: number;
    };
    expect(row.emotion_score).toBe(4);
    expect(row.emotion_tags).toContain("love");
    expect(row.cited_count).toBe(1);
    expect(row.revision).toBe(1);

    await handler!(reactionUpdate(9002, 42));
    row = db.prepare("SELECT emotion_score, cited_count FROM long_term_memories WHERE id = ?").get(stored.memoryId) as typeof row;
    expect(row.emotion_score).toBe(4);
    expect(row.cited_count).toBe(1);

    await handler!(reactionUpdate(9002, 999));
    row = db.prepare("SELECT emotion_score, cited_count FROM long_term_memories WHERE id = ?").get(stored.memoryId) as typeof row;
    expect(row.emotion_score).toBe(4);
    expect(row.cited_count).toBe(1);

    // Abmind down: the runtime refuses; the adapter logs and the chat path continues.
    const downRuntime = {
      ...runtime,
      state: "ready" as const,
      supports: () => true,
      react: vi.fn(async () => { throw new Error("abmind unavailable"); }),
    };
    adapter.setMessageHandler({ ...deps, memoryRuntime: downRuntime as never });
    await expect(handler!(reactionUpdate(9003, 42))).resolves.toBeUndefined();
    expect(capturedApi?.["sendMessage"]).toBeDefined();
    adapter.stop();
  }, 90_000);

  it("B3 rejects a scheduled memory_correct and leaves the durable unchanged", async () => {
    const stored = await client.lifecycle.store({
      identity: identity("b3-store"),
      contentEn: "The owner's studio is on the east side.",
      contentOriginal: "The owner's studio is on the east side.",
      memoryType: "fact",
      emotionScore: 1,
      confidence: 3,
      topic: "studio",
      keywords: ["studio", "east"],
    });
    if (!stored.stored) throw new Error(stored.message);
    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);
    const ref = `db:durable:${stored.memoryId}:${PRINCIPAL}:${stored.semanticRevision}`;

    let scheduled = true;
    const pi = new FakePi();
    createAbmindPiExtension({
      client,
      host: {
        session: () => ({
          principalId: PRINCIPAL,
          conversationId: "lane-b-scheduled-conversation",
          purpose: "conversation",
          origin: "main",
          serveSleep: false,
        }),
        turn: () => ({
          kind: scheduled ? "scheduled" : "user",
          prompt: "Correct the studio memory.",
          memory: true,
        }),
      },
    })(pi as never);
    const ctx = context("lane-b-scheduled");
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await pi.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "custom",
      prompt: "Correct the studio memory.",
      systemPrompt: "",
    }, ctx);
    const correct = pi.tools.find((tool) => tool.name === "memory_correct")!;
    const result = toolText(await correct.execute("b3-correct", {
      ref,
      action: "correct",
      text: "The owner's studio is on the west side.",
    }));
    expect(result).toContain("rejected");
    expect(result).toContain("not_owner");
    await pi.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "I could not apply it." }] },
      toolResults: [],
    }, ctx);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    const row = db.prepare("SELECT content, revision FROM long_term_memories WHERE id = ?").get(stored.memoryId) as {
      content: string; revision: number;
    };
    expect(row).toEqual({ content: "The owner's studio is on the east side.", revision: 1 });
  }, 90_000);
});
