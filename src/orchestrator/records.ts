import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { savePrivate } from "../project-access.js";
import { acquireTaskLock } from "../project-lock.js";
import { stateDirectory } from "../project-state.js";

export const recordId = () => randomBytes(6).toString("hex");
export const identity = z.object({ id: z.string().regex(/^[a-f0-9]{12}$/), updated: z.number().int().nonnegative() });
export const agentId = z.enum(["claude","codex","agy"]);

export class Records<T extends z.infer<typeof identity>> {
  private readonly dir: string;
  constructor(private root: string, private kind: "plans" | "sessions" | "queues" | "reviews", private schema: z.ZodType<T>) {
    this.dir = stateDirectory(root, kind);
  }
  private path(id: string) {
    if (!identity.shape.id.safeParse(id).success || stateDirectory(this.root,this.kind) !== this.dir)
      throw Error("记录 ID 无效或项目目录已变化。");
    return join(this.dir,id + ".json");
  }
  get(id: string) {
    const path = this.path(id);
    if (!existsSync(path)) throw Error("找不到记录 " + id);
    const item = this.schema.parse(JSON.parse(readFileSync(path,"utf8")));
    if (item.id !== id) throw Error("记录 ID 不匹配。");
    return item;
  }
  list() {
    const items: T[] = [];
    const invalid: string[] = [];
    for (const file of existsSync(this.dir) ? readdirSync(this.dir) : []) {
      if (!/^[a-f0-9]{12}\.json$/.test(file)) continue;
      try { items.push(this.get(file.slice(0,-5))); } catch { invalid.push(file); }
    }
    return { items: items.sort((a,b) => b.updated - a.updated), invalid };
  }
  save(item: T, remove = false) {
    const path = this.path(item.id);
    mkdirSync(this.dir,{ recursive: true, mode: 0o700 });
    const release = acquireTaskLock(this.dir,item.id);
    try {
      if ((existsSync(path) ? this.get(item.id).updated : 0) !== item.updated)
        throw Error("记录已被其他窗口修改或删除，请重新加载。");
      if (remove) { unlinkSync(path); return item; }
      const next = this.schema.parse({ ...item, updated: Math.max(item.updated + 1, Date.now()) });
      savePrivate(path,next);
      return next;
    } finally { release(); }
  }
}
