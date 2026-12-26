// Stand-in for bridges/antigravity_bridge.py --daemon: same stdio JSON protocol, no SDK.
// argv: [bridgePath, "--daemon", "--mode", m, "--cwd", c, ("--system", s)?, ...]
import { createInterface } from "node:readline";

const args = process.argv.slice(3);
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? "" : args[i + 1];
};
const system = opt("--system");
const sessionId = `fake-${process.pid}`;
let turn = 0;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
if (system === "banner") process.stdout.write("loading SDK...\n");
if (system !== "stall") emit({ type: "ready", sessionId, mode: opt("--mode") });

createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.cmd === "shutdown") process.exit(0);
  if (req.cmd === "chat") {
    turn += 1;
    emit({ type: "init", sessionId });
    if (req.prompt === "wait-for-cancel") return;
    const text = `session=${sessionId} turn=${turn} system=[${system}] prompt=[${req.prompt}]`;
    emit({ type: "text", text });
    emit({ type: "done", fullText: text, sessionId, durationMs: 1 });
  }
});
