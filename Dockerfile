# One image for both halves: Ruby (collector + MCP server) and Node (OpenAI Agents SDK bot).
# The bot spawns the Ruby MCP server as a child process over stdio, so both runtimes live together.
FROM node:22-bookworm-slim AS node

FROM ruby:3.3-slim-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates sqlite3 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY stats/Gemfile stats/Gemfile.lock stats/
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
 && cd stats && bundle install \
 && apt-get purge -y build-essential && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY bot/package.json bot/package-lock.json bot/
RUN cd bot && npm ci --no-audit --no-fund

COPY stats stats
COPY bot bot

RUN useradd -m app && mkdir -p /app/data && chown -R app /app
USER app
ENV LANG=C.UTF-8 TRACE_HOST=0.0.0.0
CMD ["npm", "--prefix", "bot", "start"]
