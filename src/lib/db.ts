export interface DbRunMeta {
	changes?: number;
}

export interface DbResult<T = Record<string, unknown>> {
	results?: T[];
	meta: DbRunMeta;
}

export interface DbPreparedStatement {
	bind(...values: unknown[]): DbPreparedStatement;
	first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
	all<T = Record<string, unknown>>(): Promise<DbResult<T>>;
	run(): Promise<DbResult<Record<string, unknown>>>;
}

// Minimal D1-compatible SQLite client interface implemented natively by Cloudflare D1 and server/sqlite.mjs.
export interface DbClient {
	prepare(query: string): DbPreparedStatement;
	batch<T = Record<string, unknown>>(statements: DbPreparedStatement[]): Promise<DbResult<T>[]>;
}

export function splitSqlStatements(sql: string): string[] {
	// Split statements while preserving BEGIN ... END; blocks inside SQLite triggers.
	const statements: string[] = [];
	let current = "";
	let inTrigger = false;

	for (const line of sql.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("--")) continue;
		if (/^CREATE\s+TRIGGER/i.test(trimmed)) {
			inTrigger = true;
		}
		current += `${line}\n`;
		if (inTrigger) {
			if (/^END;$/i.test(trimmed)) {
				statements.push(current.trim());
				current = "";
				inTrigger = false;
			}
		} else if (trimmed.endsWith(";")) {
			statements.push(current.trim());
			current = "";
		}
	}
	if (current.trim()) statements.push(current.trim());
	return statements;
}
