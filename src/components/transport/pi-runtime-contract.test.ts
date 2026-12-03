/**
 * pi-runtime-contract.test.ts — #1573 probe contract evidence.
 *
 * The probe's only external boundaries are `resolveInstallation` and
 * `loadModule`; tests inject fake boundaries returning module-shaped objects
 * and never exercise the real Pi installation. Each missing AgentSession
 * factory capability maps to the typed bounded error with the pinned install
 * command, no inspected function is invoked, and a repaired fixture can retry
 * after a prior failure.
 */

import { describe, it, expect, vi } from "vitest";
import { validatePiRuntimeContract, PiRuntimeContractError } from "./pi-runtime-contract.js";
import type { PiInstallation, PiModuleSpecifier, PiInstallationState } from "../pi-installation.js";
import type { PiRuntimeContractDependencies } from "./pi-runtime-contract.js";

const PINNED_INSTALL_COMMAND = "npm i -g '@earendil-works/pi-coding-agent@~1.7.0'";

function makeInstallation(version = "0.84.0"): PiInstallation {
  return {
    executable: "/opt/pi/bin/pi",
    packageRoot: "/opt/pi",
    version,
    source: "path",
    pinStatus: "above-pin",
    moduleRoots: { ai: "/opt/pi/node_modules/@earendil-works/pi-ai", tui: "/opt/pi/node_modules/@earendil-works/pi-tui", agentCore: "/opt/pi/node_modules/@earendil-works/pi-agent-core" },
  };
}

function makeCodingAgentModule(): Record<string, unknown> {
  return {
    createAgentSession: vi.fn(),
    SessionManager: { inMemory: vi.fn() },
    SettingsManager: { inMemory: vi.fn() },
    ModelRuntime: { create: vi.fn() },
    DefaultResourceLoader: class FakeResourceLoader {},
  };
}

interface FakeBoundary {
  state: PiInstallationState;
  modules: Map<string, unknown>;
  loadModule: ReturnType<typeof vi.fn>;
  resolveInstallation: ReturnType<typeof vi.fn>;
  calls: string[];
}

function makeDependencies(options?: {
  state?: PiInstallationState;
  modules?: Record<string, unknown>;
}): FakeBoundary & { deps: PiRuntimeContractDependencies } {
  const modules = new Map(Object.entries(options?.modules ?? {}));
  const calls: string[] = [];
  // Promise<any>: the fake serves heterogeneous module shapes per specifier.
  // any absorbs into the generic <T> target exactly like the real loader's
  // `mod as T` (pi-installation.ts) — no information the tests assert is lost.
  const loadModule = vi.fn(async (_installation: PiInstallation, specifier: PiModuleSpecifier): Promise<any> => {
    const key = specifier.subpath ? `${specifier.package}/${specifier.subpath}` : specifier.package;
    calls.push(key);
    const mod = modules.get(key);
    if (mod === undefined) throw new Error(`module not present: ${key}`);
    return mod;
  });
  const resolveInstallation = vi.fn((): PiInstallationState => options?.state ?? { state: "compatible", installation: makeInstallation() });
  return {
    state: options?.state ?? { state: "compatible", installation: makeInstallation() },
    modules,
    loadModule,
    resolveInstallation,
    calls,
    deps: { loadModule, resolveInstallation },
  };
}

function contractDeps(boundary: FakeBoundary & { deps: PiRuntimeContractDependencies }): PiRuntimeContractDependencies {
  return boundary.deps;
}

