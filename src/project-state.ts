import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProjectAccess } from "./project-access.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Store = "memory" | "tasks";

type Kind = Store | "sessions" | "plans" | "queues" | "reviews";
function base(kind: Kind) {
  if (kind !== "memory" && kind !== "tasks") return process.env["XAGENT_" + kind.toUpperCase() + "_DIR"] ||
    join(process.env.XAGENT_TASKS_DIR || join(homedir(), ".xagent"), kind);
  return process.env[kind === "tasks" ? "XAGENT_TASKS_DIR" : "XAGENT_MEMORY_DIR"] ||
    join(homedir(), ".xagent", kind);
}

export function stateDirectory(root: string, kind: Kind): string {
  const { dev, ino, birthtimeNs } = statSync(root, { bigint: true });
  return join(base(kind), hash(JSON.stringify([realpathSync.native(root), String(dev), String(ino), String(birthtimeNs)])));
}

// The old path alone cannot establish ownership. Require an explicit, content-bound opt-in.
export function migrateLegacy(access: ProjectAccess, kind: Store, confirm?: string): string {
  if (!access.trusted) throw new Error("请先核对并信任原项目，再迁移历史。");
  const { dev, ino, birthtimeNs } = statSync(access.root, { bigint: true });
  const keys = [hash(access.root)];
  if (access.legacyRoot !== access.root) {
    keys.unshift(hash(JSON.stringify([access.legacyRoot, String(dev), String(ino), String(birthtimeNs)])),
      hash(access.legacyRoot));
  }
  const key = keys.find(k => existsSync(join(base(kind), k))) ?? keys[0];
  const src = join(base(kind), key);
  const dest = stateDirectory(access.root, kind);
  if (!existsSync(src)) return "当前目录没有待迁移的旧版记录。";
  if (!lstatSync(src).isDirectory() || realpathSync.native(src) !== join(realpathSync.native(base(kind)), key)) {
    throw new Error("旧记录目录异常，拒绝迁移。");
  }
  if (existsSync(dest)) throw new Error("新记录目录已经存在，未覆盖。旧记录位于 " + src);
  const files = readdirSync(src).sort();
  const digest = createHash("sha256").update(dest);
  for (const name of files) {
    const path = join(src, name);
    const allowed = kind === "tasks" ? /^[a-f0-9]{12}\.json$/ : /^(?:[a-f0-9]{10}\.json|disabled)$/;
    if (!allowed.test(name) || !lstatSync(path).isFile()) throw new Error("存在锁、链接或未知文件，未迁移。");
    digest.update(name).update(createHash("sha256").update(readFileSync(path)).digest());
  }
  const code = digest.digest("hex").slice(0, 12);
  if (!confirm) return [
    `旧目录 ${src}（${files.length} 项）`, "旧版记录可能仅按路径保存。请确认这些数据属于当前项目，并停止所有旧版进程。",
    `确认迁移到 ${access.root} 请执行 xagent migrate ${kind} --confirm ${code}`,
  ].join("\n");
  if (confirm !== code || !access.trusted || existsSync(dest)) throw new Error("迁移范围已变更，请重新预览。");
  renameSync(src, dest);
  return `已迁移 ${files.length} 项 ${kind} 记录。`;
}
