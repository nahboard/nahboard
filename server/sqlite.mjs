import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { splitSqlStatements } from "../src/lib/db.ts";

function toPlainRow(row) {
	return row ? { ...row } : null;
}

// Wraps Node's built-in node:sqlite DatabaseSync to match Nahboard's D1-compatible DbClient interface.
export function createNodeSqliteDb(filePath) {
	if (filePath !== ":memory:") {
		fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
	}
	const sqlite = new DatabaseSync(filePath);
	sqlite.exec("PRAGMA journal_mode = WAL;");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	sqlite.exec("PRAGMA busy_timeout = 5000;");

	class NodePreparedStatement {
		constructor(query, params = []) {
			this.query = query;
			this.params = params;
		}
		bind(...values) {
			return new NodePreparedStatement(this.query, values);
		}
		async first(colName) {
			const stmt = sqlite.prepare(this.query);
			const row = stmt.get(...this.params);
			if (!row) return null;
			if (colName) return row[colName] ?? null;
			return toPlainRow(row);
		}
		async all() {
			const stmt = sqlite.prepare(this.query);
			const rows = stmt.all(...this.params).map((r) => ({ ...r }));
			return { results: rows, meta: {} };
		}
		async run() {
			return this.runSync();
		}
		runSync() {
			const stmt = sqlite.prepare(this.query);
			const info = stmt.run(...this.params);
			return {
				results: [],
				meta: { changes: Number(info.changes ?? 0) },
			};
		}
	}

	return {
		raw: sqlite,
		prepare(query) {
			return new NodePreparedStatement(query);
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try {
				const out = [];
				for (const stmt of statements) {
					// Never yield a connection while its transaction is open.
					out.push(stmt.runSync());
				}
				sqlite.exec("COMMIT");
				return out;
			} catch (err) {
				sqlite.exec("ROLLBACK");
				throw err;
			}
		},
		close() {
			sqlite.close();
		},
	};
}

export function applyMigrationsDir(db, migrationsDir) {
	db.raw.exec(`
		CREATE TABLE IF NOT EXISTS _nahboard_migrations (
			name TEXT PRIMARY KEY,
			applied_at TEXT NOT NULL
		);
	`);

	const appliedRows = db.raw.prepare("SELECT name FROM _nahboard_migrations").all();
	const applied = new Set(appliedRows.map((r) => r.name));
	const files = fs
		.readdirSync(migrationsDir)
		.filter((f) => f.endsWith(".sql"))
		.sort();

	const newlyApplied = [];
	for (const file of files) {
		if (applied.has(file)) continue;
		const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
		const statements = splitSqlStatements(sql);
		db.raw.exec("BEGIN");
		try {
			for (const stmt of statements) {
				db.raw.exec(stmt);
			}
			db.raw
				.prepare("INSERT INTO _nahboard_migrations (name, applied_at) VALUES (?, ?)")
				.run(file, new Date().toISOString());
			db.raw.exec("COMMIT");
			newlyApplied.push(file);
		} catch (err) {
			db.raw.exec("ROLLBACK");
			throw new Error(`Migration ${file} failed: ${err.message}`);
		}
	}
	return newlyApplied;
}
