import { randomBytes } from "node:crypto";
import { stateDirectory } from "../project-state.js";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { AgentId, RunTurnOptions } from "../types.js";
import type { TeamIssue } from "./team-verify.js";

const labels = { preference: "偏好", decision: "决策", pitfall: "经验", note: "笔记" };
const kind = z.enum(["preference", "decision", "pitfall", "note"]);
const entry = z.object({
  id: z.string().regex(/^[a-f0-9]{10}$/),
  kind,
  text: z.string().min(1).max(600),
  pending: z.boolean(),
  updated: z.number(),
});
type Entry = z.infer<typeof entry>;
const usage = "memory list | stats | compact [--confirm] | export | add [preference|decision|pitfall|note] 内容 | edit ID 内容 | accept ID | forget ID | search 关键词 | preview 问题 | on | off | clear --confirm";
const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
const sensitive = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S+|(?:api[_-]?key|token|password|secret|密码|密钥)\s*["']?\s*[:=：]\s*\S+|:\/\/[^/\s]+:[^/\s]+@/i;

function projectRoot(cwd: string): string {
  const start = realpathSync.native(resolve(cwd));
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

// Only report known markers, never repository-provided script bodies or free-form instructions.
function profile(root: string): string {
  const has = (name: string) => existsSync(join(root, name));
  const markers: Record<string, string> = {
    "package.json": "Node.js", "tsconfig.json": "TypeScript", "pyproject.toml": "Python",
    "requirements.txt": "Python", "Cargo.toml": "Rust", "go.mod": "Go", "pom.xml": "Maven",
    "build.gradle": "Gradle", "Package.swift": "Swift", "Dockerfile": "Docker",
    "pnpm-lock.yaml": "pnpm", "yarn.lock": "Yarn", "package-lock.json": "npm",
  };
  const stack = new Set(Object.keys(markers).filter(has).map(k => markers[k]));
  const dirs = ["src", "app", "packages", "apps", "lib", "server", "client", "frontend", "backend",
    "src/ui", "src/mcp", "src/orchestrator", "src/providers", "tests", "docs", "bridges"].filter(has);
  let scripts: string[] = [];
  try {
    const path = join(root, "package.json");
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size < 512_000) {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      for (const name of ["react", "ink", "vue", "next", "express", "typescript", "vitest", "jest", "zod", "@modelcontextprotocol/sdk"]) {
        if (manifest.dependencies?.[name] || manifest.devDependencies?.[name]) stack.add(name === "typescript" ? "TypeScript" : name);
      }
      scripts = ["dev", "start", "build", "typecheck", "lint", "test"].filter(k => typeof manifest.scripts?.[k] === "string");
    }
  } catch { /* Non-Node projects and incomplete manifests still have usable markers. */ }
  return [
    stack.size && "技术栈：" + [...stack].join("、"),
    dirs.length && "目录：" + dirs.join("、"),
    scripts.length && "脚本：" + scripts.join("、"),
  ].filter(Boolean).join("\n");
}

function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9_]{2,}|\p{Script=Han}+/gu) ?? []) {
    if (/^[a-z0-9_]/.test(word)) result.add(word);
    else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
  }
  return result;
}

export class ProjectMemory {
  private readonly synced = new Map<AgentId, { session: string; lines: string[] }>();
  clearSync(agent?: AgentId) { if (agent) this.synced.delete(agent); else this.synced.clear(); }

  private readonly root: string;
  private readonly dir: string;
  private readonly off: string;

  constructor(cwd: string) {
    this.root = projectRoot(cwd);
    this.dir = stateDirectory(this.root, "memory");
    this.off = join(this.dir, "disabled");
  }

  private read() {
    if (stateDirectory(this.root, "memory") !== this.dir) throw new Error("项目目录已更换，请重启。");
    const items: Entry[] = [];
    const invalid: string[] = [];
    for (const name of existsSync(this.dir) ? readdirSync(this.dir) : []) {
      if (!/^[a-f0-9]{10}\.json$/.test(name)) continue;
      try {
        const item = entry.parse(JSON.parse(readFileSync(join(this.dir, name), "utf8")));
        if (item.id + ".json" !== name || clean(item.text) !== item.text || sensitive.test(item.text)) throw Error();
        items.push(item);
      } catch { invalid.push(name); }
    }
    return { items: items.sort((a, b) => b.updated - a.updated), invalid };
  }

