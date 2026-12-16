#!/usr/bin/env ruby
# frozen_string_literal: true

# MCP server (stdio) over the Midway of Madness run database.
# The Node agents call these tools; the same server works in Claude Code:
#   claude mcp add balagan -- docker compose run --rm -T bot ruby stats/server.rb
require "bundler/setup"
require "mcp"
require "json"
require_relative "lib/db"

DB = Balagan::DB.open
MIN_DURATION = Integer(ENV.fetch("MIN_RUN_SECONDS", "180")) # shorter runs are abandons/disconnects

# Helper names avoid clashing with methods of MCP::Tool (e.g. Class#name), since tool blocks run in its scope.
def reply(obj) = MCP::Tool::Response.new([{ type: "text", text: JSON.pretty_generate(obj) }])
def q(sql, *args) = DB.execute(sql, args)
# Event items (ids 12xxx/13xxx) are not in OpenDota's constants: name them by hand in event_items.json.
EVENT_ITEMS = begin
  JSON.parse(File.read(File.join(__dir__, "event_items.json"))).reject { |k, _| k.start_with?("_") }
rescue Errno::ENOENT
  {}
end

def label(kind, id)
  return EVENT_ITEMS[id.to_s] if kind == "item" && EVENT_ITEMS[id.to_s]

  q("SELECT name FROM constants WHERE kind = ? AND id = ?", kind, id).dig(0, "name") ||
    "#{kind == 'item' ? 'event item' : 'hero'} ##{id}"
end

# Wilson score lower bound (95%): ranks winrates fairly when sample sizes differ.
def wilson(wins, n)
  return 0.0 if n.zero?

  z = 1.96
  p = wins.to_f / n
  ((p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n)).round(3)
end

def pct(a, b) = b.zero? ? 0.0 : (100.0 * a / b).round(1)

VALID = "r.duration >= #{MIN_DURATION}"

def resolve_hero(hero)
  return Integer(hero) if hero.to_s.match?(/\A\d+\z/)

  rows = q("SELECT id, name FROM constants WHERE kind = 'hero' AND lower(name) LIKE ?", "%#{hero.to_s.downcase}%")
  raise ArgumentError, "hero not found: #{hero}. Use hero_lookup." if rows.empty?

  (rows.find { _1["name"].casecmp?(hero.to_s) } || rows.first)["id"]
end

READ = { read_only_hint: true, destructive_hint: false, idempotent_hint: true, open_world_hint: false }.freeze
server = MCP::Server.new(
  name: "balagan-stats", version: "1.0.0",
  instructions: "Statistics of Dota 2 'Midway of Madness' (Балаган безумия) PvE runs collected from OpenDota. " \
                "Win = the 4-player team beat the run. Difficulty and in-run upgrades are NOT in the data."
)

server.define_tool(
  name: "dataset_info", annotations: READ,
  description: "How much data there is: runs, overall win rate, date range. Call this before quoting numbers.",
  input_schema: { properties: {} }
) do |**|
  r = q("SELECT count(*) n, sum(win) w, min(start_time) a, max(start_time) b FROM runs r WHERE #{VALID}").first
  reply(runs: r["n"], wins: r["w"], win_rate: pct(r["w"].to_i, r["n"]),
        from: r["a"] && Time.at(r["a"]).utc.to_s, to: r["b"] && Time.at(r["b"]).utc.to_s,
        excluded_short_runs: q("SELECT count(*) c FROM runs WHERE duration < ?", MIN_DURATION).first["c"],
        short_run_threshold_seconds: MIN_DURATION, # shorter runs are treated as abandons/disconnects
        runs_by_day: q("SELECT date(start_time, 'unixepoch') day, count(*) n, sum(win) w FROM runs r WHERE #{VALID} GROUP BY 1 ORDER BY 1 DESC LIMIT 10")
                       .map { { day: _1["day"], runs: _1["n"], win_rate: pct(_1["w"], _1["n"]) } },
        note: "Win = radiant_win in OpenDota: the 4-player team completed the run (beat the final boss). " \
              "Data is a random sample of public runs (~1700/day, see runs_by_day). All difficulties combined; difficulty is not in OpenDota data.")
end

server.define_tool(
  name: "hero_lookup", annotations: READ,
  description: "Find heroes by part of the English name (e.g. 'lina', 'wraith'). Returns ids and exact names.",
  input_schema: { properties: { query: { type: "string" } }, required: ["query"] }
) { |query:, **| reply(q("SELECT id, name FROM constants WHERE kind = 'hero' AND lower(name) LIKE ? ORDER BY name", "%#{query.downcase}%")) }

