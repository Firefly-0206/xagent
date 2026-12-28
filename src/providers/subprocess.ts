import { turnEnvironment } from "../agents.js";
import { writeOwner } from "../project-lock.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface SpawnJsonlOptions {
  binary: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onLine: (line: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface SpawnJsonlOutcome {
  exitCode: number | null;
  stderr: string;
  aborted: boolean;
}

export function isCmdBatchFile(binaryPath: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);
}

/** Never pass provider arguments through cmd.exe, even for npm-generated shims. */
export function directCommand(binary: string, args: string[]): [string, string[]] {
  if (!isCmdBatchFile(binary)) return [binary, args];
  const shim = readFileSync(binary, "utf8");
  const match = /"(?:%dp0%|%~dp0)[\\/]*([^"%\r\n]+\.(?:[cm]?js|exe))"\s+%\*\s*$/im.exec(shim);
  if (match) {
    const entry = resolve(dirname(binary), match[1]);
    if (existsSync(entry)) {
      return /\.exe$/i.test(entry) ? [entry, args] : [process.execPath, [entry, ...args]];
    }
  }
  throw new Error("无法安全启动此批处理文件，请配置 .exe 或标准 npm 启动脚本：" + binary);
}

/** Track only processes launched by this instance. */
const running = new Set<ChildProcess>();
export function trackChild(child: ChildProcess): void {
  if (running.size === 0) process.once("exit", reapOnExit);
  running.add(child);
  const remove = () => {
    running.delete(child);
    if (!running.size) process.off("exit", reapOnExit);
  };
  child.once("exit", remove);
  child.once("error", remove);
}

export function stopChildren(): void {
  for (const child of running) killProcessSafely(child);
}

// The exit event cannot wait for asynchronous cleanup.
export function reapOnExit(): void {
  for (const child of running) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (process.platform === "win32") {
        spawnSync(resolve(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
          ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 2000 });
      } else process.kill(-child.pid, "SIGKILL");
    } catch { /* already exited */ }
  }
}

export function probe(binary: string, args: string[], options: {
  encoding: "utf8"; timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv;
}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(binary, args, { ...options, killSignal: "SIGKILL", maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr }));
  });
}

const stopping = new WeakSet<ChildProcess>();

export function killProcessSafely(child: ChildProcess): void {
  if (!child.pid || stopping.has(child)) return;
  stopping.add(child);
  const pid = child.pid;
  try {
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const killer = spawn(resolve(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore", timeout: 3000,
        windowsHide: true,
      });
      const fallback = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      };
      killer.on("error", fallback);
      killer.on("close", code => { if (code !== 0) fallback(); });
    } else {
      // POSIX children are group leaders. Descendants can keep pipes open after the leader exits.
      process.kill(-pid, "SIGTERM");
      setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
      }, 1000);
    }
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export async function runJsonlSubprocess(
  options: SpawnJsonlOptions
): Promise<SpawnJsonlOutcome> {
  const { binary, args, cwd, stdinText, env, signal, onLine, onStderr } = options;

  return new Promise<SpawnJsonlOutcome>((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, stderr: "Aborted", aborted: true });
      return;
    }

    // Inherit user's official environment untouched (removing nested session blockers if any)
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
      ...turnEnvironment(),
      PYTHONIOENCODING: "utf-8",
      NO_COLOR: "1",
    };
    // Allow spawning official `claude` even if user launches xagent from inside another Claude terminal
    delete childEnv.CLAUDECODE;
    const owner = writeOwner.getStore();
    if (owner) childEnv.XAGENT_WRITE_OWNER = owner;
    else delete childEnv.XAGENT_WRITE_OWNER;

    const child = spawn(...directCommand(binary, args), {
      cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    trackChild(child);
    // Inherited descriptors may outlive the CLI. Drain buffered records before closing.
    let drain: NodeJS.Timeout | undefined;
    child.once("exit", () => {
      drain = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 350);
    });
    let aborted = false;
    let deadline: NodeJS.Timeout | undefined;
    let stdoutBuffer = "";
    let stderrText = "";
    let inputError: Error | undefined;
    // A client may close its input before consuming a long prompt (exit, quota, cancellation).
    // Stream errors do not propagate to the ChildProcess error event.
    child.stdin.on("error", error => { inputError = error; });

    const onAbort = () => {
      aborted = true;
      killProcessSafely(child);
      deadline = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve({ exitCode: null, stderr: "Aborted", aborted: true });
      }, 4000);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIdx = stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (line.trim().length > 0) {
          onLine(line);
        }
        newlineIdx = stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: string) => {
      stderrText = (stderrText + chunk).slice(-65536);
      onStderr?.(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(drain);
      clearTimeout(deadline);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(drain);
      clearTimeout(deadline);
      if (signal) signal.removeEventListener("abort", onAbort);
      const trailing = stdoutBuffer.trim();
      if (trailing.length > 0) {
        onLine(trailing);
      }
      resolve({
        exitCode: inputError && code === 0 ? 1 : code,
        stderr: stderrText.trim() || inputError?.message || "",
        aborted,
      });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}