describe("validatePiRuntimeContract (#1573)", () => {
  it("resolves when the AgentSession factory surface holds and loads only the coding-agent module", async () => {
    const boundary = makeDependencies({
      modules: { "@earendil-works/pi-coding-agent": makeCodingAgentModule() },
    });
    await expect(validatePiRuntimeContract(contractDeps(boundary))).resolves.toBeUndefined();
    expect(boundary.resolveInstallation).toHaveBeenCalledTimes(1);
    expect(boundary.calls).toEqual(["@earendil-works/pi-coding-agent"]);
  });

  it("rejects an absent installation with the pinned remediation command", async () => {
    const boundary = makeDependencies({ state: { state: "absent" } });
    const error = await validatePiRuntimeContract(contractDeps(boundary)).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PiRuntimeContractError);
    const contractError = error as PiRuntimeContractError;
    expect(contractError.component).toBe("installation");
    expect(contractError.capability).toBe("absent");
    expect(contractError.remediationCommand).toBe(PINNED_INSTALL_COMMAND);
    expect(contractError.message).toContain("Pi runtime contract incompatible");
    expect(contractError.message).toContain(PINNED_INSTALL_COMMAND);
    expect(contractError.message).not.toContain("Error:");
  });

  it("rejects a coding-agent import failure with cause retained", async () => {
    const boundary = makeDependencies({ modules: {} });
    const loaderError = new Error("Cannot find module '@earendil-works/pi-coding-agent'");
    boundary.loadModule.mockRejectedValueOnce(loaderError);
    const error = await validatePiRuntimeContract(contractDeps(boundary)).catch((err: unknown) => err);
    const contractError = error as PiRuntimeContractError;
    expect(contractError.component).toBe("pi-coding-agent");
    expect(contractError.capability).toBe("module-load");
    expect(contractError.cause).toBe(loaderError);
    expect(contractError.message).not.toContain("Cannot find module");
  });

  it.each([
    ["createAgentSession", { createAgentSession: undefined }],
    ["SessionManager.inMemory", { SessionManager: { inMemory: undefined } }],
    ["SettingsManager.inMemory", { SettingsManager: { inMemory: undefined } }],
    ["ModelRuntime.create", { ModelRuntime: { create: undefined } }],
    ["DefaultResourceLoader", { DefaultResourceLoader: undefined }],
  ] as const)("rejects a missing %s capability", async (capability, override) => {
    const boundary = makeDependencies({
      modules: {
        "@earendil-works/pi-coding-agent": { ...makeCodingAgentModule(), ...override },
      },
    });
    const error = await validatePiRuntimeContract(contractDeps(boundary)).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PiRuntimeContractError);
    const contractError = error as PiRuntimeContractError;
    expect(contractError.component).toBe("pi-coding-agent");
    expect(contractError.capability).toBe(capability);
    expect(contractError.message).toContain(`missing ${capability}`);
    expect(contractError.message).toContain(PINNED_INSTALL_COMMAND);
  });

  it("invokes none of the inspected functions or constructors", async () => {
    const createAgentSession = vi.fn();
    const sessionManagerInMemory = vi.fn();
    const settingsManagerInMemory = vi.fn();
    const modelRuntimeCreate = vi.fn();
    const boundary = makeDependencies({
      modules: {
        "@earendil-works/pi-coding-agent": {
          createAgentSession,
          SessionManager: { inMemory: sessionManagerInMemory },
          SettingsManager: { inMemory: settingsManagerInMemory },
          ModelRuntime: { create: modelRuntimeCreate },
          DefaultResourceLoader: class FakeResourceLoader {},
        },
      },
    });
    await validatePiRuntimeContract(contractDeps(boundary));
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(sessionManagerInMemory).not.toHaveBeenCalled();
    expect(settingsManagerInMemory).not.toHaveBeenCalled();
    expect(modelRuntimeCreate).not.toHaveBeenCalled();
  });

  it("retries successfully after a prior failure once the fixture is repaired", async () => {
    const boundary = makeDependencies({
      modules: {
        "@earendil-works/pi-coding-agent": { ...makeCodingAgentModule(), SettingsManager: { inMemory: undefined } },
      },
    });
    const first = await validatePiRuntimeContract(contractDeps(boundary)).catch((err: unknown) => err);
    expect(first).toBeInstanceOf(PiRuntimeContractError);
    expect((first as PiRuntimeContractError).capability).toBe("SettingsManager.inMemory");

    boundary.modules.set("@earendil-works/pi-coding-agent", makeCodingAgentModule());
    await expect(validatePiRuntimeContract(contractDeps(boundary))).resolves.toBeUndefined();
  });
});
