/** Pulls the first JSON object out of a model reply (handles ```json fences and surrounding prose). */
export function extractJson(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const candidates = [fenced, text].filter((s): s is string => typeof s === "string");
  for (const c of candidates) {
    const start = c.indexOf("{");
    if (start < 0) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < c.length; i++) {
      const ch = c[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            const v = JSON.parse(c.slice(start, i + 1));
            return v && typeof v === "object" && !Array.isArray(v) ? v : null;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

/**
 * A tool call the model wrote in its native XML form instead of the JSON the engine asks for (ARN-226: 6 of 20 replies
 * were lost this way). Accepts `<invoke name="tool"><parameter name="input">{...}</parameter></invoke>` or one
 * `<parameter>` per input field. Returns {tool, input} for the FIRST call only, or null. The call is then checked
 * exactly like a JSON one (tool allowlist, policy), so this widens nothing.
 */
export function invokeCall(text: string): Record<string, unknown> | null {
  const m = /<invoke\s+name="([^"]{1,80})"\s*>([\s\S]*?)<\/invoke>/.exec(text);
  if (!m) return null;
  const params = [...m[2]!.matchAll(/<parameter\s+name="([^"]{1,80})"\s*>([\s\S]*?)<\/parameter>/g)];
  const value = (raw: string): unknown => {
    const t = raw.trim();
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  };
  const only = params.length === 1 && params[0]![1] === "input" ? value(params[0]![2]!) : undefined;
  const input = only && typeof only === "object" && !Array.isArray(only)
    ? only as Record<string, unknown>
    : Object.fromEntries(params.map((p) => [p[1]!, value(p[2]!)]));
  return { tool: m[1]!, input };
}
