/**
 * memory-tool-deps.ts — late-bound memory runtime shared by Pi transports
 * (#1552, narrowed by #1980: the store quota is retired).
 */

export interface MemoryToolDependencies {
  runtime: import("./memory-runtime.js").AbtarsMemoryRuntime;
}

export interface MemoryToolDependenciesHolder {
  current: MemoryToolDependencies | null;
}
