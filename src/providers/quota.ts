/**
 * Recognising "out of quota" failures from the three CLIs, and reading agy's quota table.
 *
 * Message sources:
 * - agy 1.5 (seen in real runs): "Individual quota reached. Please upgrade your subscription to
 *   increase your limits. Resets in 48h37m59s."
 * - Claude Code (strings in the binary): "You've hit your limit", "usage limit; resets ...",
 *   older builds "Claude AI usage limit reached|<epoch seconds>".
 * - Codex (strings in the binary): "You’ve hit your usage limit ...", "quota exceeded",
 *   "Your workspace is out of credits", "spend limit exceeded".
 * A plain rate limit (HTTP 429, "rate_limit_error") is transient and deliberately not matched.
 */

const QUOTA_PATTERNS: RegExp[] = [
  /usage limit/i,
  /hit your (?:\w+ )?(?:usage |spend(?:ing)? )?limit/i,
  /quota (?:reached|exceeded|exhausted|depleted)/i,
  /(?:insufficient[_ ]quota|usage_limit_reached|credit balance is too low|no remaining credits)/i,
  /quota_exceeded/i,
  /out of (?:extra )?(?:usage|credits)/i,
  /spend limit exceeded/i,
  /usage_not_included/i,
];

export function isQuotaError(message: string | undefined): boolean {
  if (!message) return false;
  // Codex uses a typographic apostrophe; normalise so "you’ve" and "you've" both match.
  const text = message.replace(/[’‘]/g, "'");
  return QUOTA_PATTERNS.some((re) => re.test(text));
}

/** Best-effort reset time from a quota message; undefined when the message gives none. */
export function parseQuotaReset(message: string, now: Date = new Date()): Date | undefined {
  // "Resets in 48h37m59s", "resets in 2d 3h", "resets in 45m"
  const normalized = message.replace(/(\d)\s*(days?|hours?|minutes?|seconds?)\b/gi, (_, n, unit) => n + unit[0])
    .replace(/([dhms])(?:\s*,\s*(?:and\s+)?|\s+and\s+)(?=\d)/gi, "$1 ");
  const rel = /(?:resets?\s+in\s+|^\s*(?=(?:\d+\s*[dhms]\s*)+$))((?:\d+\s*[dhms](?![a-z])\s*)+)/i.exec(normalized);
  if (rel) {
    let ms = 0;
    for (const m of rel[1].matchAll(/(\d+)\s*([dhms])/gi)) {
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      ms += n * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000);
    }
    if (ms > 0) return new Date(now.getTime() + ms);
  }

  // Older Claude Code: "Claude AI usage limit reached|1767225600"
  const epoch = /\|(\d{10})\b/.exec(message);
  if (epoch) return new Date(Number(epoch[1]) * 1000);

  // Do not silently interpret a timestamp with a time zone as local time.
  const iso = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(message);
  if (iso) {
    const date = new Date(iso[1]);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }

  // "resets 3pm", "resets at 3:30 PM" (local time; the next such moment)
  const clock = /(?:(?:resets?|try again|available again)\s+(?:at\s+)?|^\s*)(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(message);
  if (clock) {
    if (Number(clock[1]) < 1 || Number(clock[1]) > 12 || Number(clock[2] ?? 0) > 59) return undefined;
    let hour = Number(clock[1]) % 12;
    if (clock[3].toLowerCase() === "pm") hour += 12;
    const tail = message.slice(clock.index + clock[0].length);
    const zone = /^\s*\(([A-Za-z_+\-/0-9]+)\)/.exec(tail)?.[1];
    if (zone) {
      try {
        const fmt = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit",
          day: "2-digit", hour: "2-digit", minute: "2-digit",
        });
        const wallTime = (time: number) => {
          const parts = Object.fromEntries(fmt.formatToParts(time).map(p => [p.type, Number(p.value)]));
          return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
        };
        const current = wallTime(now.getTime());
        const target = new Date(current);
        target.setUTCHours(hour, Number(clock[2] ?? 0), 0, 0);
        if (target.getTime() <= current) target.setUTCDate(target.getUTCDate() + 1);
        let utc = target.getTime();
        for (let n = 0; n < 3; n++) utc += target.getTime() - wallTime(utc);
        return wallTime(utc) === target.getTime() ? new Date(utc) : undefined;
      } catch { return undefined; }
    }
    if (/^\s*(?:\(|[+-]\d|on\s|UTC|GMT)/i.test(tail)) return undefined;
    const at = new Date(now);
    at.setHours(hour, Number(clock[2] ?? 0), 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  }
  return undefined;
}