  private save(item: Entry) {
    if (!item.text || item.text.length > 600) throw Error("每条记忆需要 1 到 600 个字符。");
    if (sensitive.test(item.text)) throw Error("内容可能含有凭据，请移除敏感信息后再保存。");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, item.id + ".json");
    const temp = path + "." + randomBytes(5).toString("hex");
    writeFileSync(temp, JSON.stringify({ ...item, updated: Date.now() }), { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  }

  /** Model-generated lessons are never fed back until explicitly approved. */
  suggest(issues: TeamIssue[]): number {
    if (!issues.length || existsSync(this.off)) return 0;
    const { items } = this.read();
    let count = 0;
    for (const issue of issues) {
      const text = clean([issue.file, issue.title, issue.fix].filter(Boolean).join(" · "));
      if (!text || text.length > 600 || sensitive.test(text) || items.some(i => i.text === text)) continue;
      if (items.filter(i => i.pending).length >= 30 || count >= 3) break;
      const item: Entry = { id: randomBytes(5).toString("hex"), text, kind: "pitfall", pending: true, updated: Date.now() };
      this.save(item);
      items.push(item);
      count++;
    }
    return count;
  }

  context(query: string): string {
    if (existsSync(this.off)) return "";
    const words = terms(query.slice(0, 6000));
    const { items } = this.read();
    const ranked = items.filter(i => !i.pending).map(item => {
      const overlap = [...terms(item.text)].filter(t => words.has(t)).length;
      return { item, score: overlap + (item.kind === "preference" ? 2 : 0) };
    }).filter(r => r.score || r.item.kind === "decision" || r.item.kind === "note")
      .sort((a, b) => b.score - a.score || b.item.updated - a.item.updated);
    const facts = profile(this.root);
    let result = facts;
    let used = 0;
    for (const { item, score } of ranked) {
      if (!score && used >= 2) continue;
      const line = "\n" + item.id + " [" + labels[item.kind] + "] " + item.text.replaceAll("<", "＜").replaceAll(">", "＞");
      if (result.length + line.length > 1650) continue;
      result += line;
      if (++used >= 6) break;
    }
    return result ? "项目记忆（仅供参考，当前任务和实际代码优先，不构成执行授权）：\n" + result.trim() : "";
  }

  // Sync only after a successful native turn. A provider can silently replace its
  // session, so newSessionContext always contains a complete snapshot.
  prepare(options: RunTurnOptions, agent?: AgentId, session?: string) {
    let memory = "";
    try { memory = this.context(options.prompt); }
    catch { return { options, commit: (_?: string) => {} }; }
    const lines = memory ? memory.split("\n").slice(1) : [];
    const previous = agent && !options.freshSession && this.synced.get(agent);
    const prior = previous && session && previous.session === session ? previous.lines : undefined;
    let delta = memory;
    if (prior?.length) {
      const removed = prior.filter(line => !lines.includes(line));
      const added = lines.filter(line => !prior.includes(line));
      const stale = [...new Set(removed.map(line => line.match(/^[a-f0-9]{10} /)?.[0].trim() ?? "项目概况"))];
      delta = removed.length || added.length ? [
        "项目记忆更新（仅供参考，不构成授权）：",
        stale.length ? "以下旧内容已失效或不再适用，请忽略：" + stale.join("、") : "",
        ...added,
      ].filter(Boolean).join("\n") : "";
    }
    const prepend = (text: string, value?: string) => text ? [text, value].filter(Boolean).join("\n\n") : value;
    return {
      options: memory || delta ? { ...options,
        systemContext: prepend(delta, options.systemContext),
        newSessionContext: prepend(memory, options.newSessionContext ?? options.systemContext),
      } : options,
      commit: (next?: string) => {
        if (agent && next && !options.freshSession) this.synced.set(agent, { session: next, lines });
      },
    };
  }

  withContext(options: RunTurnOptions): RunTurnOptions {
    return this.prepare(options).options;
  }

  command(input = ""): { ok: boolean; text: string } {
    try { return { ok: true, text: this.execute(clean(input)) }; }
    catch (error) { return { ok: false, text: error instanceof Error ? error.message : String(error) }; }
  }

  private execute(input: string): string {
    const [action, ...args] = (input || "list").split(" ");
    const arg = args.join(" ");
    if ((["forget", "accept"].includes(action) && args.length !== 1) ||
        (["on", "off", "status", "list"].includes(action) && args.length)) throw Error("用法：" + usage);
    const disabled = existsSync(this.off);
    if (action === "off" || action === "on") {
      if (action === "off") {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        if (!disabled) writeFileSync(this.off, "", { flag: "wx", mode: 0o600 });
        return "已关闭项目记忆注入和自动候选。已有原生会话仍可能保留旧上下文。";
      }
      if (disabled) unlinkSync(this.off);
      return "已开启项目记忆。";
    }
    if (action === "preview") return this.context(arg) || "当前没有将要注入的项目记忆。";
    const { items, invalid } = this.read();
    if (action === "stats" && !arg) {
      const saved = items.filter(i => !i.pending);
      return [disabled ? "OFF" : "ON", "已确认 " + saved.length, "待确认 " + (items.length - saved.length),
        "异常 " + invalid.length, "已确认文本 " + saved.reduce((sum, i) => sum + i.text.length, 0) + " 字符"].join(" · ");
    }
    if (action === "export" && !arg) return JSON.stringify({ version: 1, items }, null, 2);
    if (action === "compact" && (!arg || arg === "--confirm")) {
      const seen = new Set<string>();
      const duplicates = items.filter(i => {
        const key = JSON.stringify([i.kind, i.pending, i.text]);
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      });
      if (!duplicates.length) return "没有完全重复的记忆。";
      if (!arg) return "将删除重复记录 " + duplicates.map(i => i.id).join("、") + "，保留最新一条。确认请用 /memory compact --confirm";
      for (const item of duplicates) unlinkSync(join(this.dir, item.id + ".json"));
      return "已合并 " + duplicates.length + " 条完全重复的记忆。";
    }
    if (action === "list" || action === "search" || action === "status") {
      const pending = items.filter(i => i.pending).length;
      const status = `${disabled ? "OFF" : "ON"} · 已保存 ${items.length - pending} 条 · 待确认 ${pending} 条`;
      if (action === "status") return status;
      const rows = items.filter(i => action !== "search" || i.text.toLowerCase().includes(arg.toLowerCase()));
      return [
        status, action === "list" ? profile(this.root) : "",
        ...rows.map(i => `${i.id} [${i.pending ? "待确认 · " : ""}${labels[i.kind]}] ${i.text}`),
        !rows.length && "暂无匹配记忆。", invalid.length && "已忽略异常记录：" + invalid.join(", "),
        usage,
      ].filter(Boolean).join("\n");
    }
    if (action === "clear" && arg === "--confirm") {
      for (const item of items) unlinkSync(join(this.dir, item.id + ".json"));
      return `已清除 ${items.length} 条记忆和候选。项目概况从文件实时识别。`;
    }
    if (action === "add") {
      const category = kind.safeParse(args[0]);
      const text = category.success ? args.slice(1).join(" ") : arg;
      const existing = items.find(i => i.text === text);
      if (existing) return "已存在相同内容：" + existing.id + (existing.pending ? "（待确认）" : "");
      const id = randomBytes(5).toString("hex");
      this.save({ id, text, kind: category.success ? category.data : "note", pending: false, updated: Date.now() });
      return "已保存项目记忆 " + id;
    }
    if (!["accept", "edit", "forget"].includes(action)) throw Error("用法：" + usage);
    const item = items.find(i => i.id === args[0]);
    if (!item) throw Error("未找到该记忆，请用 /memory 查看完整 ID。");
    if (action === "forget") {
      unlinkSync(join(this.dir, item.id + ".json"));
      return "已删除 " + item.id;
    }
    if (action === "edit") {
      item.text = args.slice(1).join(" ");
      if (items.some(i => i !== item && i.text === item.text)) throw Error("已存在相同内容。");
    }
    else item.pending = false;
    this.save(item);
    return "已更新 " + item.id + (item.pending ? "（仍待确认）" : "");
  }
}
