import { spawn, type ChildProcess } from "node:child_process";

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

export function killProcessSafely(child: ChildProcess): void {
  if (!child.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const fallback = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      };
      killer.on("error", fallback);
      killer.on("close", code => { if (code !== 0) fallback(); });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup error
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
      PYTHONIOENCODING: "utf-8",
      NO_COLOR: "1",
    };
    // Allow spawning official `claude` even if user launches xagent from inside another Claude terminal
    delete childEnv.CLAUDECODE;

    const child = spawn(binary, args, {
      cwd,
      env: childEnv,
      shell: isCmdBatchFile(binary),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let aborted = false;
    let stdoutBuffer = "";
    let stderrText = "";
    let inputError: Error | undefined;
    // A client may close its input before consuming a long prompt (exit, quota, cancellation).
    // Stream errors do not propagate to the ChildProcess error event.
    child.stdin.on("error", error => { inputError = error; });

    const onAbort = () => {
      aborted = true;
      killProcessSafely(child);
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
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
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
