import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #1629: mutable classify result — the boundary test needs an auth-required
// command; every other test keeps the default "allow".
const guardrailMocks = vi.hoisted(() => ({
  classifyImpl: "allow" as "allow" | "auth-required" | "block",
}));
vi.mock("../guardrails.js", () => ({
  classifyCommand: () => guardrailMocks.classifyImpl,
  isRootScopeAllow: () => false,
}));
import { getToolDefinitions, getToolSchemas, executeToolCall, getToolDescriptor, setSendDocument, setHostToolService } from "./tool-registry.js";
import { HostToolService } from "../host-tool-service.js";
import { SealedSecretHandles } from "../sealed-secret-handles.js";
import { _resetEnv } from "../env-schema.js";
import type { ActionGate } from "../action-gate.js";
import { createClientRuntime } from "../memory-runtime.js";
import { resolveNativeDep } from "../../utils/lazy-require.js";
import type { MemoryToolDependenciesHolder } from "../memory-tool-deps.js";
import { setUserRegistryOverride, type UserEntry } from "../user-registry.js";

function mockAbmindClient(caps: { methods: string[]; features: Record<string, string> }) {
  const { AbmindClient } = {} as any;
  const client = {
    capabilities: { version: 1, methods: caps.methods, domains: ["system", "private"], features: caps.features },
    privateMemory: {
      recordMessage: vi.fn().mockResolvedValue({ id: 42 }),
      recall: vi.fn().mockResolvedValue({
        contract: "owned-v1",
        profile: "recall_normal",
        packetId: "test",
        status: "evidence",
        items: [],
        text: "",
        effective: { maxItems: 15, maxOutputBytes: 12000, deadlineMs: 1500, policyVersion: "owned-v1" },
        stageOutcomes: {},
        omissionReasons: [],
      }),
      instantStore: vi.fn().mockResolvedValue({ stored: true, memoriesCount: 1 }),
      rebuildFtsIndexes: vi.fn().mockResolvedValue({ rebuilt: [] }),
      assembleSessionContext: vi.fn().mockResolvedValue({ wakeUp: "", recall: "", coreKnowledge: "", soulBundle: { soul: "", profile: "", notes: "", memoryTools: "", coreFacts: "" } }),
      getRecentConversation: vi.fn().mockResolvedValue([]),
      getRuntimeStatus: vi.fn().mockResolvedValue(null),
      getCoreKnowledge: vi.fn().mockResolvedValue(""),
      recordFeedback: vi.fn().mockResolvedValue(undefined),
      embed: vi.fn().mockResolvedValue({ vectors: [], model: "" }),
    },
  } as unknown as import("abmind").AbmindClient;
  return client;
}

/** Structural protocol failure in the shape both clients now throw (#1659). */
function structuredStoreError(code: string, message: string, stage: string): Error {
  const action = code === "validation_error" ? "fix_input"
    : code === "outcome_unknown" ? "reconcile"
    : code === "conflict" ? "re_recall"
    : code === "unavailable" ? "retry"
    : "stop";
  return Object.assign(new Error(message), {
    name: "AbmindClientError",
    code,
    requestId: "test-request-id",
    retryable: code === "unavailable",
    action,
    stage,
  });
}

/** #1797: wire a real HostToolService — the registry no longer owns any
 * Bash policy path, so execute_bash tests must go through the service. */
function wireRealService(gate: ActionGate | null): void {
  setHostToolService(new HostToolService({
    handles: new SealedSecretHandles(),
    actionGate: gate,
    resolveHandle: (async () => null) as never,
  }));
}

describe("bridge self-protection through wired execute_bash", () => {
  beforeEach(() => {
    wireRealService(null);
  });

  afterEach(() => {
    setHostToolService(null);
  });

  it.each([
    "node current/dist/main.js --all --web --agent",
    "node /Users/akos/.abtars/current/dist/main.js",
    "nohup node dist/main.js &",
    "~/.abtars/abtars.sh --all --web",
    "bash /Users/user/.abtars/watchdog.sh --all",
    "./watchdog.sh",
    "launchctl load ~/Library/LaunchAgents/com.abtars.my-agent.plist",
    "launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.abtars.watchdog.plist",
    "launchctl kickstart -k gui/501/com.abtars.watchdog",
    "launchctl start com.abtars.watchdog",
  ])("rejects bridge-spawn command without executing: %s", async (cmd) => {
    const result = await executeToolCall("execute_bash", { command: cmd }, { userId: "test", executionId: "e1" });
    expect(JSON.parse(result)).toMatchObject({ error: "policy_rejected", exit_code: 126 });
  });

  it("still runs a safe command containing a blocked substring", async () => {
    // The other former predicate-allow cases (tail -f, launchctl unload,
    // …) cannot be executed safely, so only the over-block property that is
    // provable without side effects is kept here.
    const result = await executeToolCall("execute_bash", { command: "echo main is the branch" }, { userId: "test", executionId: "e1" });
    expect(JSON.parse(result)).toMatchObject({ exit_code: 0 });
  });
});

