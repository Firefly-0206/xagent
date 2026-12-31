import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

afterEach(() => {
  vi.doUnmock("node:os");
  vi.doUnmock("../src/providers/subprocess.js");
  vi.resetModules();
});

it("hydrates AGY tiers when the standalone MCP entry point loads first", async () => {
  const home = mkdtempSync(join(tmpdir(), "xa-mcp-catalog-"));
  try {
    mkdirSync(join(home, ".xagent"));
    writeFileSync(join(home, ".xagent", "agy-models.txt"), JSON.stringify("custom-model-low\tCustom Model"));
    vi.doMock("node:os", async () => ({...await vi.importActual<typeof import("node:os")>("node:os"),homedir:()=>home}));
    await import("../src/mcp/subagent-server.js");
    const { MODEL_CATALOG, resolveAgyCliModelFlag } = await import("../src/models.js");
    expect(MODEL_CATALOG.agy.some(p => p.id === "custom-model")).toBe(true);
    expect(resolveAgyCliModelFlag("custom-model","low").modelArg).toBe("custom-model-low");
  } finally { rmSync(home,{recursive:true,force:true}); }
});

it("reads a health event after SDK startup noise and checks its exit status", async () => {
  const probe = vi.fn().mockResolvedValueOnce({ status:0, stdout:'Loading…\nnull\n{"type":"health","ok":true,"version":"mock"}\n' })
    .mockResolvedValueOnce({status:1,stdout:'{"type":"health","ok":true}'});
  vi.doMock("../src/providers/subprocess.js", async () => ({...await vi.importActual<typeof import("../src/providers/subprocess.js")>("../src/providers/subprocess.js"),probe}));
  const { AntigravityAdapter } = await import("../src/providers/antigravity.js");
  const adapter = new AntigravityAdapter();
  expect(await adapter["checkPythonSdk"]("fake")).toMatchObject({ok:true,version:"mock"});
  expect(await adapter["checkPythonSdk"]("fake")).toMatchObject({ok:false});
});

const python = ["python3","python"].find(bin => spawnSync(bin,["-I","-c","import sys;sys.exit(sys.version_info < (3,10))"],{timeout:5000}).status === 0);
it.skipIf(!python)("passes supported effort to the SDK and reports unsupported settings before chat", () => {
  const fake = `
import asyncio, runpy, sys, types
sdk = types.ModuleType("google.antigravity")
sys.modules["google"] = types.ModuleType("google")
sys.modules["google.antigravity"] = sdk
sdk.CapabilitiesConfig = object
class Config:
    model_fields = {}
    def __init__(self, **kwargs):
        print("selected", kwargs.get("effort"), kwargs.get("model"))
        if kwargs.get("system_instructions"): print("context", len(kwargs["system_instructions"]))
class Agent:
    def __init__(self, config): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
sdk.LocalAgentConfig = Config
sdk.Agent = Agent
run = runpy.run_path("bridges/antigravity_bridge.py")["run_daemon"]
assert asyncio.run(run("write","","","","low")) == 1
Config.model_fields = {"effort": object()}
assert asyncio.run(run("write","","","","high")) == 0
assert asyncio.run(run("write","","","gemini-helium","high")) == 0
import io, json
sys.stdin = io.StringIO(json.dumps("x"*40000)+chr(10))
sys.argv = ["bridge","--daemon","--mode","write","--system-stdin"]
try:
    runpy.run_path("bridges/antigravity_bridge.py",run_name="__main__")
except SystemExit as exc:
    assert exc.code == 0
`;
  const r = spawnSync(python!,["-I","-X","utf8","-c",fake],{input:"",encoding:"utf8",timeout:5000});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout).toContain("/effort agy default");
  expect(r.stdout).toContain("context 40000");
  expect(r.stdout).toContain("selected high None");
  expect(r.stdout).toContain("selected None gemini-helium-high");
});

it.skipIf(!python)("keeps SDK tool events after an unserializable argument",()=>{
  const code=`
import runpy, asyncio, types
stream=runpy.run_path("bridges/antigravity_bridge.py")["stream_response"]
async def tools():
    yield types.SimpleNamespace(name="first",args={"value":object()})
    yield types.SimpleNamespace(name="second",args={"value":1})
class Reply:
    tool_calls=tools()
    async def __aiter__(self):
        yield "answer"
asyncio.run(stream(Reply()))
`;
  const r=spawnSync(python!,["-I","-X","utf8","-c",code],{encoding:"utf8",timeout:5000});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout).toMatch(/first[\s\S]+second/);
});
