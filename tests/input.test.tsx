import { MODEL_CATALOG } from "../src/models.js";
import { matchSuggestions } from "../src/commands.js";
import { AgentPicker } from "../src/ui/AgentPicker.js";
import { App } from "../src/ui/App.js";
import { ProjectAccess } from "../src/project-access.js";
import type { OrchestratorEngine } from "../src/orchestrator/engine.js";
import React from "react";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { render } from "ink";
import { expect, it, vi } from "vitest";
import { PromptInput } from "../src/ui/PromptInput.js";
import { ModelPicker } from "../src/ui/ModelPicker.js";

const preferences = vi.hoisted(() => vi.fn());
vi.mock("../src/config.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/config.js")>(), saveUserPreferences: preferences,
}));

function terminal(view: React.ReactElement) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const output = Object.assign(new PassThrough(), { columns: 110 });
  output.resume();
  const app = render(view, { stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream, debug: true, patchConsole: false });
  async function send(...keys: string[]) {
    await delay(25);
    for (const key of keys) { input.write(key); await delay(25); }
  }
  return { app, send };
}

it("keeps draft and history across picker toggles and edits multiline input", async () => {
  const submit = vi.fn();
  const view = (hidden: boolean) => <PromptInput leadAgent="claude" mode="readonly" isBusy={false}
    hidden={hidden} onSubmit={submit} onToggleMode={vi.fn()} onCancelBusy={vi.fn()} onExit={vi.fn()} />;
  const { app, send } = terminal(view(false));
  try {
    await send("history", "\r", "草稿\r\nline", "\x1b[A", "\x1b[B", "\r");
    expect(submit.mock.calls.map(c => c[0])).toEqual(["history", "草稿\nline"]);
    app.rerender(view(true));
    await send("ignored");
    app.rerender(view(false));
    await send("\x1b[A", "\r");
    expect(submit).toHaveBeenLastCalledWith("草稿\nline");
    await send("abc", "\x1b[H", "\x1b[3~", "\x1b[F", "d", "\r");
    expect(submit).toHaveBeenLastCalledWith("bcd");
    await send("abcd", "\x7f", "\x7f", "\r");
    expect(submit).toHaveBeenLastCalledWith("ab");
    await send("\x1b[200~/session off\x1b[201~","\r");
    expect(submit).toHaveBeenLastCalledWith("/session off");
    await send("\x1b[200~","/memory list","\x1b[201~","\r");
    expect(submit).toHaveBeenLastCalledWith("/memory list");
    await send("\x1b[20","0~first\x1b[201~ second","\r");
    expect(submit).toHaveBeenLastCalledWith("first second");
    await send("\x1b[200~a\x1b[201~\x1b[200~b\x1b[20","1~","\r");
    expect(submit).toHaveBeenLastCalledWith("ab");
    await send("abcd","\x7f\x7f","\r");
    expect(submit).toHaveBeenLastCalledWith("ab");
    await send("abcd","\x1b[D\x1b[D","!","\r");
    expect(submit).toHaveBeenLastCalledWith("ab!cd");
    await send("hello\r");
    expect(submit).toHaveBeenLastCalledWith("hello");
    await send("abc def", "\x17", "\x01", "X", "\x05", "Y", "\r");
    expect(submit).toHaveBeenLastCalledWith("Xabc Y");
  } finally { app.unmount(); }
});

it("changing effort alone preserves a custom model", async () => {
  const apply = vi.fn();
  const blank = { claude: undefined, codex: undefined, agy: undefined };
  const { app, send } = terminal(<ModelPicker initialAgent="agy" currentModels={{ ...blank, agy: "custom" }}
    currentEfforts={blank} onApply={apply} onClose={vi.fn()} />);
  try {
    await send("e", "\r");
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ model: "custom", effort: "low" }));
  } finally { app.unmount(); }
});

