import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SKIP_DOTENV = "true";
process.env.DOTENV_CONFIG_PATH = os.devNull;

const SANDBOX_SYMBOL = Symbol.for("paseo-team.test-xdg-sandbox");
const globalRecord = globalThis as Record<PropertyKey, unknown>;

if (typeof globalRecord[SANDBOX_SYMBOL] !== "string") {
  const sandboxDir = mkdtempSync(
    path.join(os.tmpdir(), "paseo-team-test-xdg-"),
  );
  globalRecord[SANDBOX_SYMBOL] = sandboxDir;
  process.env.XDG_CONFIG_HOME = sandboxDir;
  process.once("exit", () => {
    try {
      rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit
    }
  });
}

export const TEST_XDG_CONFIG_HOME = globalRecord[SANDBOX_SYMBOL] as string;