describe("getToolDefinitions", () => {
  it("returns a non-empty array of tools", () => {
    const tools = getToolDefinitions();
    expect(tools.length).toBeGreaterThan(0);
  });

  it("every tool has name, description, parameters, and execute", () => {
    for (const tool of getToolDefinitions()) {
      expect(tool.name).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("includes core tools and no abtars-owned memory tools", () => {
    const names = getToolDefinitions().map(t => t.name);
    expect(names).toContain("execute_bash");
    expect(names).toContain("secret_find");
    expect(names).not.toContain("memory_store");
    expect(names).not.toContain("memory_recall");
    expect(names).not.toContain("memory_correct");
  });
});

describe("getToolDescriptor (#1535 preflight registry boundary)", () => {
  it("returns a descriptor for every registered tool", () => {
    for (const tool of getToolDefinitions()) {
      expect(getToolDescriptor(tool.name)).toBe(tool);
    }
  });

  it("returns undefined for an unregistered tool", () => {
    expect(getToolDescriptor("web_browse")).toBeUndefined();
    expect(getToolDescriptor("does_not_exist")).toBeUndefined();
  });
});

describe("getToolSchemas", () => {
  it("returns OpenAI-compatible function schemas", () => {
    const schemas = getToolSchemas();
    expect(schemas.length).toBeGreaterThan(0);
    for (const s of schemas) {
      expect(s.type).toBe("function");
      expect(s.function.name).toBeTruthy();
      expect(s.function.description).toBeTruthy();
      expect(s.function.parameters).toBeDefined();
    }
  });

  it("schema count matches tool definitions count", () => {
    expect(getToolSchemas().length).toBe(getToolDefinitions().length);
  });
});

describe("executeToolCall", () => {
  it("returns error JSON for unknown tool", async () => {
    const result = await executeToolCall("nonexistent_tool", {});
    const parsed = JSON.parse(result);
    expect(parsed.error).toContain("Unknown tool");
  });

  it("runs bash inside an explicit task scope without mutating the parent environment (#1502 Task 10)", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "abtars-task-scope-")));
    const before = process.env["WORKSPACE"];
    wireRealService(null);
    try {
      delete process.env["WORKSPACE"];
      const result = await executeToolCall("execute_bash", {
        command: "printf '%s\\n%s\\n' \"$PWD\" \"$WORKSPACE\"",
      }, {
        userId: "test",
        executionScope: { cwd, env: Object.freeze({ WORKSPACE: cwd }) },
      });
      const parsed = JSON.parse(result) as { exit_code: number; stdout: string };
      expect(parsed.exit_code).toBe(0);
      expect(parsed.stdout.trim().split("\n")).toEqual([cwd, cwd]);
      expect(process.env["WORKSPACE"]).toBeUndefined();
    } finally {
      setHostToolService(null);
      if (before === undefined) delete process.env["WORKSPACE"];
      else process.env["WORKSPACE"] = before;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// #1797: syntax pre-validation now lives in HostToolService — its cases moved
// to host-tool-service.test.ts and run through service.runBash.

// #1266/#1507: when no memory runtime is wired, memory_* tools return
// clear non-retryable results rather than shelling out to a CLI on PATH.
// #1552: a Main execution with a null dependency holder fails closed.
describe("execute_bash — #1629 trusted authorization mode", () => {
  beforeEach(() => {
    guardrailMocks.classifyImpl = "allow";
    process.env["SECURITY_MODE"] = "guardrails";
    _resetEnv();
    wireRealService(null);
  });

  afterEach(() => {
    setHostToolService(null);
    delete process.env["SECURITY_MODE"];
    _resetEnv();
  });

  function fakeGate() {
    const calls: Array<{ category: string; detail: string; options: { mode?: string } }> = [];
    const requestAuth = vi.fn(async (category: string, detail: string, options: { mode?: string }) => {
      calls.push({ category, detail, options });
      return { granted: true, by: "once" };
    });
    return { requestAuth, calls };
  }

  it("carries the trusted mode from the execution context to ActionGate and executes", async () => {
    guardrailMocks.classifyImpl = "auth-required";
    const gate = fakeGate();
    wireRealService(gate as unknown as ActionGate);
    const result = await executeToolCall("execute_bash", { command: "echo boundary-out" }, {
      userId: "test",
      authorizationMode: "unattended-task",
    });
    expect(gate.calls[0]?.category).toBe("bash-auth");
    expect(gate.calls[0]?.detail).toBe("echo boundary-out");
    expect(gate.calls[0]?.options?.mode).toBe("unattended-task");
    const parsed = JSON.parse(result) as { exit_code?: number; stdout?: string };
    expect(parsed.exit_code).toBe(0);
    expect(parsed.stdout).toContain("boundary-out");
  });

  it("a missing context mode fails closed to interactive (no unattended grant)", async () => {
    guardrailMocks.classifyImpl = "auth-required";
    const gate = fakeGate();
    wireRealService(gate as unknown as ActionGate);
    await executeToolCall("execute_bash", { command: "echo boundary-out" }, { userId: "test" });
    expect(gate.calls[0]?.options?.mode).toBeUndefined();
  });

  it("tool arguments cannot set or override the authorization mode", async () => {
    guardrailMocks.classifyImpl = "auth-required";
    const gate = fakeGate();
    wireRealService(gate as unknown as ActionGate);
    // A forged extra argument named authorizationMode must be ignored: the
    // mode is read only from the trusted ToolExecutionContext.
    await executeToolCall("execute_bash", {
      command: "echo boundary-out",
      authorizationMode: "unattended-task",
    }, { userId: "test" });
    expect(gate.calls[0]?.options?.mode).toBeUndefined();
  });

  it("unrestricted sleep bypasses classifier blocks, bridge protection, and ActionGate", async () => {
    guardrailMocks.classifyImpl = "block";
    const result = await executeToolCall("execute_bash", { command: "printf '%s' main.js" }, {
      userId: "test",
      authorizationMode: "unattended-sleep",
    });
    expect(JSON.parse(result)).toMatchObject({ exit_code: 0, stdout: "main.js" });
  });

  it("unrestricted sleep does not invoke ActionGate for an auth-required command", async () => {
    guardrailMocks.classifyImpl = "auth-required";
    const gate = fakeGate();
    wireRealService(gate as unknown as ActionGate);
    const result = await executeToolCall("execute_bash", { command: "printf '%s' sleep-unrestricted" }, {
      userId: "test",
      authorizationMode: "unattended-sleep",
    });
    expect(JSON.parse(result)).toMatchObject({ exit_code: 0, stdout: "sleep-unrestricted" });
    expect(gate.calls).toHaveLength(0);
  });
});

// ── #1663 send_document denial at the shared execution boundary ───────────

describe("send_document — #1663 unattended scheduled execution denial", () => {
  let sendSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendSpy = vi.fn().mockResolvedValue(12345);
    setSendDocument(sendSpy as never);
  });

  afterEach(() => {
    setSendDocument(null);
    vi.clearAllMocks();
  });

  it("denies send_document before the platform callback for unattended-task executions", async () => {
    const result = await executeToolCall("send_document", { path: "/tmp/report.md", caption: "Daily Briefing" }, {
      userId: "test",
      authorizationMode: "unattended-task",
    });
    const parsed = JSON.parse(result) as { error?: string; reason?: string };
    expect(parsed.error).toContain("send_document");
    expect(parsed.reason).toBe("unattended_scheduled_delivery");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("repeated unattended attempts stay side-effect free", async () => {
    for (let i = 0; i < 3; i++) {
      const result = await executeToolCall("send_document", { path: `/tmp/report-${i}.md` }, {
        userId: "test",
        authorizationMode: "unattended-task",
      });
      const parsed = JSON.parse(result) as { reason?: string };
      expect(parsed.reason).toBe("unattended_scheduled_delivery");
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("denies delivery when scheduled provenance is unverified", async () => {
    const result = await executeToolCall("send_document", { path: "/tmp/report.md" }, {
      userId: "test",
      authorizationMode: "unverified",
    });
    const parsed = JSON.parse(result) as { reason?: string };
    expect(parsed.reason).toBe("unattended_scheduled_delivery");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("a forged authorizationMode tool argument cannot override the trusted context", async () => {
    const result = await executeToolCall("send_document", {
      path: "/tmp/report.md",
      authorizationMode: "interactive",
    }, {
      userId: "test",
      authorizationMode: "unattended-task",
    });
    expect(JSON.parse(result).reason).toBe("unattended_scheduled_delivery");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("interactive executions still reach the injected platform callback", async () => {
    const result = await executeToolCall("send_document", { path: "/tmp/report.md", caption: "hi" }, {
      userId: "test",
      authorizationMode: "interactive",
    });
    expect(JSON.parse(result)).toEqual({ ok: true, message_id: 12345 });
    expect(sendSpy).toHaveBeenCalledOnce();
    expect(sendSpy).toHaveBeenCalledWith("/tmp/report.md", "hi");
  });

  it("a missing authorization mode preserves interactive compatibility", async () => {
    const result = await executeToolCall("send_document", { path: "/tmp/report.md" }, {
      userId: "test",
    });
    expect(JSON.parse(result).ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledOnce();
  });
});

// ── #1790 peer recall cap: real handler + real temporary peer config ────────
// Only the memory client boundary is mocked; the cap is captured from the
// outgoing recall request. Proves abtars policy wiring, not backend filtering.

