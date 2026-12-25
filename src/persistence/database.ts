import { createRequire } from "node:module";
import type { Database as DatabaseType } from "better-sqlite3";
import { initialMigration } from "./migrations/001-initial.js";
import { planningMigration } from "./migrations/003-planning.js";
import { questionsMigration } from "./migrations/004-questions.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3");
const MIGRATIONS = [
  { version: 1, name: "initial", sql: initialMigration },
  {
    version: 2,
    name: "release_references",
    sql: `
      ALTER TABLE runs ADD COLUMN test_merge_sha TEXT;
      ALTER TABLE runs ADD COLUMN master_pr_number INTEGER;
      ALTER TABLE runs ADD COLUMN master_pr_url TEXT;
      ALTER TABLE runs ADD COLUMN merge_commit_sha TEXT;
    `,
  },
  { version: 3, name: "planning", sql: planningMigration },
  { version: 4, name: "questions_and_analysis", sql: questionsMigration },
];

export type FactoryDatabase = DatabaseType;

export function openFactoryDatabase(path: string): FactoryDatabase {
  const database = new Database(path);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  migrateFactoryDatabase(database);
  return database;
}

export function migrateFactoryDatabase(database: FactoryDatabase): void {
  database.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(
    database.prepare("SELECT version FROM schema_migrations").all().map((row) => (row as { version: number }).version),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    database.transaction(() => {
      database.exec(migration.sql);
      database.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, new Date().toISOString());
    })();
  }
}
