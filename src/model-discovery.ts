import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { resolveAgyBinary, type XAgentConfig } from "./config.js";
import { savePrivate } from "./project-access.js";
import { directCommand } from "./providers/subprocess.js";
import { MODEL_CATALOG, codexPresets, type ModelPreset } from "./models.js";
import type { AgentId, EffortLevel } from "./types.js";

const file = () => join(homedir(), ".xagent", "agy-models.txt");
const builtins = [...MODEL_CATALOG.agy];

export function parseAgyModels(output: string): ModelPreset[] {
  const map = new Map<string, ModelPreset>();
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const match = /^([a-z0-9][\w.-]{1,90})\s+(.{1,120})$/i.exec(line.trim());
    if (!match || (!line.includes("\t") && !match[1].includes("-"))) continue;
    const slug = match[1].toLowerCase();
    const tier = /-(low|medium|high|xhigh)$/.exec(slug)?.[1] as EffortLevel | undefined;
    const id = tier ? slug.slice(0, -tier.length - 1) : slug;
    if (["default","model_id","model-id","id","model"].includes(id)) continue;
    const preset: ModelPreset = map.get(id) ?? {
      id, agent: "agy", source: "AGY", aliases: [], levels: [],
      label: match[2].replace(/[\x00-\x1f\x7f-\x9f]/g, "").replace(/\s+\((?:low|medium|high|xhigh)\)$/i, ""),
      description: "来自 agy models",
    };
    if (tier && !preset.levels!.includes(tier)) preset.levels!.push(tier);
    map.set(id, preset);
  }
  return [...map.values()];
}

function merge(output: string) {
  const found = parseAgyModels(output);
  if (!found.length) throw Error("没有有效模型");
  const merged = builtins.map(p => {
    const reported = found.find(f => f.id === p.id);
    return reported ? { ...p, source: reported.source, levels: reported.levels } : p;
  });
  MODEL_CATALOG.agy = [...merged, ...found.filter(f => !merged.some(p => p.id === f.id))];
}

try { merge(JSON.parse(readFileSync(file(), "utf8"))); } catch { /* offline defaults */ }

export async function refreshModels(config: XAgentConfig, ids: AgentId[]) {
  const notes: string[] = [];
  if (ids.includes("codex")) {
    MODEL_CATALOG.codex = codexPresets();
    notes.push("Codex 本地缓存 " + MODEL_CATALOG.codex.filter(p => p.source).length + " 个，缺失时使用预设");
  }
  if (ids.includes("agy")) {
    try {
      const bin = resolveAgyBinary(config.binaries.agy);
      if (!bin) throw Error("未安装");
      const data = await new Promise<string>((resolve, reject) =>
        execFile(...directCommand(bin, ["models"]), { timeout: 15000, windowsHide: true, encoding: "utf8", maxBuffer: 262144 },
          (err, out) => err ? reject(err) : resolve(out)));
      merge(data);
      notes.push("AGY 已刷新 " + MODEL_CATALOG.agy.filter(p => p.source).length + " 个模型系列");
      try {
        mkdirSync(join(homedir(), ".xagent"), { recursive: true, mode: 0o700 });
        savePrivate(file(), data.split(/\r?\n/).filter(line => parseAgyModels(line).length).join("\n"));
      } catch { notes.push("缓存未保存"); }
    } catch { notes.push("AGY 未能刷新，保留上次缓存或内置预设"); }
  }
  if (ids.includes("claude")) notes.push("Claude Code 使用内置预设和自定义 ID");
  return notes.join("\n");
}
