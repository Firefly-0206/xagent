#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(__dirname, "../dist/cli.js");
const srcEntry = resolve(__dirname, "../src/cli.tsx");

if (existsSync(distEntry)) {
  await import(pathToFileURL(distEntry).href);
} else {
  const tsxBin = resolve(__dirname, "../node_modules/tsx/dist/cli.mjs");
  if (!existsSync(srcEntry) || !existsSync(tsxBin)) {
    console.error("XAgent 构建文件缺失，请重新安装。源码目录请运行 npm ci 和 npm run build。");
    process.exit(1);
  }
  const child = spawn(process.execPath, [tsxBin, srcEntry, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}
