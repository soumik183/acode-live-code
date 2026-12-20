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

export function maskInviteCode(code: string): string {
	const hex = normalizeInviteHex(code);
	if (!hex) return "AL-…";
	return `${INVITE_PREFIX}-${hex.slice(0, 4).toUpperCase()}-…-${hex.slice(-4).toUpperCase()}`;
}