it("App treats a Unix path as a prompt and rejects an empty council mention", async () => {
  const blank = { claude: undefined, codex: undefined, agy: undefined };
  const available = { available: true };
  const engine = {
    getEnabledAgents: () => ["claude", "codex", "agy"], getPausedAgents: () => ({}),
    getMode: () => "readonly", getLeadAgent: () => "claude", getUseWorktree: () => true,
    allowsModel: () => true, setAgentModel: vi.fn(), setAgentEffort:vi.fn(),
    getEnableSubagents: () => false, getAllModels: () => ({...blank,claude:"project-custom"}), getAllEfforts: () => blank,
    checkAllHealth: async () => ({ claude: available, codex: available, agy: available }),
    withAgents: (_:unknown, fn:()=>string) => fn(), previewTeam:vi.fn(() => "preview"),
    planCommand: vi.fn(async () => ({content:"draft", pending:"/plan run 0123456789ab 123"})),
    resetAllSessions:vi.fn(async()=>{await delay(240);}),
    sessions:{detach:vi.fn(),save:vi.fn(),command:vi.fn(async () => "saved")},
    runTeamWorkflow: vi.fn(), setAuto:vi.fn(),
    runSingleTurn: vi.fn(async () => ({})), runCouncil: vi.fn(async () => []),
  };
  const cwd = process.cwd();
  const { app, send } = terminal(<App cwd={cwd} engine={engine as unknown as OrchestratorEngine} access={new ProjectAccess(cwd)} />);
  try {
    await send("/model codex auto","\r","/effort codex auto","\r");
    expect(engine.setAuto.mock.calls).toEqual([["model","codex"],["effort","codex"]]);
    await send("/models refesh","\r","/models agy auto","\r");
    expect(preferences).not.toHaveBeenCalled();
    await send("/model","\r","e"," ");
    expect(engine.setAgentModel).not.toHaveBeenCalled();
    expect(engine.setAgentEffort).toHaveBeenCalledWith("claude","low");
    expect(preferences).toHaveBeenCalledWith(expect.objectContaining({models:undefined,efforts:{claude:"low"}}));
    await send("/team --preview test", "\r", "\x1b");
    expect(engine.previewTeam).toHaveBeenCalledWith("test");
    expect(engine.runTeamWorkflow).not.toHaveBeenCalled();
    await send("/team --preview update", "\r", "e", " tests", "\r");
    expect(engine.runTeamWorkflow).toHaveBeenCalledTimes(1);
    expect(engine.runTeamWorkflow.mock.calls[0][0]).toBe("update tests");
    await send("/team --preview next -- --literal", "\r", "\r");
    expect(engine.runTeamWorkflow.mock.calls[1][0]).toBe("next --literal");
    expect(engine.runTeamWorkflow).toHaveBeenCalledTimes(2);
    await send("/plan build","\r","\x1b");
    expect(engine.runTeamWorkflow).toHaveBeenCalledTimes(2);
    await send("/plan build","\r","\r");
    expect(engine.runTeamWorkflow.mock.calls[2][4]).toBe("0123456789ab 123");
    await send("/plan -- run 0123456789ab","\r","\x1b");
    expect(engine.runTeamWorkflow).toHaveBeenCalledTimes(3);
    expect(engine.planCommand).toHaveBeenLastCalledWith("run 0123456789ab",expect.anything(),expect.anything(),true);
    await send("/sessions","\r");
    expect(engine.sessions.command).toHaveBeenCalledWith("");
    await send("@all", "\r", "/home/a.log 帮我分析", "\r");
    await send("/clear","\r","during reset","\r");
    expect(engine.sessions.detach).toHaveBeenCalledTimes(1);
    expect(engine.runSingleTurn).toHaveBeenCalledTimes(1);
    await delay(250);
    expect(engine.runCouncil).not.toHaveBeenCalled();
    expect(engine.runSingleTurn.mock.calls[0]).toEqual(expect.arrayContaining(["/home/a.log 帮我分析"]));
  } finally { app.unmount(); }
});

it("uses space and enter to save a two-agent roster", async () => {
  const save = vi.fn();
  const { app, send } = terminal(<AgentPicker enabled={["claude", "codex", "agy"]} lead="claude"
    report={"claude · ok\ncodex · ok\nagy · ok"} onSave={save} onClose={vi.fn()} />);
  try {
    await send(" ", "\r");
    expect(save).toHaveBeenCalledWith(["codex", "agy"]);
  } finally { app.unmount(); }
});

it("completes exact slash commands and labels Astra consistently",()=>{
  expect(matchSuggestions("/agent")[0].label.split(" ")[0]).toBe("/agent");
  expect(matchSuggestions("@codex:astra")[0].desc).toContain("6.2");
});

it("applies the displayed default when an effort is unavailable",async()=>{
  const preset=MODEL_CATALOG.codex.find(m=>m.id!=="default")!;
  const prior=preset.levels;
  preset.levels=["high"];
  const blank={claude:undefined,codex:undefined,agy:undefined};
  const apply=vi.fn();
  const {app,send}=terminal(<ModelPicker initialAgent="codex" currentModels={{...blank,codex:preset.id}}
    currentEfforts={{...blank,codex:"low"}} onApply={apply} onClose={vi.fn()}/>);
  try { await send("\r"); expect(apply).toHaveBeenCalledWith(expect.objectContaining({effort:undefined})); }
  finally { preset.levels=prior; app.unmount(); }
});
