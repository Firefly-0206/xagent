// Stand-in for bridges/antigravity_bridge.py --daemon: same stdio JSON protocol, no SDK.
// argv: [bridgePath, "--daemon", "--mode", m, "--cwd", c, ("--system", s)?, ...]
import { createInterface } from "node:readline";

const args = process.argv.slice(3);
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? "" : args[i + 1];
};
let system = opt("--system");
let initializing = args.includes("--system-stdin");
const sessionId = `fake-${process.pid}`;
let turn = 0;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
function ready() {
if (system === "banner") process.stdout.write("loading SDK...\n");
if (system !== "stall") emit({ type: "ready", sessionId, mode: opt("--mode") });

}
if (!initializing) ready();
createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (initializing) { initializing = false; system = req; ready(); return; }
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
