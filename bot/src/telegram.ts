import { Bot } from "grammy";
import type { Assistant } from "./assistant.js";

// The model writes light markdown (**bold**, links); Telegram gets it as HTML.
function toTelegramHtml(md: string): string {
  const esc = md.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return esc
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/^#{1,6}\s+/gm, "");
}

// Telegram caps a message at 4096 characters: split on line breaks, hard-cut only a line that is itself too long.
function chunks(text: string, max = 3500): string[] {
  const out: string[] = [];
  let cur = "";
  for (let line of text.split("\n")) {
    while (line.length > max) { if (cur) out.push(cur), (cur = ""); out.push(line.slice(0, max)); line = line.slice(max); }
    if (cur && cur.length + 1 + line.length > max) out.push(cur), (cur = "");
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

// Private Telegram bot: only Telegram user ids from TELEGRAM_ALLOWED_IDS (and admins) may use it.
// Cost control on top of that: per-user daily question limit, admins exempt.
const ids = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const DAILY_LIMIT = Number(process.env.DAILY_QUESTIONS_PER_USER ?? "15");
const ADMINS = ids(process.env.TELEGRAM_ADMIN_IDS);
const ALLOWED = new Set([...ids(process.env.TELEGRAM_ALLOWED_IDS), ...ADMINS]);

export function startTelegram(assistant: Assistant, token: string) {
  const bot = new Bot(token);
  const used = new Map<string, { day: string; n: number }>();
  if (ALLOWED.size === 0) console.warn("TELEGRAM_ALLOWED_IDS and TELEGRAM_ADMIN_IDS are empty: the bot answers nobody");

  // Gate everything (commands included) before any handler runs. Checked by user id, which can't be changed,
  // and only in private chats, so adding the bot to a group doesn't open it to the group's members.
  const refused = new Set<string>();
  bot.use(async (ctx, next) => {
    const user = ctx.from ? String(ctx.from.id) : "";
    if (ctx.chat?.type === "private" && ALLOWED.has(user)) return next();
    console.log(`refused: user ${user || "?"} in ${ctx.chat?.type ?? "?"} chat`);
    // Tell a stranger their id once (so the owner can add them); stay silent after that and in groups.
    if (ctx.chat?.type === "private" && user && !refused.has(user)) {
      if (refused.size > 10_000) refused.clear();
      refused.add(user);
      await ctx.reply(`Это закрытый бот. Если тебе нужен доступ, передай владельцу свой id: ${user}`).catch(() => {});
    }
  });

  bot.command("start", (ctx) => ctx.reply(
    "Привет! Я помощник по «Балагану безумия» в Dota 2.\n" +
    "Спрашивай: кто сейчас сильнее всех, что собирать на героя, с кем лучше идти, как проходить босса.\n" +
    "Цифры — из моей базы забегов (OpenDota), советы — из гайдов. Сложность забега в статистике не видна."));

  bot.on("message:text", (ctx) => {
    const user = String(ctx.from.id);
    const day = new Date().toISOString().slice(0, 10);
    const u = used.get(user);
    const n = u?.day === day ? u.n : 0;
    if (n >= DAILY_LIMIT && !ADMINS.includes(user)) return void ctx.reply(`На сегодня лимит ${DAILY_LIMIT} вопросов, приходи завтра.`);
    if (used.size > 10_000) for (const [k, v] of used) if (v.day !== day) used.delete(k); // drop past days
    used.set(user, { day, n: n + 1 });

    // Not awaited: grammY keeps polling while agents work.
    void (async () => {
      const typing = setInterval(() => void ctx.replyWithChatAction("typing").catch(() => {}), 4_000);
      await ctx.replyWithChatAction("typing").catch(() => {});
      try {
        const reply = await assistant.handle(`tg:${ctx.chat.id}`, ctx.message.text.slice(0, 1000));
        for (const part of chunks(reply || "Не нашёл ответа.")) {
          // If Telegram rejects our HTML, send that part as plain text rather than losing the answer.
          await ctx.reply(toTelegramHtml(part), { parse_mode: "HTML", link_preview_options: { is_disabled: true } })
            .catch(() => ctx.reply(part, { link_preview_options: { is_disabled: true } }));
        }
      } catch (e) {
        console.error(e);
        await ctx.reply("Что-то сломалось, попробуй позже.");
      } finally {
        clearInterval(typing);
      }
    })();
  });

  bot.catch((e) => console.error(e));
  void bot.start();
  return bot;
}
