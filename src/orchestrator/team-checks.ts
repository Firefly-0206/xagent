import { existsSync, readFileSync, lstatSync } from "node:fs";
import { dirname, join, isAbsolute, delimiter } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { runJsonlSubprocess } from "../providers/subprocess.js";

export interface IntegrationResult { verifiedHead?: string; ok: boolean; message: string; installedModules?: string; outputs?: Record<string, string> }

export const buildDirectories = ["dist", "build", "coverage", ".vitest"];

export function modulesIdentity(cwd: string, name = "node_modules"): string | undefined {
  const stat = lstatSync(join(cwd, name), { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? [stat.dev, stat.ino, stat.birthtimeNs].join(":") : undefined;
}

/** Only opt in from the launching environment, never from a repository's config. */
export async function checkIntegration(
  cwd: string,
  note: (message: string) => void,
  signal?: AbortSignal,
  onCommand?: (command: string) => void,
  pristine?: () => boolean
): Promise<IntegrationResult> {
  if (process.env.XAGENT_TEAM_CHECKS !== "1") return { ok: true, message: "未开启 npm 检查。" };
  const manifest = join(cwd, "package.json");
  if (!existsSync(manifest)) return { ok: true, message: "未找到 package.json，跳过 npm 检查。" };
  try {
    const { scripts } = JSON.parse(readFileSync(manifest, "utf8"));
    const checks = ["typecheck", "build", "test"].filter((key) => typeof scripts?.[key] === "string");
    if (!checks.length) return { ok: true, message: "未找到 typecheck、build 或 test 脚本。" };
    const commands = checks.map((key) => ["run", key]);
    if (existsSync(join(cwd, "package-lock.json"))) {
      commands.unshift(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
    }
    const modules = join(cwd, "node_modules");
    if (commands[0][0] === "ci" && lstatSync(modules, { throwIfNoEntry: false })) {
      return { ok: false, message: "集成目录已存在 node_modules，未运行 npm ci。" };
    }
    const absent = buildDirectories.filter(name => !lstatSync(join(cwd, name), { throwIfNoEntry: false }));
    let installedModules: string | undefined;
    // Avoid resolving npm.cmd from a repository via cmd.exe.
    const windows = process.platform === "win32";
    const npm = windows ? [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
      .filter(isAbsolute).map(dir => join(dir, "node_modules", "npm", "bin", "npm-cli.js"))
      .find(file => existsSync(file)) : undefined;
    if (windows && !npm) {
      throw Error("无法定位 npm-cli.js，请检查 Node 安装和 PATH。");
    }
    for (const args of commands) {
      if (signal?.aborted) return { ok: false, message: "已取消 npm 检查。" };
      const label = "npm " + args.join(" ");
      onCommand?.(label);
      note("正在集成工作区运行 " + label);
      // AbortSignal.any is absent on Node 20.0–20.2.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timeout = setTimeout(cancel, 300_000);
      signal?.addEventListener("abort", cancel, { once: true });
      let tail = "";
      const append = (text: string) => { tail = (tail + text).slice(-1800); };
      const result = await runJsonlSubprocess({
        binary: windows ? process.execPath : "npm",
        args: windows ? [npm!, ...args] : args,
        cwd,
        env: { CI: "true" },
        signal: controller.signal,
        onLine: (line) => append(line + "\n"),
        onStderr: append,
      }).finally(() => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
      });
      if (args[0] === "ci" && result.exitCode === 0) installedModules = modulesIdentity(cwd);
      if (result.aborted) return { installedModules, ok: false, message: label + (signal?.aborted ? " 已取消。" : " 超时。") };
      if (pristine && !pristine()) return { installedModules, ok:false, message:label + " 改变了已跟踪文件或索引，停止检查。" };
      if (result.exitCode !== 0) return { installedModules, ok: false, message: label + " 失败：\n" + stripVTControlCharacters(tail).trim() };
    }
    const outputs: Record<string, string> = {};
    for (const name of absent) {
      const identity = modulesIdentity(cwd, name);
      if (identity) outputs[name] = identity;
    }
    return { installedModules, outputs, ok: true, message: "检查通过：" + checks.join("、") + "。" };
  } catch (error) {
    return { ok: false, message: "npm 检查失败：" + String(error) };
  }
}
