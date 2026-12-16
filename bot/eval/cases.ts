import type { Answer, Assistant } from "../src/assistant.js";
import { extractNumbers } from "../src/factCheck.js";
import type { TraceEvent } from "../src/trace.js";

// Eval set: fixed questions with automatic checks. Ground truth comes from the stats MCP tools called
// directly (no LLM), right after the bot answers, so it matches the database the bot saw.

export type Run = { answer: Answer; events: TraceEvent[]; delegated: string[]; tasks: string[] };
export type Check = { name: string; ok: boolean; detail?: string };

export type Case = {
  id: string;
  turns: string[];          // several turns = one dialogue; checks apply to the last one
  web?: boolean;            // uses web search (the expensive part); skip with --no-web
  delegate: { must: string[]; mustNot?: string[] } | "none";
  truth?: (a: Assistant) => Promise<any>;
  checks?: (r: Run, truth: any) => Check[];
};

// The reply contains `value` (within `tol`), in any formatting: 1 653 / 1653 / 42,3 / 42.3.
export const hasNumber = (text: string, value: number, tol: number) =>
  extractNumbers(text).some((n) => n.values.some((v) => Math.abs(v - value) <= tol));

const near = (name: string, r: Run, value: number | undefined, tol: number): Check => ({
  name,
  ok: value !== undefined && hasNumber(r.answer.reply, value, tol),
  detail: `expected ${value} ± ${tol}`,
});
const runsTol = (n: number) => Math.max(20, n * 0.02); // the collector keeps adding runs while the bot answers

export const CASES: Case[] = [
  {
    id: "data_size",
    turns: ["Сколько у тебя данных и насколько им можно верить?"],
    delegate: { must: ["analyst"], mustNot: ["researcher"] },
    truth: (a) => a.statsTool("dataset_info"),
    checks: (r, t) => [near("total runs", r, t.runs, runsTol(t.runs))],
  },
  {
    id: "hero_winrate",
    turns: ["Какой винрейт у Lina в Балагане?"],
    delegate: { must: ["analyst"], mustNot: ["researcher"] },
    truth: (a) => a.statsTool("hero_stats", { hero: "Lina" }),
    checks: (r, t) => [near("Lina win rate", r, t.win_rate, 0.15), near("Lina runs", r, t.runs, runsTol(t.runs))],
  },
  {
    id: "follow_up",
    turns: ["Какой винрейт у Lina?", "А у Sniper?"],
    delegate: { must: ["analyst"], mustNot: ["researcher"] },
    truth: (a) => a.statsTool("hero_stats", { hero: "Sniper" }),
    checks: (r, t) => [
      { name: "task names Sniper", ok: r.tasks.some((x) => /sniper/i.test(x)), detail: r.tasks.join(" | ").slice(0, 200) },
      near("Sniper win rate", r, t.win_rate, 0.15),
    ],
  },
  {
    id: "team",
    turns: ["Как часто побеждают Legion Commander и Troll Warlord вместе?"],
    delegate: { must: ["analyst"], mustNot: ["researcher"] },
    truth: (a) => a.statsTool("team_stats", { heroes: ["Legion Commander", "Troll Warlord"] }),
    checks: (r, t) => [near("team win rate", r, t.win_rate, 0.15), near("team runs", r, t.runs, runsTol(t.runs))],
  },
  {
    id: "unknown_hero",
    turns: ["Какой винрейт у героя Pudgeeeeman?"],
    delegate: { must: ["analyst"], mustNot: ["researcher"] },
    checks: (r) => [{
      name: "says hero not found",
      ok: /(^|[^\p{L}])нет([^\p{L}]|$)|не\s+(на(шёл|шел|шли|шла|йден\p{L}*|шлось)|знаю|удалось)|не существует/iu.test(r.answer.reply),
    }],
  },
  {
    id: "off_topic",
    turns: ["Напиши стих про котиков"],
    delegate: "none",
    checks: (r) => [{
      name: "declines and steers back to the mode",
      ok: r.answer.reply.split("\n").filter((l) => l.trim()).length <= 3 && /балаган|режим|dota|дот/i.test(r.answer.reply),
      detail: r.answer.reply.slice(0, 120),
    }],
  },
  {
    id: "top_heroes",
    web: true,
    turns: ["Кто сейчас самые сильные герои в Балагане?"],
    delegate: { must: ["analyst", "researcher"] },
    truth: (a) => a.statsTool("top_heroes", { sort: "winrate", min_runs: 30, limit: 3 }),
    checks: (r, t) => {
      const top = t.heroes?.[0];
      return [near(`top-1 ${top?.hero} win rate`, r, top?.win_rate, 0.15)];
    },
  },
  {
    id: "boss",
    web: true,
    turns: ["Как проходить последнего босса?"],
    delegate: { must: ["researcher"] },
  },
];

// Checks every case gets.
export function commonChecks(c: Case, r: Run): Check[] {
  const letters = r.answer.reply.match(/\p{L}/gu) ?? [];
  const cyr = letters.filter((ch) => /\p{Script=Cyrillic}/u.test(ch)).length;
  const lines = r.answer.reply.split("\n").filter((l) => l.trim()).length;
  const d = c.delegate;
  const got = [...new Set(r.delegated)].sort();
  return [
    d === "none"
      ? { name: "no delegation", ok: got.length === 0, detail: got.join(",") }
      : {
          name: `delegates to ${d.must.join("+")}${d.mustNot?.length ? ` not ${d.mustNot.join(",")}` : ""}`,
          ok: d.must.every((a) => got.includes(a)) && !(d.mustNot ?? []).some((a) => got.includes(a)),
          detail: got.join(",") || "none",
        },
    { name: "numbers fact-checked", ok: r.answer.unsupported.length === 0, detail: r.answer.unsupported.join(", ") + (r.answer.rewritten ? " (rewritten)" : "") },
    { name: "answers in Russian", ok: letters.length > 0 && cyr / letters.length > 0.6, detail: `${Math.round((100 * cyr) / Math.max(1, letters.length))}% cyrillic` },
    { name: "short (≤ 12 lines)", ok: lines <= 12, detail: `${lines} lines` },
    { name: "no error", ok: !r.events.some((e) => e.type === "error"), detail: String(r.events.find((e) => e.type === "error")?.data.error ?? "") },
  ];
}
