import "./env.js"; // first: gateway settings
import { Assistant } from "./assistant.js";
import { startTelegram } from "./telegram.js";
import { startWeb } from "./web.js";

const assistant = new Assistant();
startWeb(assistant);
console.log(`Trace page: http://127.0.0.1:${process.env.TRACE_PORT ?? 4567}`);

if (process.env.TELEGRAM_BOT_TOKEN) {
  startTelegram(assistant, process.env.TELEGRAM_BOT_TOKEN);
  console.log("Telegram bot started");
} else {
  console.log("TELEGRAM_BOT_TOKEN not set: web chat only");
}
