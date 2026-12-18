import chalk from "chalk";
import { formatUsage } from "./providers/usage.js";
import { AGENT_META, type AgentId, type RunTurnResult, type StreamEvent } from "./types.js";

/** Callbacks that print a run to the terminal for `xagent ask / council / review / team`. */
export function createHeadlessPrinter() {
  let currentStreamingAgent: AgentId | null = null;
  // One "started" line per agent until its result: retries inside a run send init again.
  const started = new Set<AgentId>();
  // Parallel agents interleave: finish a half-written line of streamed text before printing anything else.
  let midLine = false;
  const endLine = (): void => {
    if (midLine) process.stdout.write("\n");
    midLine = false;
  };
  return {
    onSystemNote: (note: string, tag?: string) => {
      endLine();
      currentStreamingAgent = null;
      console.log(chalk.cyan(`\n◆ ${tag ? `[${tag}] ` : ""}${note}`));
    },
    onStreamEvent: (ev: StreamEvent) => {
      if (ev.type === "init") {
        if (started.has(ev.agent)) return;
        endLine();
        started.add(ev.agent);
        console.log(chalk.bold(`\n● [${AGENT_META[ev.agent].name}] 已启动...`));
        currentStreamingAgent = ev.agent;
      } else if (ev.type === "thinking" && ev.text.trim().startsWith("[xagent]")) {
        // XAgent's own notes (model switched for quota, readonly second round), not model thinking.
        endLine();
        currentStreamingAgent = null;
        console.log(chalk.yellow(`  ↻ ${ev.text.trim().replace(/^\[xagent\]\s*/, "")}`));
      } else if (ev.type === "tool_call") {
        endLine();
        currentStreamingAgent = null;
        console.log(
          chalk.dim(`  ↳ 🛠 [${AGENT_META[ev.agent].name}] ${ev.toolName}${ev.summary ? `: ${ev.summary}` : ""}`)
        );
      } else if (ev.type === "tool_result") {
        endLine();
        currentStreamingAgent = null;
        const label = ev.toolName ? `${ev.toolName}: ` : "";
        console.log(
          ev.isError
            ? chalk.red(`    ✗ ${label}${ev.summary}`)
            : chalk.dim(`    ✓ ${label}${ev.summary}`)
        );
      } else if (ev.type === "text") {
        if (currentStreamingAgent !== ev.agent) {
          endLine();
          process.stdout.write(chalk.bold(`\n[${AGENT_META[ev.agent].name}]:\n`));
          currentStreamingAgent = ev.agent;
        }
        process.stdout.write(ev.text);
        if (ev.text.length > 0) midLine = !ev.text.endsWith("\n");
      } else if (ev.type === "done") {
        endLine();
        currentStreamingAgent = null;
      } else if (ev.type === "error") {
        endLine();
        currentStreamingAgent = null;
        console.error(chalk.red(`\n✖ [${AGENT_META[ev.agent].name}] ${ev.message}`));
      }
    },
    onAgentResult: (res: RunTurnResult, tag?: string) => {
      endLine();
      currentStreamingAgent = null;
      started.delete(res.agent);
      if (res.notStreamed) {
        // Nothing of this answer was printed while it ran (raw JSON is held back): show it now.
        const label = res.modelUsed?.startsWith("xagent") ? res.modelUsed : AGENT_META[res.agent].name;
        console.log(chalk.bold(`\n● ${tag ? `[${tag}] ` : ""}${label}`));
        if (res.ok) console.log(res.text);
      }
      if (!res.usage) return;
      console.log(
        chalk.dim(`  ⓘ [${AGENT_META[res.agent].name}] ${(res.durationMs / 1000).toFixed(1)}s · ${formatUsage(res.usage)}`)
      );
    },
  };
}
