import type { Agent, RunContext } from "@openai/agents";
import type { Trace } from "./trace.js";

// Agent lifecycle hooks -> trace events (the tree on the trace page).
// A sub-agent's span is the call id of the orchestrator's tool call that started it.

export type Tokens = { input: number; output: number; requests: number };

// Per-question context, shared by the orchestrator and the sub-agent runs it starts.
export type Ctx = {
  traceId: string;
  spans: Record<string, string>; // "agent\ntask" -> span of the orchestrator's delegation (parallel calls stay apart)
  tokens: Tokens | null;         // null until the orchestrator finishes
  sources: string[];             // what the agents saw this turn: question, history, tool results, reports (fact-check)
};

export type Emit = (ctx: Ctx, span: string, agent: string, type: string, data: Record<string, unknown>, parent?: string) => void;

export const traceEmitter = (trace: Trace): Emit => (ctx, span, agent, type, data, parent) =>
  void trace.emitEvent({ trace: ctx.traceId, span, parent, agent, type, data });

type Call = { callId?: string; arguments?: string } | undefined;

export function attachTraceHooks(
  agents: { orchestrator: Agent<any, any>; specialists: Agent<any, any>[] },
  ev: Emit,
) {
  const { orchestrator, specialists } = agents;
  const ctxOf = (rc: RunContext<unknown>) => rc.context as Ctx;
  const subs = new Set(specialists.map((a) => a.name));
  const taskOf = (call: Call) => {
    const raw = call?.arguments ?? "";
    try { return String(JSON.parse(raw).input ?? raw); } catch { return raw; }
  };

  orchestrator.on("agent_tool_start", (rc, tool, details) => {
    if (!subs.has(tool.name)) return;
    const call = details?.toolCall as Call;
    const task = taskOf(call);
    const span = call?.callId ?? `${tool.name}-${Date.now()}`;
    ctxOf(rc).spans[`${tool.name}\n${task}`] = span;
    ev(ctxOf(rc), span, tool.name, "delegate", { task, description: tool.name }, "main");
  });
  orchestrator.on("agent_tool_end", (rc, tool, result, details) => {
    if (!subs.has(tool.name)) return;
    const span = ctxOf(rc).spans[`${tool.name}\n${taskOf(details?.toolCall as Call)}`] ?? "main";
    ctxOf(rc).sources.push(String(result));
    ev(ctxOf(rc), span, tool.name, "subagent_report", { output: String(result).slice(0, 2000) });
  });

  // A sub-agent run's context carries its task (toolInput, captured via inputBuilder in agents.ts),
  // which maps it back to the delegation that started it.
  const spanOf = (rc: RunContext<unknown>, name: string) => {
    const task = (rc.toolInput as { input?: string } | undefined)?.input;
    return (task !== undefined && ctxOf(rc).spans[`${name}\n${task}`]) || "main";
  };

  for (const agent of specialists) {
    agent.on("agent_tool_start", (rc, tool, details) => {
      let input: unknown = (details?.toolCall as Call)?.arguments ?? "";
      try { input = JSON.parse(String(input)); } catch { /* keep raw */ }
      ev(ctxOf(rc), spanOf(rc, agent.name), agent.name, "tool_call", { tool: tool.name, input });
    });
    agent.on("agent_tool_end", (rc, tool, result) => {
      ctxOf(rc).sources.push(String(result));
      ev(ctxOf(rc), spanOf(rc, agent.name), agent.name, "tool_result", { tool: tool.name, error: false, output: String(result).slice(0, 2000) });
    });
    agent.on("agent_end", (rc) => ev(ctxOf(rc), spanOf(rc, agent.name), agent.name, "llm_call", { model: String(agent.model) }));
  }

  // Usage is shared between the orchestrator and the sub-agent runs it starts, so the orchestrator's
  // usage at its end is already the total for the question. Summing per agent would count sub-agents twice.
  orchestrator.on("agent_end", (rc) => {
    const ctx = ctxOf(rc);
    ctx.tokens = usageOf(rc);
    ev(ctx, "main", orchestrator.name, "llm_call", { model: String(orchestrator.model), ...ctx.tokens });
  });
}

export const usageOf = (rc?: { usage: { inputTokens: number; outputTokens: number; requests: number } }): Tokens | null =>
  rc ? { input: rc.usage.inputTokens, output: rc.usage.outputTokens, requests: rc.usage.requests } : null;
