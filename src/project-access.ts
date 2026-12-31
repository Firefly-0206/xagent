import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, isAbsolute, sep, resolve } from "node:path";

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

/** Resolve symlinks before checking scope. Never create a requested directory. */
export function scopedDirectory(root: string, requested?: string): string {
  if (!requested?.trim()) return root;
  const base = realpathSync.native(root);
  const dir = realpathSync.native(resolve(base, requested.trim()));
  if (!within(base, dir) || !statSync(dir).isDirectory()) throw new Error("子代理目录必须位于当前项目内。");
  return dir;
}

export function savePrivate(path: string, data: unknown, pretty = false): void {
  const tmp = path + "." + randomBytes(8).toString("hex");
  const content = pretty ? JSON.stringify(data, null, 2) + "\n" : JSON.stringify(data);
  writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, path); }
  catch (error) {
    try { unlinkSync(tmp); } catch { /* preserve the original error */ }
    throw error;
  }
}

export class ProjectAccess {
  readonly root: string;
  readonly legacyRoot: string;
  readonly dir: string;
  private readonly initialLock: string;
  private readonly stateRoot: string;
  get lockDir() {
    if (this.resolveLock()!==this.initialLock) throw Error("仓库层级已变化，请重新打开项目。");
    return this.initialLock;
  }
  private resolveLock() {
    let checkout=this.root;
    while (dirname(checkout)!==checkout && !existsSync(join(checkout,".git"))) checkout=dirname(checkout);
    if (checkout===this.root || !existsSync(join(checkout,".git"))) return this.dir;
    const stat=statSync(checkout,{bigint:true});
    const key=JSON.stringify([checkout,String(stat.dev),String(stat.ino)]);
    return join(this.stateRoot,createHash("sha256").update(key).digest("hex"));
  }
  private readonly file: string;
  private readonly identity: string;
  private once = false;

  constructor(cwd: string, stateDir = join(homedir(), ".xagent", "projects")) {
    this.legacyRoot = realpathSync(cwd);
    this.root = realpathSync.native(cwd);
    const stat = statSync(this.root, { bigint: true });
    this.identity = JSON.stringify([this.root, String(stat.dev), String(stat.ino)]);
    this.dir = join(stateDir, createHash("sha256").update(this.identity).digest("hex"));
    // Trust and journals stay scoped to the launch directory. Serialize overlapping Git checkouts.
    this.stateRoot=stateDir;
    this.initialLock=this.resolveLock();
    this.file = join(this.dir, "trust.json");
  }

  private configFingerprint(root = this.root): string {
    const fingerprint = (path: string) => {
      try {
        const file = join(root, path);
        const canonical = realpathSync.native(file);
        if (canonical !== file) throw new Error("请先检查配置文件链接：" + file);
        return createHash("sha256").update(readFileSync(file)).digest("hex");
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "absent";
        throw error;
      }
    };
    const base = fingerprint(".xagent.json");
    const extra = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json",
      ".codex/config.toml", ".codex/hooks.json"].map(fingerprint);
    return extra.every(x => x === "absent") ? base : JSON.stringify([base, ...extra]);
  }

  /** Only for leases selected by the engine. Never persist a grant for a checkout. */
  trustsLease(path: string): boolean {
    try {
      const parent = join(this.root, ".xagent", "worktrees");
      const child = realpathSync.native(path);
      return this.trusted && dirname(child) === parent && realpathSync.native(parent) === parent &&
        this.configFingerprint(child) === this.configFingerprint();
    } catch { return false; }
  }

  get trusted(): boolean {
    try {
      const stat = statSync(this.root, { bigint: true });
      const current = JSON.stringify([realpathSync.native(this.root), String(stat.dev), String(stat.ino)]);
      const grant = JSON.parse(readFileSync(this.file, "utf8"));
      return current === this.identity && grant.identity === current &&
        (grant.config ?? "absent") === this.configFingerprint();
    } catch {
      return false;
    }
  }

  get canWrite(): boolean { return this.once || this.trusted; }
  get singleUse(): boolean { return this.once; }
  cancelOnce(): void { this.once = false; }

  status(): string {
    const level = this.once ? "仅下一次写入" : this.trusted ? "已信任" : "未信任 · 只读";
    return `项目：${this.root}\n授权：${level}\n/trust once 临时写入一次 · /trust allow 持久信任 · /trust revoke 撤销\n写入可修改文件并运行命令，仅对可信项目授权。`;
  }

  change(action: string): string {
    if (!action || action === "status") return this.status();
    if (action === "once") {
      this.once = true;
    } else if (action === "allow") {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      savePrivate(this.file, { identity: this.identity, config: this.configFingerprint() });
      this.once = false;
    } else if (action === "revoke") {
      this.once = false;
      try { unlinkSync(this.file); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    } else {
      throw new Error("用法：/trust [status|once|allow|revoke]");
    }
    return this.status();
  }

  consumeWrite(): void {
    if (!this.canWrite) throw new Error("未获写入授权。请先使用 /trust once 或在确认项目可信后运行 xagent trust allow。");
    this.once = false;
  }
}
