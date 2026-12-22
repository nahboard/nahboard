// Converts arbitrary search strings into safe SQLite FTS5 MATCH queries.
export function buildFtsQuery(rawQuery: string): string | null {
	const trimmed = rawQuery.trim();
	if (!trimmed) return null;

	const tokens: string[] = [];
	const phraseRegex = /"([^"]+)"|(\S+)/g;
	let match: RegExpExecArray | null;

	while ((match = phraseRegex.exec(trimmed)) !== null) {
		const phrase = match[1];
		const word = match[2];
		if (phrase) {
			const cleaned = phrase.replace(/"/g, " ").trim();
			if (cleaned) tokens.push(`"${cleaned}"`);
		} else if (word) {
			// Split on punctuation so paths like src/auth.ts become quoted terms.
			const parts = word
				.split(/[^A-Za-z0-9_]+/)
				.map((p) => p.trim())
				.filter((p) => p.length > 0);
			for (const part of parts) {
				tokens.push(`"${part}"`);
			}
		}
	}

	if (tokens.length === 0) return null;
	return tokens.slice(0, 12).join(" ");
}
