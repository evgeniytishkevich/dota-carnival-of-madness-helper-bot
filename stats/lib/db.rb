# frozen_string_literal: true

require "sqlite3"
require "fileutils"

module Balagan
  # SQLite storage for Midway of Madness runs pulled from OpenDota.
  # One row per run in `runs`, one row per hero in `picks` (final 6 slots + backpack + neutral).
  module DB
    PATH = ENV.fetch("BALAGAN_DB", File.expand_path("../../data/balagan.sqlite3", __dir__))

    def self.open
      FileUtils.mkdir_p(File.dirname(PATH))
      db = SQLite3::Database.new(PATH)
      db.results_as_hash = true
      db.busy_timeout = 5000
      db.execute("PRAGMA journal_mode = WAL")
      migrate(db)
      db
    end

    def self.migrate(db)
      db.execute_batch(<<~SQL)
        CREATE TABLE IF NOT EXISTS runs (
          match_id   INTEGER PRIMARY KEY,
          start_time INTEGER NOT NULL,
          duration   INTEGER NOT NULL,
          win        INTEGER NOT NULL,           -- radiant_win: the 4 players beat the run
          deaths     INTEGER,                    -- team deaths (dire_score)
          avg_rank   INTEGER,
          patch      INTEGER
        );
        CREATE TABLE IF NOT EXISTS picks (
          match_id   INTEGER NOT NULL REFERENCES runs(match_id),
          slot       INTEGER NOT NULL,
          hero_id    INTEGER NOT NULL,
          level      INTEGER,
          deaths     INTEGER,
          net_worth  INTEGER,
          items      TEXT NOT NULL,              -- JSON array of item ids: 6 main slots + backpack
          neutral    INTEGER,
          PRIMARY KEY (match_id, slot)
        );
        CREATE INDEX IF NOT EXISTS picks_hero ON picks(hero_id);
        CREATE TABLE IF NOT EXISTS pending (match_id INTEGER PRIMARY KEY);   -- ids seen, details not fetched yet
        CREATE TABLE IF NOT EXISTS skipped (match_id INTEGER PRIMARY KEY, reason TEXT);
        CREATE TABLE IF NOT EXISTS constants (kind TEXT, id INTEGER, name TEXT, PRIMARY KEY (kind, id));
      SQL
    end
  end
end
