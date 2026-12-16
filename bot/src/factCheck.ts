import type { OutputGuardrail } from "@openai/agents";

// Number fact-check, without an LLM: every number in the final answer must appear in what the agents
// actually saw this turn: tool results, specialists' reports, the question and the dialogue history.
// A number may be rounded ("42%" for 42.3), but not invented. Small numbers (<= 10: "2 фазы", "1–3 героя")
// and years are skipped: they are mostly wording, and checking them only produces noise.

export type Num = { raw: string; values: number[]; decimals: number };

// 1 653 / 1 653 (nbsp) / 1653 / 42,3 / 42.3 / 1,653 (English thousands: read both ways)
const NUM = /(?<![\p{L}\d.,])(\d{1,3}(?:[   ]\d{3})+|\d+)(?:([.,])(\d+))?(?![\p{L}\d])/gu;

export function extractNumbers(text: string): Num[] {
  const out: Num[] = [];
  for (const m of text.matchAll(NUM)) {
    const int = m[1].replace(/[   ]/g, "");
    const frac = m[3];
    const values = [Number(frac ? `${int}.${frac}` : int)];
    if (frac?.length === 3 && m[2] === "," && int.length <= 3) values.push(Number(int + frac)); // "1,653"
    out.push({ raw: m[0], values, decimals: frac && values.length === 1 ? frac.length : 0 });
  }
  return out;
}

const ignorable = (n: Num) => n.values.every((v) => v <= 10 || (Number.isInteger(v) && v >= 2000 && v <= 2100));

// Numbers of `answer` not supported by any source (a source value rounded to the answer's precision counts).
export function unsupportedNumbers(answer: string, sources: string[]): string[] {
  const known = sources.flatMap((s) => extractNumbers(s).flatMap((n) => n.values));
  const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  return extractNumbers(answer)
    .filter((n) => !ignorable(n))
    .filter((n) => !n.values.some((a) => known.some((k) => Math.abs(round(k, n.decimals) - a) < 1e-9)))
    .map((n) => n.raw.trim());
}

// What the guardrail needs from the run context (filled by traceHooks.ts and assistant.ts).
export type FactSources = { sources: string[] };

// Trips when the orchestrator's answer has numbers nobody reported; assistant.ts then asks for one rewrite.
export const numbersGuardrail: OutputGuardrail = {
  name: "numbers_fact_check",
  execute: async ({ agentOutput, context }) => {
    const unsupported = unsupportedNumbers(String(agentOutput), (context.context as FactSources).sources ?? []);
    return { tripwireTriggered: unsupported.length > 0, outputInfo: { unsupported } };
  },
};
