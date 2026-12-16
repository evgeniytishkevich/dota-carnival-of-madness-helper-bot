import "../src/env.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Assistant, ROOT } from "../src/assistant.js";
import { CASES, commonChecks, type Check, type Run } from "./cases.js";

// Runs the eval set against the real agents and gateway (it costs tokens: about 5-8k per stats-only
// case, about 50k per web-search case).
//   npm run eval                    # all cases
//   npm run eval -- --no-web        # skip web-search cases (cheap)
//   npm run eval -- --only team,boss
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const cases = CASES.filter((c) => (!only || only.includes(c.id)) && !(args.includes("--no-web") && c.web));

const assistant = new Assistant();
const results: { id: string; checks: Check[]; reply: string; tokens: unknown; ms: number }[] = [];

for (const c of cases) {
  const chatId = `eval:${c.id}:${Date.now()}`;
  let run: Run | undefined;
  for (const turn of c.turns) {
    const answer = await assistant.ask(chatId, turn);
    const events = assistant.trace.since(0).filter((e) => e.trace === answer.traceId);
    const delegates = events.filter((e) => e.type === "delegate");
    run = { answer, events, delegated: delegates.map((e) => e.agent), tasks: delegates.map((e) => String(e.data.task)) };
  }
  const truth = c.truth ? await c.truth(assistant) : undefined;
  const checks = [...commonChecks(c, run!), ...(c.checks?.(run!, truth) ?? [])];
  results.push({ id: c.id, checks, reply: run!.answer.reply, tokens: run!.answer.tokens, ms: run!.answer.ms });

  const ok = checks.every((x) => x.ok);
  console.log(`\n${ok ? "PASS" : "FAIL"}  ${c.id}  (${(run!.answer.ms / 1000).toFixed(0)} s, ${JSON.stringify(run!.answer.tokens)})`);
  for (const x of checks) console.log(`  ${x.ok ? "✓" : "✗"} ${x.name}${x.ok ? "" : `  — ${x.detail ?? ""}`}`);
}

const passed = results.filter((r) => r.checks.every((x) => x.ok)).length;
const checksOk = results.flatMap((r) => r.checks).filter((x) => x.ok).length;
const checksAll = results.flatMap((r) => r.checks).length;
const tokens = results.reduce((s, r: any) => s + (r.tokens?.input ?? 0) + (r.tokens?.output ?? 0), 0);
console.log(`\n${passed}/${results.length} cases, ${checksOk}/${checksAll} checks passed, ${tokens} tokens`);

const dir = join(ROOT, "data/eval");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ models: assistant.roster.map((a) => [a.name, String(a.model)]), results }, null, 2));
console.log(`report: ${file.replace(ROOT + "/", "")}`);

await assistant.close();
process.exit(passed === results.length ? 0 : 1);
