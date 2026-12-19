import { createRequire } from "node:module";

export const { version }: { version: string } = createRequire(import.meta.url)("../package.json");
const repo = "Firefly-0206/xagent";

export async function checkUpdate(request = fetch): Promise<string> {
  const response = await request(`https://api.github.com/repos/${repo}/releases/latest`, {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (response.status === 404) return "未找到公开的正式版，请稍后再试。";
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
  const { tag_name: tag } = await response.json() as { tag_name?: unknown };
  if (typeof tag !== "string" || !/^v(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(tag)) {
    throw new Error("无法识别 GitHub 正式版标签");
  }
  const latest = tag.slice(1).split(".").map(Number);
  const current = version.split(".").map(Number);
  const change = latest.map((n, i) => n - current[i]).find(n => n !== 0);
  if (change && change > 0) {
    return `发现新版 ${tag}（当前 v${version}）\nhttps://github.com/${repo}/releases/tag/${tag}`;
  }
  return `当前 v${version}，未发现更新。`;
}
