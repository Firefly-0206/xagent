import { parseQuotaReset } from "../src/providers/quota.js";
import { parseJsonLoose } from "../src/providers/structured.js";
import { parseReviewReport } from "../src/orchestrator/review.js";
import { MODEL_CATALOG } from "../src/models.js";
import { matchSuggestions } from "../src/commands.js";
import { expect, it } from "vitest";
import { editRoster, turnAgents, turnEnvironment } from "../src/agents.js";
import { parseAgyModels } from "../src/model-discovery.js";
import { resolveAgyCliModelFlag, resolveModelInput } from "../src/models.js";

it("combines AGY tiers and resolves current model names", () => {
  expect(parseAgyModels("gemini-helium-high\tGemini Helium (High)\ngemini-helium-medium\tGemini Helium (Medium)"))
    .toMatchObject([{ id: "gemini-helium", label: "Gemini Helium", levels: ["high", "medium"] }]);
  expect(resolveModelInput("helium").modelId).toBe("gemini-helium");
  expect(resolveModelInput("6.3astra").modelId).toBe("gpt-6.3-astra");
  expect(resolveAgyCliModelFlag("gemini-helium", "medium").modelArg).toBe("gemini-helium-medium");
});

it("guards the final agent and confines inherited lists to each turn", async () => {
  expect(() => editRoster(["agy"], ["disable", "agy"])).toThrow();
  expect(editRoster(["agy"], ["enable", "codex"])).toEqual(["agy", "codex"]);
  await turnAgents.run(["codex"], async () => {
    await Promise.resolve();
    expect(turnEnvironment()).toEqual({ XAGENT_ALLOWED_AGENTS: "codex" });
  });
  expect(turnEnvironment()).toEqual({});
});

it("limits mentions to the selected roster", () => {
  const labels = matchSuggestions("@", ["agy"]).map(m => m.label);
  expect(labels).toContain("@agy:helium");
  expect(labels).toContain("@all");
  expect(labels.some(l => /^@(claude|codex)/.test(l))).toBe(false);
});

it("prefers exact IDs and uses advertised model tiers for dispatch", () => {
  const old = MODEL_CATALOG.agy;
  try {
    MODEL_CATALOG.agy = parseAgyModels("gemini-helium-medium\tHelium\nnew-model-low\tCustom");
    expect(resolveAgyCliModelFlag("gemini-helium").modelArg).toBe("gemini-helium-medium");
    expect(resolveModelInput("new-model-low")).toMatchObject({ agent: "agy", modelId: "new-model-low" });
  } finally { MODEL_CATALOG.agy = old; }
});

it("rejects contradictory JSON and blank review summaries", () => {
  const one = JSON.stringify({ summary: "pass", findings: [] });
  const wrapped = "\x60\x60\x60json\n" + one + "\n\x60\x60\x60";
  expect(parseJsonLoose(wrapped + "\ncorrection: " + one)).toBeUndefined();
  expect(parseJsonLoose(one + "\n" + wrapped)).toBeUndefined();
  expect(parseReviewReport({ summary: "  ", findings: [] })).toBeUndefined();
});

it("parses joined durations with complete units", () => {
  const now = new Date(0);
  expect(parseQuotaReset("resets in 1 hour and 30 minutes", now)?.getTime()).toBe(90 * 60000);
  expect(parseQuotaReset("resets in 1 day, 2 hours", now)?.getTime()).toBe(26 * 3600000);
  expect(parseQuotaReset("resets in 1 month", now)).toBeUndefined();
});
