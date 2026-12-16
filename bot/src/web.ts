import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, type Assistant } from "./assistant.js";
import type { TraceEvent } from "./trace.js";

// Trace page + web chat (demo without Telegram).
//   GET /  page · GET /events  SSE · GET /api/agents  roster · POST /api/chat {text}
export function startWeb(assistant: Assistant, port = Number(process.env.TRACE_PORT ?? 4567)) {
  const body = (req: IncomingMessage) =>
    new Promise<any>((res) => {
      let s = "";
      req.on("data", (c) => (s += c));
      req.on("end", () => { try { res(s ? JSON.parse(s) : {}); } catch { res({}); } });
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (o: unknown, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o));
    };
    // Every route: only answer under a local Host name, so a DNS-rebinding name pointing at 127.0.0.1
    // can't read the trace (it holds users' questions) or post questions.
    const local = (h?: string) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h ?? "");
    if (!local(req.headers.host)) return json({ error: "forbidden" }, 403);

    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(readFileSync(join(ROOT, "bot/web/index.html")));
    }
    if (url.pathname === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(": connected\n\n"); // flush headers now, so the page shows "live" before the first event
      const send = (e: TraceEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      assistant.trace.since(Number(url.searchParams.get("since") ?? 0)).forEach(send);
      assistant.trace.on("event", send);
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => { clearInterval(ping); assistant.trace.off("event", send); });
      return;
    }
    if (url.pathname === "/api/agents") {
      const desc: Record<string, string> = {
        orchestrator: "Планирует, поручает задачи специалистам, пишет ответ",
        analyst: "Статистика забегов из нашей базы (Ruby MCP): винрейты, предметы, связки",
        researcher: "Гайды и патчноуты: веб-поиск по сайтам о Dota",
      };
      return json(assistant.roster.map((a) => ({ name: a.name, model: String(a.model), description: desc[a.name] })));
    }
    if (url.pathname === "/api/chat" && req.method === "POST") {
      // Only the trace page itself may post: another site's request has a foreign Origin, and a JSON content type
      // forces a CORS preflight we never answer.
      const origin = req.headers.origin;
      if ((origin && !local(origin.replace(/^https?:\/\//, ""))) ||
          !req.headers["content-type"]?.startsWith("application/json")) return json({ error: "forbidden" }, 403);
      const { text } = await body(req);
      if (!text?.trim()) return json({ error: "empty" }, 400);
      assistant.handle("web", String(text).trim().slice(0, 1000)).catch((e) =>
        assistant.trace.emitEvent({ trace: "web", span: "main", agent: "user", type: "error", data: { error: String(e) } }));
      return json({ ok: true });
    }
    res.writeHead(404).end();
  });
  // In Docker the port is published to 127.0.0.1 only (see docker-compose.yml).
  server.listen(port, process.env.TRACE_HOST ?? "127.0.0.1");
  return server;
}
