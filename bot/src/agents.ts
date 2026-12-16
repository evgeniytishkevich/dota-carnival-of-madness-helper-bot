import { Agent, MCPServerStdio, webSearchTool } from "@openai/agents";
import { join } from "node:path";
import { numbersGuardrail } from "./factCheck.js";

// Orchestrator plans and writes the answer; specialists fetch facts.
// analyst: numbers from our own run database (Ruby MCP server). researcher: guides and patch notes (hosted web search).
// Sub-agents are attached to the orchestrator as tools (agent.asTool), so it can only delegate - it has no other tools.

export const MODELS = {
  orchestrator: process.env.MODEL_ORCHESTRATOR || "gpt-6.2-sol",
  analyst: process.env.MODEL_ANALYST || "gpt-6.2-sol",
  researcher: process.env.MODEL_RESEARCHER || "gpt-6.2-sol",
};

// researcher may only search these sites (hosted web_search domain filter)
export const SEARCH_DOMAINS = [
  "esports.ru", "cyber.sports.ru", "dota2.com", "liquipedia.net", "dota2.fandom.com",
  "reddit.com", "steamcommunity.com", "dotabuff.com",
];

export const ORCHESTRATOR_PROMPT = `Ты — бот-помощник по режиму Dota 2 «Балаган безумия» (Midway of Madness):
кооперативный PvE-режим на четверых, забеги по комнатам с боссами. Отвечаешь игрокам в Telegram.

Сам данные не ищешь: поручаешь специалистам (инструменты analyst и researcher) и собираешь ответ из их отчётов.
- analyst — цифры из нашей базы забегов (OpenDota): винрейты героев, популярные итоговые предметы,
  удачные связки героев, размер выборки.
- researcher — гайды, тир-листы, описания боссов и улучшений, патчноуты из интернета.

Правила:
- Вопрос про «кто сильный / что собирать» — вызови обоих в одном ходе (параллельно): цифры от analyst и мнение гайдов
  от researcher, потом сведи и отметь, где они расходятся.
- Чистые цифры — только analyst. Механики, боссы, улучшения режима — только researcher (их нет в статистике).
- Имена героев и предметов в поручении analyst пиши по-английски (Lina, Wraith King, Black King Bar).
- Всегда называй размер выборки. Если забегов меньше 30 — прямо скажи, что данных мало.
- Помни ограничения данных: сложность и улучшения внутри забега в статистике не видны, предметы — итоговые.
- Отвечай по-русски, коротко (до 8 строк), как в мессенджере. Можно выделять **жирным**, но без таблиц,
  заголовков и списков-матрёшек. Названия героев можно по-русски.
- Ничего не выдумывай: если специалисты не нашли — так и скажи. Каждое число в ответе должно быть из отчётов
  специалистов: ответ проверяется автоматически, и числа не из отчётов придётся исправлять.
- Вопрос не про «Балаган безумия» и не про Dota — одной-двумя строками вежливо откажи и предложи спросить про режим.
  Специалистов не зови.`;

export function buildAgents(root: string, dataDir: string) {
  // The MCP server gets the environment minus secrets: it needs Ruby/Bundler paths, not our tokens.
  const { OPENAI_API_KEY: _k, ANTHROPIC_API_KEY: _a, TELEGRAM_BOT_TOKEN: _t, OPENDOTA_API_KEY: _o, ...rest } = process.env;
  const env = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Record<string, string>;

  const stats = new MCPServerStdio({
    name: "stats",
    command: "ruby",
    args: [join(root, "stats/server.rb")],
    env: { ...env, BUNDLE_GEMFILE: join(root, "stats/Gemfile"), BALAGAN_DB: join(dataDir, "balagan.sqlite3") },
    cacheToolsList: true,
  });

  const analyst = new Agent({
    name: "analyst",
    model: MODELS.analyst,
    mcpServers: [stats],
    instructions: `Ты — аналитик статистики режима «Балаган безумия». Отвечай только цифрами из инструментов.
Если не знаешь объём данных, сначала вызови dataset_info. Имена героев и предметов — английские.
Обычно хватает 1–3 вызовов инструментов. Про предметы конкретного героя бери данные из hero_stats
(поле items, win_rate_with), item_stats — только когда спрашивают про сам предмет у разных героев. Верни короткий отчёт без таблиц: цифры, размер выборки по каждой цифре,
за какие дни данные (runs_by_day), оговорки. Никаких догадок от себя.`,
  });

  const researcher = new Agent({
    name: "researcher",
    model: MODELS.researcher,
    tools: [webSearchTool({ filters: { allowedDomains: SEARCH_DOMAINS }, searchContextSize: "low" })],
    instructions: `Ты — исследователь по режиму Dota 2 «Балаган безумия» (Midway of Madness, событие «Тёмный карнавал»,
вышел в декабре 2026). Найди ответ в гайдах и патчноутах и верни выжимку до 10 строк с 1–3 ссылками.
Указывай дату источника: режим часто обновляют, старые советы могут устареть.`,
  });

  const orchestrator = new Agent({
    name: "orchestrator",
    model: MODELS.orchestrator,
    instructions: ORCHESTRATOR_PROMPT,
    modelSettings: { parallelToolCalls: true },
    outputGuardrails: [numbersGuardrail], // every number in the answer must come from the specialists' data
    tools: [
      analyst.asTool({
        toolName: "analyst",
        inputBuilder: ({ params }) => params.input, // also exposes the task to hooks as rc.toolInput
        toolDescription: "Статистика забегов из нашей базы: винрейты героев, предметы, связки героев, объём данных. " +
                         "Передай самодостаточное поручение, имена героев и предметов — по-английски.",
      }),
      researcher.asTool({
        toolName: "researcher",
        inputBuilder: ({ params }) => params.input, // also exposes the task to hooks as rc.toolInput
        toolDescription: "Гайды, тир-листы, боссы, улучшения и патчноуты «Балагана безумия» из интернета.",
      }),
    ],
  });

  // Called only when the fact-check trips: fixes the numbers of a draft against the reports, no tools.
  const editor = new Agent({
    name: "editor",
    model: MODELS.orchestrator,
    instructions: `Ты редактор ответа бота. Тебе дают отчёты специалистов, черновик ответа и список чисел из черновика,
которых нет в отчётах. Замени каждое такое число на верное из отчётов или убери утверждение с ним.
Не добавляй новых чисел и фактов, остальной текст и стиль не меняй. Верни только исправленный ответ.`,
  });

  return { orchestrator, analyst, researcher, editor, stats };
}
