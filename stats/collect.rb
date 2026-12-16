#!/usr/bin/env ruby
# frozen_string_literal: true

# Collector: finds Midway of Madness runs on OpenDota and stores their details.
#   bundle exec ruby collect.rb            # one pass: discover new ids + fetch up to LIMIT details
#   bundle exec ruby collect.rb --loop     # keep going, one pass every 10 minutes
#
# A run is recognised as: game_mode 19 (event), lobby_type 12, four heroes on Radiant, none on Dire.
# Free OpenDota tier: 60 calls/min, 2000/day. Set OPENDOTA_API_KEY to lift that.
require "bundler/setup"
require "net/http"
require "json"
require_relative "lib/db"
$stdout.sync = true

API = "https://api.opendota.com/api"
KEY = ENV["OPENDOTA_API_KEY"]
LIMIT = Integer(ENV.fetch("COLLECT_LIMIT", "12")) # details per 10-min pass: (12 + 1 feed call) * 144 = 1872/day (free tier: 2000)
PAUSE = KEY ? 0.1 : 1.1                              # seconds between calls

def get(path, **params)
  params[:api_key] = KEY if KEY
  uri = URI("#{API}#{path}")
  uri.query = URI.encode_www_form(params) unless params.empty?
  3.times do |attempt|
    res = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 15, read_timeout: 60) { _1.get(uri.request_uri) }
    sleep PAUSE
    return JSON.parse(res.body) if res.is_a?(Net::HTTPSuccess)
    raise "daily limit reached" if res.code == "429" && res.body.include?("daily")

    warn "#{path}: HTTP #{res.code}, retry #{attempt + 1}"
    sleep(res.code == "429" ? 61 : 5 * (attempt + 1)) # minute rate limit: wait it out
  rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNRESET, JSON::ParserError => e
    warn "#{path}: #{e.class}, retry #{attempt + 1}"
    sleep 5 * (attempt + 1)
  end
  nil
end

def refresh_constants(db)
  return if db.get_first_value("SELECT count(*) FROM constants") > 0

  heroes = get("/constants/heroes")
  items = get("/constants/items")
  db.transaction do
    heroes.each_value { |h| db.execute("INSERT OR REPLACE INTO constants VALUES ('hero', ?, ?)", [h["id"], h["localized_name"]]) }
    items.each_value do |i|
      next unless i.is_a?(Hash) && i["id"] && i["dname"]

      db.execute("INSERT OR REPLACE INTO constants VALUES ('item', ?, ?)", [i["id"], i["dname"]])
    end
  end
  puts "constants: #{heroes.size} heroes, #{items.size} items"
end

# The mode is played ~200 times a minute, far more than the free API tier (2000 calls/day) can fetch.
# So instead of walking ids in order we SAMPLE: every pass takes the newest runs and fetches a small slice of them.
# Passes are spread over the day, so the database follows the meta as it changes (patches, hotfixes).
def discover(db)
  # /publicMatches is the newest ~100 public games; most of them are event runs right now. One call per pass.
  rows = Array(get("/publicMatches")).select do |m|
    m["game_mode"] == 19 && m["lobby_type"] == 12 && m["radiant_team"]&.size == 4 && m["dire_team"].to_a.empty?
  end
  db.transaction do
    rows.each do |r|
      # Skip ids already fetched or skipped: they would cost another /matches call.
      db.execute(<<~SQL, [r["match_id"]] * 3)
        INSERT OR IGNORE INTO pending SELECT ?
        WHERE NOT EXISTS (SELECT 1 FROM runs WHERE match_id = ?) AND NOT EXISTS (SELECT 1 FROM skipped WHERE match_id = ?)
      SQL
    end
    # Keep only the freshest candidates; older unfetched ids are simply skipped (it's a sample).
    db.execute("DELETE FROM pending WHERE match_id NOT IN (SELECT match_id FROM pending ORDER BY match_id DESC LIMIT 500)")
  end
  puts "discovered #{rows.size} recent runs"
end

def fetch_details(db)
  ids = db.execute("SELECT match_id FROM pending ORDER BY random() LIMIT ?", [LIMIT]).map { _1["match_id"] }
  done = 0
  ids.each do |id|
    m = get("/matches/#{id}")
    if m.nil? || m["players"].nil?
      db.execute("INSERT OR REPLACE INTO skipped VALUES (?, 'no details')", [id])
    else
      store(db, m)
      done += 1
    end
    db.execute("DELETE FROM pending WHERE match_id = ?", [id])
  end
  puts "stored #{done} runs (#{db.get_first_value('SELECT count(*) FROM pending')} still pending)"
end

def store(db, m)
  radiant = m["players"].select { _1["player_slot"] < 128 }
  db.transaction do
    db.execute("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?, ?, ?, ?)",
               [m["match_id"], m["start_time"], m["duration"], m["radiant_win"] ? 1 : 0, m["dire_score"],
                nil, m["patch"]])
    radiant.each do |p|
      items = (0..5).map { p["item_#{_1}"].to_i } + (0..2).map { p["backpack_#{_1}"].to_i }
      db.execute("INSERT OR REPLACE INTO picks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                 [m["match_id"], p["player_slot"], p["hero_id"], p["level"], p["deaths"], p["net_worth"],
                  JSON.generate(items.reject(&:zero?)), p["item_neutral"]])
    end
  end
end

db = Balagan::DB.open
loop do
  begin
    refresh_constants(db)
    discover(db)
    fetch_details(db)
  rescue StandardError => e
    warn "pass failed: #{e.message}"
  end
  break unless ARGV.include?("--loop")

  sleep 600
end
