import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, vi } from "vitest";

// Mock workflows must never enter the user's real task history.
const dir = mkdtempSync(join(tmpdir(), "xagent-test-history-"));
beforeEach(() => {
  vi.stubEnv("XAGENT_TASKS_DIR", dir);
  vi.stubEnv("XAGENT_MEMORY_DIR", join(dir, "memory"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
