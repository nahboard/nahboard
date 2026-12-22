const HEX_CHARS = "0123456789abcdef";

export function newId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function generateToken(prefix: string): string {
	const bytes = new Uint8Array(24);
	crypto.getRandomValues(bytes);
	let hex = "";
	for (const b of bytes) {
		hex += HEX_CHARS[b >> 4] + HEX_CHARS[b & 0x0f];
	}
	return `${prefix}_${hex}`;
}

export async function sha256Hex(value: string): Promise<string> {
	const encoded = new TextEncoder().encode(value);
	const digest = await crypto.subtle.digest("SHA-256", encoded);
	const bytes = new Uint8Array(digest);
	let hex = "";
	for (const b of bytes) {
		hex += HEX_CHARS[b >> 4] + HEX_CHARS[b & 0x0f];
	}
	return hex;
}

// Constant-time comparison via SHA-256 + XOR accumulation to avoid length/timing leaks.
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
	const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
	let diff = 0;
	for (let i = 0; i < hashA.length; i++) {
		diff |= hashA.charCodeAt(i) ^ hashB.charCodeAt(i);
	}
	return diff === 0;
}

export function slugify(input: string): string {
	return input
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}
