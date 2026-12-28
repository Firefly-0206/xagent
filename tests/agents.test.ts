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
