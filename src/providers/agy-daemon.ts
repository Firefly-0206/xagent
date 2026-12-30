import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { PermissionMode, EffortLevel } from "../types.js";
import { resolveAgyCliModelFlag } from "../models.js";
import { killProcessSafely, trackChild } from "./subprocess.js";

export interface DaemonHandle {
  child: ChildProcessWithoutNullStreams;
  mode: PermissionMode;
  cwd: string;
  model?: string;
  effort?: EffortLevel;
  sessionId?: string;
}

async function stopDaemon(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  killProcessSafely(child);
  await exited;
}

export async function shutdownDaemon(handle: DaemonHandle): Promise<void> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  try {
    handle.child.stdin.write(JSON.stringify({ cmd: "shutdown" }) + "\n");
  } catch {
    // ignore
  }
  await stopDaemon(handle.child);
}

/** Start a bridge daemon without touching the adapter's persistent session state. */
export async function spawnDaemon(
  BRIDGE_SCRIPT_PATH: string,
  pythonBin: string,
  mode: PermissionMode,
  cwd: string,
  model?: string,
  effort?: EffortLevel,
  systemContext?: string,
  signal?: AbortSignal
): Promise<DaemonHandle> {
  if (signal?.aborted) throw Error("已取消执行");
  const args = [BRIDGE_SCRIPT_PATH, "--daemon", "--mode", mode, "--cwd", cwd];
  const resolved = resolveAgyCliModelFlag(model, effort);
  if (resolved.modelArg) args.push("--model", resolved.modelArg);
  if (resolved.effortArg) args.push("--effort", resolved.effortArg);
  if (systemContext) {
    args.push("--system-stdin");
  }

  const child = spawn(pythonBin, args, {
    detached: process.platform !== "win32",
    cwd,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  trackChild(child);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdin.on("error", () => killProcessSafely(child));

  let readySessionId: string | undefined;
  await new Promise<void>((resolveReady, rejectReady) => {
    let buf = "";
    let errBuf = "";
    const onAbort = () => onError(new Error("已取消执行"));
    const timer = setTimeout(() => onError(new Error("Antigravity SDK 启动超时")), 30_000);

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onData);
      child.stderr.off("data", onErr);
      child.off("close", onClose);
      child.off("error", onError);
    };

    const onData = (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        try {
          const msg = JSON.parse(line) as {
            type?: string;
            sessionId?: string;
            message?: string;
          };
          if (msg.type === "ready") {
            readySessionId = msg.sessionId;
            cleanup();
            resolveReady();
            return;
          } else if (msg.type === "error") {
            onError(new Error(msg.message || "Antigravity SDK 启动失败"));
            return;
          }
        } catch {
          // ignore non-json banner
        }
      }
    };

    const onErr = (chunk: string) => {
      errBuf = (errBuf + chunk).slice(-65536);
    };

    const onClose = (code: number | null) => {
      cleanup();
      rejectReady(
        new Error(errBuf.trim() || `Antigravity SDK 进程退出 (code ${code ?? "unknown"})`)
      );
    };

    const onError = (err: Error) => {
      cleanup();
      void stopDaemon(child).then(() => rejectReady(err), rejectReady);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", onData);
    child.stderr.on("data", onErr);
    child.on("close", onClose);
    child.on("error", onError);
    if (systemContext) child.stdin.write(JSON.stringify(systemContext) + "\n");
  });

  const handle: DaemonHandle = {
    child,
    mode,
    cwd,
    model,
    effort,
    sessionId: readySessionId,
  };
  return handle;
}
