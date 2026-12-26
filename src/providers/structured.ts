/**
 * Best-effort JSON extraction from a model's final text: the whole text, a ```json fence,
 * or the outermost {...} span. Used when a CLI does not hand back a parsed object itself.
 */
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try { return JSON.parse(trimmed); } catch { /* inspect prose below */ }
  const candidates: string[] = [];
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fences.length > 1) return undefined;
  if (fences.length) candidates.push(fences[0][1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}
