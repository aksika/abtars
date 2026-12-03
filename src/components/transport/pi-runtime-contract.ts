/**
 * pi-runtime-contract.ts — pre-ready executable contract probe (#1573).
 *
 * `validatePiRuntimeContract()` is the single readiness gate for the Pi
 * AgentSession route (#1940). It resolves one `PiInstallation`, loads the
 * coding-agent module through `loadPiModule()`, and requires exactly the
 * factory surface the session store uses:
 *
 *   - `createAgentSession`
 *   - `SessionManager.inMemory`
 *   - `SettingsManager.inMemory`
 *   - `ModelRuntime.create`
 *   - `DefaultResourceLoader`
 *
 * Pi's AgentSession owns provider calls, model metadata, thinking clamps,
 * retries and compaction, so the probe does not duplicate those surfaces.
 * None of the inspected functions is invoked and no provider request is
 * spawned. Failures are typed (`PiRuntimeContractError`), bounded, and always
 * carry the exact tested install command.
 */

import { resolvePiInstallation, loadPiModule } from "../pi-installation.js";
import type { PiInstallation, PiModuleSpecifier } from "../pi-installation.js";
import { formatPiPinnedInstallCommand } from "../../config/pi-compatibility.js";

export type PiRuntimeComponent = "installation" | "pi-coding-agent";

/**
 * Typed bounded contract failure. `component` and `capability` come only from
 * the fixed required lists and the Pi installation state union; raw loader
 * text never enters the message.
 */
export class PiRuntimeContractError extends Error {
  readonly component: PiRuntimeComponent;
  readonly capability: string;
  readonly installationVersion?: string;
  readonly remediationCommand: string;

  constructor(message: string, options: {
    component: PiRuntimeComponent;
    capability: string;
    installationVersion?: string;
    cause?: unknown;
  }) {
    super(message, { cause: options.cause });
    this.name = "PiRuntimeContractError";
    this.component = options.component;
    this.capability = options.capability;
    this.installationVersion = options.installationVersion;
    this.remediationCommand = formatPiPinnedInstallCommand();
  }
}

function contractMessage(
  version: string | undefined,
  component: PiRuntimeComponent,
  capability: string,
  kind: "load" | "missing" | "unavailable",
): string {
  const detail = kind === "load"
    ? "load failed"
    : kind === "missing"
      ? `missing ${capability}`
      : `unavailable (${capability})`;
  return (
    `Pi runtime contract incompatible (${version ?? "unknown"}; ${component}; ${detail}).\n` +
    `Restore the tested Pi installation:\n  ${formatPiPinnedInstallCommand()}`
  );
}

/** External boundaries the probe resolves through; tests inject only these. */
export interface PiRuntimeContractDependencies {
  readonly resolveInstallation: typeof resolvePiInstallation;
  readonly loadModule: typeof loadPiModule;
}

/** First missing session-factory capability on the coding-agent root, if any. */
function missingSessionFactoryCapability(mod: unknown): string | null {
  if (!mod || typeof mod !== "object") return "module-shape";
  const record = mod as Record<string, unknown>;
  if (typeof record.createAgentSession !== "function") return "createAgentSession";
  const sessionManager = record.SessionManager as Record<string, unknown> | undefined;
  if (!sessionManager || typeof sessionManager.inMemory !== "function") return "SessionManager.inMemory";
  const settingsManager = record.SettingsManager as Record<string, unknown> | undefined;
  if (!settingsManager || typeof settingsManager.inMemory !== "function") return "SettingsManager.inMemory";
  const modelRuntime = record.ModelRuntime as Record<string, unknown> | undefined;
  if (!modelRuntime || typeof modelRuntime.create !== "function") return "ModelRuntime.create";
  if (typeof record.DefaultResourceLoader !== "function") return "DefaultResourceLoader";
  return null;
}

/**
 * Probe the installed Pi runtime for the AgentSession factory surface the
 * piTARS route depends on. Resolves only when the contract holds; otherwise
 * throws `PiRuntimeContractError`. Stateless: a failed attempt never poisons a
 * later probe after the installation is repaired.
 */
export async function validatePiRuntimeContract(
  dependencies?: Partial<PiRuntimeContractDependencies>,
): Promise<void> {
  const resolveInstallation = dependencies?.resolveInstallation ?? resolvePiInstallation;
  const loadModule = dependencies?.loadModule ?? loadPiModule;

  const result = resolveInstallation();
  if (result.state !== "compatible") {
    throw new PiRuntimeContractError(
      contractMessage(undefined, "installation", result.state, "unavailable"),
      { component: "installation", capability: result.state },
    );
  }
  const installation: PiInstallation = result.installation;

  const codingAgentSpec: PiModuleSpecifier = { package: "@earendil-works/pi-coding-agent" };
  let codingAgentModule: unknown;
  try {
    codingAgentModule = await loadModule(installation, codingAgentSpec);
  } catch (cause) {
    throw new PiRuntimeContractError(
      contractMessage(installation.version, "pi-coding-agent", "module-load", "load"),
      { component: "pi-coding-agent", capability: "module-load", installationVersion: installation.version, cause },
    );
  }
  const missingFactory = missingSessionFactoryCapability(codingAgentModule);
  if (missingFactory !== null) {
    throw new PiRuntimeContractError(
      contractMessage(installation.version, "pi-coding-agent", missingFactory, "missing"),
      { component: "pi-coding-agent", capability: missingFactory, installationVersion: installation.version },
    );
  }
}
