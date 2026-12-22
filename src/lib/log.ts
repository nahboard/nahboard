export function logEvent(
	level: "info" | "warn" | "error",
	event: string,
	fields: Record<string, unknown> = {},
): void {
	const payload = JSON.stringify({
		ts: new Date().toISOString(),
		level,
		event,
		...fields,
	});
	if (level === "error") {
		console.error(payload);
	} else if (level === "warn") {
		console.warn(payload);
	} else {
		console.log(payload);
	}
}
