/** JSON.parse silently keeps the last occurrence. Inspect raw key tokens while
 * strings (including escaped quotes and Unicode escapes) are still available. */
export function uniqueJson(text: string): unknown {
  const value = JSON.parse(text);
  const objects: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (token[0] === "{") objects.push(new Set());
    else if (token[0] === "}") objects.pop();
    else if (token[1]) {
      const key = JSON.parse(token[0].slice(0,-token[1].length));
      const fields = objects.at(-1)!;
      if (fields.has(key)) throw Error("JSON 含重复字段，无法确认结论。");
      fields.add(key);
    }
  }
  return value;
}

/**
 * Unambiguous JSON extraction from a model's final text: the whole text, a ```json fence,
 * or the outermost {...} span. Used when a CLI does not hand back a parsed object itself.
 */
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const start = trimmed.indexOf("{");
  try {
    if (trimmed.startsWith("[") || start < 0) return uniqueJson(trimmed);
    // Never discard a truncated correction after the first complete object.
    const end = trimmed.lastIndexOf("}");
    if (end <= start) return undefined;
    const prefix = trimmed.slice(0,start);
    const suffix = trimmed.slice(end+1);
    if (/[{}]/.test(prefix + suffix)) return undefined;
    const fences = (prefix + suffix).match(/```/g)?.length ?? 0;
    if (fences && !(fences === 2 && /```(?:json)?\s*$/i.test(prefix) && /^\s*```/.test(suffix))) return undefined;
    return uniqueJson(trimmed.slice(start,end+1));
  } catch { return undefined; }
}
