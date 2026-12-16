// Gateway settings, imported first by every entry point (bot and eval).
// They come from .env (env_file, so the host shell can't override them); ANTHROPIC_* names from
// the earlier setup are accepted too. The OpenAI client reads OPENAI_BASE_URL lazily, on the first request.
process.env.OPENAI_API_KEY ||= process.env.ANTHROPIC_API_KEY;
process.env.OPENAI_BASE_URL ||= process.env.ANTHROPIC_BASE_URL;
// Gateways are often configured without the /v1 suffix the OpenAI client expects.
const base = process.env.OPENAI_BASE_URL?.replace(/\/+$/, "");
if (base) process.env.OPENAI_BASE_URL = base.endsWith("/v1") ? base : `${base}/v1`;
if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY (and OPENAI_BASE_URL for a gateway) in .env");
