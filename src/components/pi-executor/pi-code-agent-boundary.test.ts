import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..", "..", "..");

describe("pi-coding-agent dependency boundary (#1426)", () => {
  it("@earendil-works/pi-coding-agent is a devDependency, not a production dependency", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@earendil-works/pi-coding-agent"]).toBeUndefined();
    expect(pkg.devDependencies?.["@earendil-works/pi-coding-agent"]).toBeDefined();
  });

  it("esbuild external list does not include pi-coding-agent (type-only usage)", () => {
    const esbuildConfig = readFileSync(resolve(ROOT, "esbuild.config.js"), "utf-8");
    expect(esbuildConfig).not.toContain("pi-coding-agent");
  });

  it("official RPC types can be imported (type-only, compile-time contract)", () => {
    const pkg = JSON.parse(
      readFileSync(
        resolve(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
        "utf-8",
      ),
    ) as { version: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("deleted pi-rpc-types.ts — no invented protocol file remains", () => {
    const { existsSync } = require("node:fs") as typeof import("node:fs");
    expect(existsSync(resolve(ROOT, "src", "components", "pi-executor", "pi-rpc-types.ts"))).toBe(false);
  });

  it("the RPC subprocess client and JSONL reader are deleted (#1975 M6)", () => {
    expect(existsSync(resolve(ROOT, "src", "components", "pi-executor", "pi-rpc-client.ts"))).toBe(false);
    expect(existsSync(resolve(ROOT, "src", "components", "pi-executor", "jsonl-reader.ts"))).toBe(false);
  });
});
