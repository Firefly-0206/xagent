import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** PID reuse is possible. Only reclaim a live PID when its process started after the record. */
export function alive(pid: number, recordedAt: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; }
  if (pid === process.pid) return Date.now() - process.uptime() * 1000 <= recordedAt + 2000;
  try {
    const options = { encoding: "utf8" as const, timeout: 2500, windowsHide: true, env: { ...process.env, LC_ALL: "C" } };
    const started = process.platform === "win32"
      ? Number(execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-Command", "[DateTimeOffset]::new((Get-Process -Id " + pid + ").StartTime).ToUnixTimeMilliseconds()"], options))
      : Date.parse(execFileSync(existsSync("/usr/bin/ps") ? "/usr/bin/ps" : "/bin/ps", ["-p", String(pid), "-o", "lstart="], options).trim());
    return !Number.isFinite(started) || started <= recordedAt + 2000;
  } catch { return true; }

}

export const writeOwner = new AsyncLocalStorage<string>();

// Publish complete metadata atomically. A crashed publisher can only leave an unused temp file.
// Contenders reclaim a dead owner under a separate claim, rechecking after acquiring it.
function claim(path: string, depth = 0): { token: string; release: () => void } {
  if (depth > 5) throw Error("回收锁层级异常");
  const token = randomUUID();
  const tmp = join(dirname(path), token + ".tmp");
  const data = JSON.stringify({ pid: process.pid, token, created: Date.now() });
  const install = () => {
    try { linkSync(tmp, path); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      return false;
    }
  };
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    if (!install()) {
      const raw = readFileSync(path, "utf8");
      const owner = JSON.parse(raw);
      const pid = typeof owner === "number" ? owner : owner.pid;
      const time = typeof owner === "number" ? statSync(path).mtimeMs : owner.created;
      if (!Number.isFinite(time) || alive(pid, time)) throw Error("锁仍在使用");
      const guard = claim(path + ".recovery", depth + 1);
      try {
        if (readFileSync(path, "utf8") !== raw) throw Error("锁已更换");
        unlinkSync(path);
        if (!install()) throw Error("锁已被占用");
      } finally { guard.release(); }
    }
  } finally { unlinkSync(tmp); }
  let released = false;
  return { token, release() {
    if (released) return;
    released = true;
    if (existsSync(path) && readFileSync(path, "utf8") === data) unlinkSync(path);
  } };
}

export function acquireTaskLock(dir: string, id: string) {
  if (id !== "attempts" && !/^[a-f0-9]{12}$/.test(id)) throw Error("无效任务 ID");
  try { return claim(join(dir, id + ".lock")).release; }
  catch { throw Error("任务正在运行或无法锁定任务。"); }
}

export function acquireProjectLock(dir: string, name: "write.lock" | "subagent.lock") {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const main = join(dir, "write.lock");
  const child = join(dir, "subagent.lock");
  try {
    const parent = name === "subagent.lock" && process.env.XAGENT_WRITE_OWNER;
    if (parent) {
      const nested = claim(child);
      try {
        const owner = JSON.parse(readFileSync(main, "utf8"));
        if (parent !== owner.token || !alive(owner.pid, owner.created)) throw Error("父任务已结束");
        return Object.assign(nested.release, { token: nested.token });
      } catch (err) { nested.release(); throw err; }
    }
    const lock = claim(main);
    // A child may still be exiting after an interrupted parent.
    try { if (existsSync(child)) claim(child).release(); }
    catch (err) { lock.release(); throw err; }
    return Object.assign(lock.release, { token: lock.token });
  } catch {
    throw new Error("无法锁定项目，请确认没有其他任务运行。异常退出后可检查 " + main + " 和 subagent.lock");
  }
}
