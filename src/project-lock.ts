import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function acquireProjectLock(dir: string, name: "write.lock" | "subagent.lock"): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, name);
  try {
    // Serialize stale-lock recovery. Re-read the owner under the recovery lock
    // so concurrent contenders cannot remove a newly acquired write lock.
    if (existsSync(lock)) {
      const recovery = lock + ".recovery";
      writeFileSync(recovery, String(process.pid), { flag: "wx", mode: 0o600 });
      try {
        const pid = Number(readFileSync(lock, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") unlinkSync(lock);
          }
        }
      } finally { unlinkSync(recovery); }
    }
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error(`无法锁定项目，请确认没有其他任务运行。异常退出后可检查 ${lock}`);
  }
  return () => unlinkSync(lock);
}
