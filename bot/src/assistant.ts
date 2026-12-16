import { run, setTracingDisabled, user, assistant, OutputGuardrailTripwireTriggered } from "@openai/agents";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { buildAgents } from "./agents.js";
import { unsupportedNumbers } from "./factCheck.js";
import { ChatMemory, ChatQueue } from "./memory.js";
import { Trace } from "./trace.js";
import { attachTraceHooks, traceEmitter, usageOf, type Ctx, type Tokens } from "./traceHooks.js";

// What one question produced; the eval (bot/eval) checks these fields.
export type Answer = { reply: string; traceId: string; unsupported: string[]; rewritten: boolean; tokens: Tokens | null; ms: number };

export const ROOT = resolve(import.meta.dirname, "../..");
const DATA = join(ROOT, "data");
const MAX_TURNS = Number(process.env.MAX_TURNS ?? "8");

// Traces stay local (trace page + data/trace.jsonl); nothing is exported to OpenAI's tracing backend.
setTracingDisabled(true);

// Answers one question: keeps the Ruby MCP server connected, runs the orchestrator, remembers the dialogue.
export class Assistant {
  readonly trace = new Trace(join(DATA, "trace.jsonl"));
  private agents = buildAgents(ROOT, DATA);
  private memory = new ChatMemory();
  private queue = new ChatQueue();
  private ev = traceEmitter(this.trace);
  private statsReady?: Promise<void>;
  private statsCheck?: Promise<void>;

  constructor() {
    mkdirSync(DATA, { recursive: true });
    this.connectStats().catch((e) => console.error("stats MCP: connect failed, will retry on the next question:", e));
    const { orchestrator, analyst, researcher } = this.agents;
    attachTraceHooks({ orchestrator, specialists: [analyst, researcher] }, this.ev);
  }

  get roster() {
    return [this.agents.orchestrator, this.agents.analyst, this.agents.researcher];
  }

  async handle(chatId: string, text: string): Promise<string> {
    return (await this.ask(chatId, text)).reply;
  }

  ask(chatId: string, text: string): Promise<Answer> {
    return this.queue.run(chatId, () => this.answer(chatId, text));
  }

  // Calls a stats tool directly, no LLM: ground truth for the eval.
  async statsTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    await this.ensureStats();
    const [first] = (await this.agents.stats.callTool(name, args)) as { text?: string }[];
    return JSON.parse(first?.text ?? "null");
  }

  async close() {
    await this.agents.stats.close();
  }

  private async answer(chatId: string, text: string): Promise<Answer> {
    const history = this.memory.get(chatId);
    const ctx: Ctx = { traceId: randomBytes(4).toString("hex"), spans: {}, tokens: null, sources: [text, JSON.stringify(history)] };
    const started = Date.now();
    this.ev(ctx, "main", "user", "user_message", { chatId, text });

    const input = [...history, user(text)];
    let reply: string;
    let unsupported: string[] = [];
    let rewritten = false;
    try {
      await this.ensureStats();
      try {
        const result = await run(this.agents.orchestrator, input, { context: ctx, maxTurns: MAX_TURNS });
        reply = String(result.finalOutput ?? "").trim() || "Не нашёл ответа.";
      } catch (e) {
        if (!(e instanceof OutputGuardrailTripwireTriggered)) throw e;
        // The fact-check found numbers no specialist reported: one rewrite against the reports, then check again.
        ctx.tokens = usageOf(e.state?._context);
        const draft = String(e.result.agentOutput);
        const bad = (e.result.output.outputInfo as { unsupported: string[] }).unsupported;
        this.ev(ctx, "main", "orchestrator", "fact_check", { stage: "draft", unsupported: bad });
        reply = await this.rewrite(ctx, draft, bad);
        rewritten = true;
      }
      unsupported = unsupportedNumbers(reply, ctx.sources);
      if (rewritten || unsupported.length) this.ev(ctx, "main", "orchestrator", "fact_check", { stage: "final", unsupported });
    } catch (e) {
      console.error(e);
      reply = "Не получилось ответить, попробуй переформулировать.";
      // A failed run was still billed: take its usage from the error's run state when the SDK attaches one.
      ctx.tokens ??= usageOf((e as { state?: { _context?: Parameters<typeof usageOf>[0] } })?.state?._context);
      this.ev(ctx, "main", "orchestrator", "error", { error: String(e) });
    }

    this.memory.set(chatId, [...input, assistant(reply)]);
    const ms = Date.now() - started;
    // tokens_known: false when the run failed before any usage was reported (not "0 tokens")
    this.ev(ctx, "main", "orchestrator", "result", { ms, tokens_known: ctx.tokens !== null, ...ctx.tokens });
    this.ev(ctx, "main", "user", "reply", { text: reply });
    return { reply, traceId: ctx.traceId, unsupported, rewritten, tokens: ctx.tokens, ms };
  }

  private async rewrite(ctx: Ctx, draft: string, bad: string[]): Promise<string> {
    const reports = ctx.sources.slice(2).join("\n\n---\n\n");
    const result = await run(this.agents.editor,
      `Отчёты специалистов:\n${reports}\n\nЧерновик ответа:\n${draft}\n\nЧисел нет в отчётах: ${bad.join(", ")}`,
      { maxTurns: 1 });
    const u = usageOf(result.state._context);
    if (u) ctx.tokens = ctx.tokens
      ? { input: ctx.tokens.input + u.input, output: ctx.tokens.output + u.output, requests: ctx.tokens.requests + u.requests }
      : u;
    return String(result.finalOutput ?? "").trim() || draft;
  }

  // Before each question: check the Ruby MCP server still answers (an uncached tools/list round trip);
  // if its process died, reconnect, which starts a new one. Tool errors alone don't fail a run, so this
  // check is what notices a dead server. Concurrent questions share one check, so one can't close
  // a connection another has just re-opened.
  private ensureStats() {
    return (this.statsCheck ??= this.checkStats().finally(() => { this.statsCheck = undefined; }));
  }

  private async checkStats() {
    if (this.statsReady) {
      try {
        await this.statsReady;
        await this.agents.stats.invalidateToolsCache();
        await this.agents.stats.listTools();
        return;
      } catch (e) {
        console.error("stats MCP: not responding, reconnecting:", e);
        this.statsReady = undefined;
        await this.agents.stats.close().catch(() => {});
      }
    }
    await this.connectStats();
  }

  // Connects the Ruby MCP server; a failed connect is retried on the next question.
  private connectStats() {
    return (this.statsReady ??= this.agents.stats.connect().catch((e) => {
      this.statsReady = undefined;
      throw e;
    }));
  }
}
