import { expect, it } from "vitest";
import { checkUpdate, version } from "../src/version.js";

it.each(["v0.99.99", "v" + version])("does not suggest a downgrade for %s", async tag_name => {
  expect(await checkUpdate(async () => Response.json({ tag_name }))).toContain("未发现更新");
});

it("links to a newer release on the project repository", async () => {
  const tag_name = "v" + (Number(version.split(".")[0]) + 1) + ".0.0";
  const result = await checkUpdate(async () => Response.json({ tag_name }));
  expect(result).toContain("https://github.com/Firefly-0206/xagent/releases/tag/" + tag_name);
});

it("handles unpublished releases and surfaces API errors", async () => {
  expect(await checkUpdate(async () => new Response(null, { status: 404 }))).toContain("未找到");
  await expect(checkUpdate(async () => new Response(null, { status: 403 }))).rejects.toThrow("403");
  await expect(checkUpdate(async () => Response.json({ tag_name: "v2.0.0-beta" }))).rejects.toThrow("标签");
});
