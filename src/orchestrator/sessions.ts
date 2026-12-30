import { z } from "zod";
import type { AgentId, ProviderAdapter } from "../types.js";
import { Records, identity, agentId, recordId } from "./records.js";
import type { SharedBlackboard } from "./blackboard.js";

const nativeId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
const schema = identity.extend({
  title: z.string().trim().min(1).max(100),
  native: z.partialRecord(agentId,nativeId),
  entries: z.array(z.object({
    seq: z.number(), timestamp: z.number(), agent: agentId, inNativeSession: z.boolean(),
    userPrompt: z.string().max(600), responseSummary: z.string().max(1800),
  })),
});
type Session = z.infer<typeof schema>;

/** Only the interactive client checkpoints turns. Headless/piped prompts stay out. */
export class Sessions {
  private store: Records<Session>;
  private current?: Session;
  private enabled: boolean;
  private savedTurns = 0;
  constructor(root: string, private board: SharedBlackboard, private providers: Record<AgentId,ProviderAdapter>,
    private allowed: boolean, private agents: () => AgentId[], private reset: () => Promise<void>) {
    this.store = new Records(root,"sessions",schema);
    this.enabled = allowed;
  }

  generation = 0;
  detach() { this.generation++; this.current = undefined; this.savedTurns = 0; }

  save(title?: string) {
    if (!this.enabled) return;
    const turns = this.board.getStats().totalTurns;
    const native: Session["native"] = {};
    for (const agent of this.agents()) {
      const p = this.providers[agent];
      const id = p.resumableId ? p.resumableId() : p.getSessionId();
      if (id && nativeId.safeParse(id).success) native[agent] = id;
    }
    if (!title && turns === this.savedTurns && (!this.current ||
        JSON.stringify(native) === JSON.stringify(this.current.native))) return;
    const entries = this.board.snapshot();
    if (!title && !entries.length) return;
    this.current = this.store.save({
      id: this.current?.id ?? recordId(), updated: this.current?.updated ?? 0,
      title: title ?? this.current?.title ?? (entries[0]?.userPrompt.trim().slice(0,48) || "新会话"),
      entries, native,
    });
    this.savedTurns = turns;
  }

  async command(text: string) {
    const [action,id,...args] = text.trim().split(/\s+/);
    if (!action || action === "list" && !id) {
      const { items,invalid } = this.store.list();
      return [this.enabled ? "自动保存开启 · /session off 可关闭" : "自动保存关闭",
        ...items.map(s => (s.id === this.current?.id ? "* " : "  ") + s.id + " · " +
          new Date(s.updated).toLocaleString() + " · " + s.title),
        ...invalid.map(f => "无法读取 " + f),
        "/session new | rename 名称 | resume ID | delete ID --confirm | on | off"].join("\n");
    }
    if (action === "delete" && id && args.join() === "--confirm") {
      const item = this.store.get(id);
      if (id === this.current?.id) { await this.reset(); this.detach(); }
      this.store.save(item,true);
      return "已删除本地会话记录，不影响官方客户端历史。";
    }
    if (["new","on","off"].includes(action) && !id) {
      if (action === "on" && !this.allowed) throw Error("配置已关闭 sessionHistory。");
      if (action !== "new" && this.enabled === (action === "on")) return "会话保存设置未变化。";
      await this.reset();
      this.detach();
      if (action !== "new") this.enabled = action === "on";
      return "已开启新会话，当前窗口自动保存" + (this.enabled ? "开启。" : "关闭，已有记录保留。");
    }
    if (!this.enabled) throw Error("会话保存已关闭。");
    if (action === "rename" && id) {
      this.save(schema.shape.title.parse([id,...args].join(" ")));
      return "当前会话 " + this.current!.id + " · " + this.current!.title;
    }
    if (action === "resume" && id && !args.length) {
      const item = this.store.get(id);
      await this.reset();
      this.generation++;
      this.board.restore(item.entries);
      for (const agent of this.agents()) {
        const key = item.native[agent];
        if (key) this.providers[agent].restoreSession?.(key);
      }
      this.current = item;
      this.savedTurns = this.board.getStats().totalTurns;
      return ["已恢复 " + item.title + " · " + id,
        ...item.entries.map(e => "你 · " + e.userPrompt + "\n" + e.agent + " · " + e.responseSummary)].join("\n\n");
    }
    throw Error("输入 /sessions 查看会话和操作。");
  }
}
