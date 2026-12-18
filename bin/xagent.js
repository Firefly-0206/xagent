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
  const tsxBin = resolve(
    __dirname,
    process.platform === "win32"
      ? "../node_modules/.bin/tsx.cmd"
      : "../node_modules/.bin/tsx"
  );
  const child = spawn(tsxBin, [srcEntry, ...process.argv.slice(2)], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}