server.define_tool(
  name: "top_heroes", annotations: READ,
  description: "Hero ranking. sort: 'winrate' (by Wilson lower bound, fair to small samples) or 'popularity'.",
  input_schema: { properties: { sort: { type: "string", enum: %w[winrate popularity] },
                                min_runs: { type: "integer", description: "default 30" },
                                limit: { type: "integer", description: "default 15" } } }
) do |sort: "winrate", min_runs: 30, limit: 15, **|
  total = q("SELECT count(*) c FROM runs r WHERE #{VALID}").first["c"]
  rows = q(<<~SQL, min_runs)
    SELECT p.hero_id, count(*) n, sum(r.win) w FROM picks p JOIN runs r USING (match_id)
    WHERE #{VALID} GROUP BY p.hero_id HAVING count(*) >= ?
  SQL
  rows = rows.map do |x|
    { hero: label("hero", x["hero_id"]), runs: x["n"], win_rate: pct(x["w"], x["n"]),
      pick_rate: pct(x["n"], total), score: wilson(x["w"], x["n"]) }
  end
  rows.sort_by! { -(sort == "popularity" ? _1[:runs] : _1[:score]) }
  reply(total_runs: total, heroes: rows.first(limit))
end

server.define_tool(
  name: "hero_stats", annotations: READ,
  description: "Everything about one hero: win rate, typical level/deaths, most common final items with win rate " \
               "when the item was held, and best/worst teammates. hero: English name or id.",
  input_schema: { properties: { hero: { type: "string" }, min_runs: { type: "integer", description: "min sample per item/partner, default 10" } },
                  required: ["hero"] }
) do |hero:, min_runs: 10, **|
  id = resolve_hero(hero)
  base = q(<<~SQL, id).first
    SELECT count(*) n, sum(r.win) w, avg(p.level) lvl, avg(p.deaths) d, avg(p.net_worth) nw
    FROM picks p JOIN runs r USING (match_id) WHERE #{VALID} AND p.hero_id = ?
  SQL
  items = q(<<~SQL, id, min_runs)
    SELECT j.value item, count(*) n, sum(r.win) w FROM picks p JOIN runs r USING (match_id), json_each(p.items) j
    WHERE #{VALID} AND p.hero_id = ? GROUP BY j.value HAVING count(*) >= ? ORDER BY n DESC LIMIT 15
  SQL
  mates = q(<<~SQL, id, id, min_runs)
    SELECT o.hero_id, count(*) n, sum(r.win) w FROM picks p JOIN runs r USING (match_id)
    JOIN picks o ON o.match_id = p.match_id AND o.hero_id <> ?
    WHERE #{VALID} AND p.hero_id = ? GROUP BY o.hero_id HAVING count(*) >= ?
  SQL
  mates = mates.map { { hero: label("hero", _1["hero_id"]), runs: _1["n"], win_rate: pct(_1["w"], _1["n"]), score: wilson(_1["w"], _1["n"]) } }
                .sort_by { -_1[:score] }
  reply(hero: label("hero", id), runs: base["n"], win_rate: pct(base["w"].to_i, base["n"]),
        avg_level: base["lvl"]&.round(1), avg_deaths: base["d"]&.round(1), avg_net_worth: base["nw"]&.round,
        items: items.map { { item: label("item", _1["item"]), share: pct(_1["n"], base["n"]), win_rate_with: pct(_1["w"], _1["n"]) } },
        best_teammates: mates.first(5), worst_teammates: mates.drop(5).last(3).reverse, # no overlap with best
        caveat: "Items are final inventory only (no purchase order/timings). All difficulties combined.")
rescue ArgumentError => e # unknown hero: return the hint to the model instead of a bare tool error
  reply(error: e.message)
end

server.define_tool(
  name: "item_stats", annotations: READ,
  description: "Which heroes end runs with a given item and how they do. item: part of the English item name.",
  input_schema: { properties: { item: { type: "string" } }, required: ["item"] }
) do |item:, **|
  ids = q("SELECT id, name FROM constants WHERE kind = 'item' AND lower(name) LIKE ?", "%#{item.downcase}%")
  next reply(error: "item not found: #{item}") if ids.empty?

  it = ids.find { _1["name"].casecmp?(item) } ||
       ids.reject { _1["name"].include?("Recipe") }.min_by { _1["name"].length } || ids.first
  rows = q(<<~SQL, it["id"])
    SELECT p.hero_id, count(*) n, sum(r.win) w FROM picks p JOIN runs r USING (match_id), json_each(p.items) j
    WHERE #{VALID} AND j.value = ? GROUP BY p.hero_id ORDER BY n DESC LIMIT 10
  SQL
  reply(item: it["name"], heroes: rows.map { { hero: label("hero", _1["hero_id"]), runs: _1["n"], win_rate: pct(_1["w"], _1["n"]) } })
end

server.define_tool(
  name: "team_stats", annotations: READ,
  description: "Win rate of runs that included all the given heroes together (2-4 heroes, English names or ids).",
  input_schema: { properties: { heroes: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 } },
                  required: ["heroes"] }
) do |heroes:, **|
  ids = heroes.map { resolve_hero(_1) }
  r = q(<<~SQL, *ids, ids.size).first
    SELECT count(*) n, sum(win) w FROM runs r WHERE #{VALID} AND match_id IN (
      SELECT match_id FROM picks WHERE hero_id IN (#{(['?'] * ids.size).join(',')})
      GROUP BY match_id HAVING count(DISTINCT hero_id) = ?)
  SQL
  reply(heroes: ids.map { label("hero", _1) }, runs: r["n"], win_rate: pct(r["w"].to_i, r["n"]))
rescue ArgumentError => e
  reply(error: e.message)
end

MCP::Server::Transports::StdioTransport.new(server).open