// ---- agy usage

/** Model groups that share a quota in agy ("Gemini Models", "Claude and GPT models"). */
export type AgyQuotaGroup = "gemini" | "claude-gpt";

export interface AgyQuotaWindow {
  group: AgyQuotaGroup;
  label: string;
  window: string;
  /** Percent left; undefined when the window is disabled for this plan. */
  remainingPct?: number;
  resetsAt?: Date;
}

function groupOf(label: string): AgyQuotaGroup | undefined {
  const l = label.toLowerCase();
  if (l.includes("gemini")) return "gemini";
  if (l.includes("claude") || l.includes("gpt")) return "claude-gpt";
  return undefined;
}

/**
 * Parse `agy usage`, tab separated, e.g.
 *   Gemini Models	Weekly Limit Remaining	0%	2026-12-20T14:00:46Z
 *   Gemini Models	Five Hour Limit Remaining	disabled
 *   Claude and GPT models	Weekly Limit Remaining	100%
 */
export function parseAgyUsage(text: string): AgyQuotaWindow[] {
  const windows: AgyQuotaWindow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const group = groupOf(cols[0]);
    if (!group) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if (!pct && cols[2].toLowerCase() !== "disabled") continue;
    const resetsAt = cols[3] ? new Date(cols[3]) : undefined;
    windows.push({
      group,
      label: cols[0],
      window: cols[1].replace(/\s*Remaining$/i, ""),
      remainingPct: pct ? Number(pct[1]) : undefined,
      resetsAt: resetsAt && !Number.isNaN(resetsAt.getTime()) ? resetsAt : undefined,
    });
  }
  return windows;
}

/** A group is exhausted when any of its enabled windows is at 0%; returns when it frees up. */
export function agyGroupStatus(
  windows: AgyQuotaWindow[],
  group: AgyQuotaGroup
): { known: boolean; exhausted: boolean; resetsAt?: Date } {
  const own = windows.filter((w) => w.group === group && w.remainingPct !== undefined);
  if (own.length === 0) return { known: false, exhausted: false };
  const empty = own.filter((w) => (w.remainingPct ?? 0) <= 0);
  if (empty.length === 0) return { known: true, exhausted: false };
  const resets = empty.map((w) => w.resetsAt?.getTime()).filter((t): t is number => t !== undefined);
  return {
    known: true,
    exhausted: true,
    resetsAt: resets.length ? new Date(Math.max(...resets)) : undefined,
  };
}

/**
 * Which quota group an agy model id draws from. No model means agy's own default, which is a
 * Gemini model (a run without --model failed with the Gemini quota while Claude models still ran).
 */
export function agyModelGroup(model: string | undefined): AgyQuotaGroup | undefined {
  if (!model) return "gemini";
  const l = model.toLowerCase();
  if (l.startsWith("gemini") || l === "orchestrator") return "gemini";
  if (l.startsWith("claude") || l.startsWith("gpt")) return "claude-gpt";
  return undefined;
}

export const AGY_GROUP_LABEL: Record<AgyQuotaGroup, string> = {
  gemini: "Gemini",
  "claude-gpt": "Claude/GPT",
};

/** Model used when agy has to move to the other group (base name; effort picks the tier). */
export const AGY_FALLBACK_MODEL: Record<AgyQuotaGroup, string> = {
  gemini: "gemini-4-neon",
  "claude-gpt": "claude-sonnet-5-5",
};

export function formatResetTime(at: Date | undefined, now: Date = new Date()): string {
  if (!at) return "重置时间未知";
  const ms = at.getTime() - now.getTime();
  if (ms <= 0) return "应已重置";
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const rel = h >= 24 ? `${Math.floor(h / 24)} 天 ${h % 24} 小时` : h > 0 ? `${h} 小时 ${m} 分` : `${m} 分钟`;
  const pad = (n: number) => String(n).padStart(2, "0");
  const abs = `${at.getMonth() + 1}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return `约 ${rel}后（${abs}）重置`;
}
