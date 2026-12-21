import { sha256Hex } from "./crypto";

export const INVITE_PREFIX = "AL";
export const INVITE_HEX_LENGTH = 32; // 128-bit cryptographic secret
const MAX_INPUT_LENGTH = 256;

export interface RoomCredentials {
	/** Normalized 32-char lowercase hex secret (NEVER sent over the network raw). */
	hex: string;
	/** Display form: AL-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX */
	code: string;
	/** Domain-separated SHA-256 room topic id (further hashed with appId by Trystero). */
	roomId: string;
	/** Domain-separated SHA-256 signaling encryption password (distinct from roomId). */
	password: string;
	/** Domain-separated IndexedDB database name (does not leak raw secret or roomId). */
	dbName: string;
}

export type ParseInviteResult =
	| { ok: true; credentials: RoomCredentials }
	| { ok: false; error: string };

function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i++) {
		out += bytes[i].toString(16).padStart(2, "0");
	}
	return out;
}

export function formatInviteCode(hex: string): string {
	const clean = hex.toLowerCase();
	const groups: string[] = [];
	for (let i = 0; i < clean.length; i += 4) {
		groups.push(clean.slice(i, i + 4).toUpperCase());
	}
	return `${INVITE_PREFIX}-${groups.join("-")}`;
}

/**
 * Derives independent, domain-separated identifiers from the single 128-bit
 * invite secret so knowing one value (e.g. relay roomId or local DB name)
 * cannot reveal the invite code, signaling key, or E2EE payload key.
 */
export function credentialsFromHex(hex: string): RoomCredentials {
	const lower = hex.toLowerCase();
	const roomDigest = sha256Hex(`acode-liveshare:room-topic:v2:${lower}`);
	const signalKey = sha256Hex(`acode-liveshare:signal-key:v2:${lower}`);
	const dbDigest = sha256Hex(`acode-liveshare:idb-name:v2:${lower}`);
	return {
		hex: lower,
		code: formatInviteCode(lower),
		roomId: `al2-${roomDigest.slice(0, 32)}`,
		password: `sp2-${signalKey}`,
		dbName: `acode-live-${dbDigest.slice(0, 24)}`,
	};
}

export function generateInviteCredentials(): RoomCredentials {
	if (
		typeof globalThis.crypto === "undefined" ||
		typeof globalThis.crypto.getRandomValues !== "function"
	) {
		throw new Error("Secure random generator (crypto.getRandomValues) is unavailable.");
	}
	const bytes = new Uint8Array(INVITE_HEX_LENGTH / 2);
	globalThis.crypto.getRandomValues(bytes);
	return credentialsFromHex(bytesToHex(bytes));
}

export function normalizeInviteHex(input: string): string | null {
	if (typeof input !== "string" || input.length > MAX_INPUT_LENGTH) return null;
	// Strip whitespace, dashes, underscores, and dots.
	let cleaned = input.trim().toLowerCase().replace(/[\s\-_.]+/g, "");
	if (cleaned.startsWith("al")) {
		cleaned = cleaned.slice(2);
	}
	if (cleaned.length !== INVITE_HEX_LENGTH) return null;
	if (!/^[0-9a-f]+$/.test(cleaned)) return null;
	return cleaned;
}

export function parseInviteCode(input: string): ParseInviteResult {
	if (typeof input !== "string" || !input.trim()) {
		return { ok: false, error: "Enter a room invite code." };
	}
	if (input.length > MAX_INPUT_LENGTH) {
		return { ok: false, error: "Code is too long." };
	}
	const hex = normalizeInviteHex(input);
	if (!hex) {
		return {
			ok: false,
			error: "Invalid code. Expected AL-XXXX-… (32 hex characters).",
		};
	}
	return { ok: true, credentials: credentialsFromHex(hex) };
}

export type ExtractInviteResult =
	| { ok: true; credentials: RoomCredentials }
	| { ok: false; error: string };

/**
 * Smartly extracts a valid Live Code invite key from clipboard text (including
 * shared messages like "Join my room: AL-XXXX-…"). Never returns partial/junk
 * text; returns a specific, user-facing error explaining what is wrong.
 */
export function extractInviteCodeFromText(raw: string): ExtractInviteResult {
	if (typeof raw !== "string" || !raw.trim()) {
		return { ok: false, error: "Clipboard is empty. Copy an invite code first." };
	}

	// 1. Direct parse first (fast path for clean or messy-separator codes)
	const trimmed = raw.trim();
	if (trimmed.length <= MAX_INPUT_LENGTH) {
		const direct = normalizeInviteHex(trimmed);
		if (direct) {
			return { ok: true, credentials: credentialsFromHex(direct) };
		}
	}

	// 2. Scan inside longer text (e.g. WhatsApp/Telegram share message) for exact valid key first
	const groupedAl = trimmed.match(
		/\bAL[\s\-_.]*([0-9a-f]{4}(?:[\s\-_.]*[0-9a-f]{4}){7})\b/i,
	);
	if (groupedAl) {
		const body = groupedAl[1].replace(/[\s\-_.]+/g, "").toLowerCase();
		if (body.length === INVITE_HEX_LENGTH && /^[0-9a-f]+$/.test(body)) {
			return { ok: true, credentials: credentialsFromHex(body) };
		}
	}

	// 3. Scan for standalone AL + 32 hex chars with no separators
	const compactAl = trimmed.match(/\bAL([0-9a-fA-F]{32})\b/i);
	if (compactAl) {
		return { ok: true, credentials: credentialsFromHex(compactAl[1].toLowerCase()) };
	}

	// 4. Scan for standalone 32-char raw hex key
	const rawHex = trimmed.match(/\b([0-9a-fA-F]{32})\b/);
	if (rawHex) {
		return { ok: true, credentials: credentialsFromHex(rawHex[1].toLowerCase()) };
	}

	// 5. Fallback: try parsing the whole string if spaces/separators split groups differently
	const alSpan = trimmed.match(/\bAL[\-_.\s]*([0-9a-zA-Z\-_.]+)/i);
	if (alSpan) {
		const body = alSpan[1].replace(/[\s\-_.]+/g, "");
		if (body.length === INVITE_HEX_LENGTH && /^[0-9a-fA-F]+$/.test(body)) {
			return { ok: true, credentials: credentialsFromHex(body.toLowerCase()) };
		}
		if (body.length >= 4 && /[^0-9a-fA-F]/.test(body)) {
			return {
				ok: false,
				error: "Invite code has invalid characters (expected hex 0–9, A–F).",
			};
		}
		if (body.length > 0 && body.length < INVITE_HEX_LENGTH && /^[0-9a-fA-F]+$/.test(body)) {
			return {
				ok: false,
				error: `Invite code is incomplete (${body.length} of ${INVITE_HEX_LENGTH} hex chars).`,
			};
		}
		if (body.length > INVITE_HEX_LENGTH && /^[0-9a-fA-F]+$/.test(body)) {
			return {
				ok: false,
				error: `Invite code has too many characters (${body.length} instead of ${INVITE_HEX_LENGTH}).`,
			};
		}
	}

	return {
		ok: false,
		error: "No valid invite code in clipboard (expected AL-XXXX-…).",
	};
}

export function maskInviteCode(code: string): string {
	const hex = normalizeInviteHex(code);
	if (!hex) return "AL-…";
	return `${INVITE_PREFIX}-${hex.slice(0, 4).toUpperCase()}-…-${hex.slice(-4).toUpperCase()}`;
}
