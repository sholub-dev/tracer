import { z } from "zod";

import type { ToolSet } from "ai";

// Capability travels with the actual implementation, never with a tool name or a model description.
const approved = new WeakMap<object, "nrql" | "read">();
export function diagnosticRead<T extends object>(reader: T, kind: "nrql" | "read" = "read"): T {
  approved.set(reader, kind);
  return reader;
}

export function isDiagnosticRead(value: unknown) {
  return !!value && typeof value === "object" && approved.has(value);
}

export function fixedWindow(query: string, at: number, timeZone?: string): string {
  // Only unambiguous fixed duration clauses. Preserve historical endpoints, subqueries,
  // combined durations, comments and escaped literals.
  if (query.includes("\\")) return query;
  const masked = query.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, (s) => " ".repeat(s.length));
  if (/;|--|\/\*|\/\/|\(\s*(?:select|from)\b/i.test(masked)) return query;
  if (/['"`]/.test(masked) || masked.match(/\bsince\b/gi)?.length !== 1 || (masked.match(/\buntil\b/gi)?.length ?? 0) > 1)
    return query;
  // New Relic evaluates "ago" when the request reaches it. If the model
  // supplied the current minute as a literal end, align the relative start
  // to that same minute. Leave other calendar windows and timezones intact.
  if (timeZone && !/\bWITH\s+TIMEZONE\b/i.test(masked)) {
    const relative = /\bsince\s+\d+\s+(?:seconds?|minutes?|hours?)\s+ago\s+until\s+/i.exec(masked);
    if (relative) {
      const end = Math.floor(at / 60000) * 60000;
      const literal = new Date(end).toLocaleString("sv-SE", { timeZone, hourCycle: "h23" });
      const clause = relative[0].trimEnd();
      const start = relative.index + clause.length;
      const quoted = /^\s+'(\d{4}-\d\d-\d\d \d\d:\d\d:00)'(?=\s|$)/.exec(query.slice(start));
      if (quoted?.[1] === literal && query.slice(relative.index, start) === clause) {
        const aligned = query.slice(0, start) + " now" + query.slice(start + quoted[0].length);
        const anchored = fixedWindow(aligned, end);
        if (anchored !== aligned) return anchored;
      }
    }
  }
  const m =
    /\bsince\s+(\d+)\s+(seconds?|minutes?|hours?|days?)\s+ago(?:\s+until\s+(?:now|(\d+)\s+(seconds?|minutes?|hours?|days?)\s+ago))?(?=\s|$)/i.exec(
      masked,
    );
  if (!m || /\buntil\b/i.test(masked) !== /\buntil\b/i.test(m[0]) || query.slice(m.index, m.index + m[0].length) !== m[0])
    return query;
  // NRQL defaults to UTC. Leave explicitly zoned days to the provider across DST.
  if (/\bdays?\b/i.test(m[0]) && /\bWITH\s+TIMEZONE\b/i.test(masked)) return query;
  const offset = (n: string, u: string) => Number(n) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[u[0].toLowerCase()]!;
  const begin = at - offset(m[1], m[2]),
    end = m[3] ? at - offset(m[3], m[4]) : at;
  if (!(begin > 1e12 && end > begin)) return query;
  return query.slice(0, m.index) + "SINCE " + begin + " UNTIL " + end + query.slice(m.index + m[0].length);
}

export function anchorReads<T extends Record<string, unknown>>(all: T, at: number, timeZone?: string): T {
  return Object.fromEntries(
    Object.entries(all).map(([name, value]) => {
      if (approved.get(value as object) !== "nrql") return [name, value];
      const reader = value as ToolSet[string];
      return [
        name,
        diagnosticRead({
          ...reader,
          ...(reader.inputSchema instanceof z.ZodObject && {
            inputSchema: reader.inputSchema.extend({
              shiftWeeks: z.number().int().min(1).max(52).optional().describe(
                "For a matched historical read shift the entire relative window back N exact weeks. Repeat the original SINCE and COMPARE WITH. Example: shiftWeeks 2 with SINCE 1 hour ago COMPARE WITH 1 week ago reads weeks 2 and 3. Do not also change the offsets."
              ),
            }),
          }),
          execute: (args: { query: string; title?: string; shiftWeeks?: number }, options: Parameters<NonNullable<typeof reader.execute>>[1]) => {
            const { shiftWeeks, ...input } = args;
            const shift = shiftWeeks ?? 0;
            const query = fixedWindow(input.query, at - shift * 7 * 86_400_000, shift ? undefined : timeZone);
            if (shift && (query === input.query || !Number.isInteger(shift) || shift < 1 || shift > 52))
              return Promise.resolve({ error: "shiftWeeks requires a simple relative SINCE in days, hours, minutes or seconds. Use the original time window." });
            return reader.execute!({ ...input, query }, options);
          },
        }),
      ];
    }),
  ) as T;
}
