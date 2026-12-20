/**
 * Centralized, secret-redacting, coalesced logger for Live Code.
 *
 * - Unified `[LiveCode:<scope>]` prefix across every subsystem.
 * - Redacts invite codes, derived room secrets, long hex strings, and tokens.
 * - Coalesces repeated identical warnings to prevent Android WebView log floods.
 * - Stores only a small in-memory ring buffer (zero persistence to disk/storage).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogScope =
	| "session"
	| "sync"
	| "relay"
	| "crypto"
	| "editor"
	| "store"
	| "fs"
	| "ui";

export interface LogEntry {
	id: number;
	level: LogLevel;
	scope: LogScope;
	message: string;
	detail: string;
	count: number;
	firstAt: number;
	lastAt: number;
}

const MAX_LOG_ENTRIES = 60;
const DEFAULT_COALESCE_MS = 15_000;
const MAX_MESSAGE_LEN = 220;
const MAX_DETAIL_LEN = 180;

const INVITE_CODE_RE = /\bAL(?:-[0-9A-Za-z]{2,}){2,}\b/gi;
const DERIVED_ID_RE = /\b(sp2|al2|acode-live)-[0-9a-f]{8,}\b/gi;
const LONG_HEX_RE = /\b[0-9a-f]{24,}\b/gi;
const BEARER_RE = /\b(bearer\s+)[^\s,;"']+/gi;
const KV_SECRET_RE = /\b(password|passwd|secret|token|apikey|api_key)\s*[:=]\s*[^\s,;"']+/gi;

export function redactSecrets(input: string): string {
	if (!input) return "";
	return input
		.replace(INVITE_CODE_RE, "AL-[REDACTED]")
		.replace(DERIVED_ID_RE, "$1-[REDACTED]")
		.replace(LONG_HEX_RE, "[HEX_REDACTED]")
		.replace(BEARER_RE, "$1[REDACTED]")
		.replace(KV_SECRET_RE, "$1=[REDACTED]");
}

function formatDetail(raw: unknown): string {
	if (raw === undefined || raw === null) return "";
	let text = "";
	if (raw instanceof Error) {
		text = raw.message || raw.name || "error";
	} else if (typeof raw === "string") {
		text = raw;
	} else {
		try {
			text = String(raw);
		} catch {
			return "";
		}
	}
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_LEN);
}

export class LiveCodeLogger {
	private entries: LogEntry[] = [];
	private nextId = 1;
	private debugEnabled = false;
	private readonly maxEntries: number;
	private readonly coalesceMs: number;
	private readonly emitToConsole: boolean;

	constructor(opts?: {
		maxEntries?: number;
		coalesceMs?: number;
		emitToConsole?: boolean;
	}) {
		this.maxEntries = opts?.maxEntries ?? MAX_LOG_ENTRIES;
		this.coalesceMs = opts?.coalesceMs ?? DEFAULT_COALESCE_MS;
		this.emitToConsole = opts?.emitToConsole ?? true;
	}

	setDebug(enabled: boolean): void {
		this.debugEnabled = enabled;
	}

	debug(scope: LogScope, message: string, detail?: unknown): void {
		if (!this.debugEnabled) return;
		this.record("debug", scope, message, detail);
	}

	info(scope: LogScope, message: string, detail?: unknown): void {
		this.record("info", scope, message, detail);
	}

	warn(scope: LogScope, message: string, detail?: unknown): void {
		this.record("warn", scope, message, detail);
	}

	error(scope: LogScope, message: string, detail?: unknown): void {
		this.record("error", scope, message, detail);
	}

	private record(
		level: LogLevel,
		scope: LogScope,
		rawMessage: string,
		rawDetail?: unknown,
		now: number = Date.now(),
	): void {
		const message = redactSecrets(rawMessage).replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_LEN);
		const detail = formatDetail(rawDetail);

		// Coalesce identical consecutive or recent entries to prevent console spam loops
		for (let i = this.entries.length - 1; i >= 0; i--) {
			const existing = this.entries[i];
			if (now - existing.lastAt > this.coalesceMs) break;
			if (
				existing.level === level &&
				existing.scope === scope &&
				existing.message === message
			) {
				existing.count++;
				existing.lastAt = now;
				if (detail) existing.detail = detail;
				return;
			}
		}

		this.entries.push({
			id: this.nextId++,
			level,
			scope,
			message,
			detail,
			count: 1,
			firstAt: now,
			lastAt: now,
		});
		if (this.entries.length > this.maxEntries) {
			this.entries.splice(0, this.entries.length - this.maxEntries);
		}

		if (!this.emitToConsole || typeof console === "undefined") return;
		const tag = `[LiveCode:${scope}]`;
		const suffix = detail ? `${message} — ${detail}` : message;
		try {
			if (level === "error") {
				console.error(tag, suffix);
			} else if (level === "warn") {
				console.warn(tag, suffix);
			} else if (level === "info") {
				console.info(tag, suffix);
			} else {
				console.debug(tag, suffix);
			}
		} catch {
			// Ignore broken console implementations in restricted WebViews
		}
	}

	getRecent(limit = this.maxEntries): LogEntry[] {
		const slice = this.entries.slice(Math.max(0, this.entries.length - limit));
		return slice.map((e) => ({ ...e }));
	}

	formatForDiagnostics(limit = 12): string {
		const recent = this.entries
			.filter((e) => e.level === "warn" || e.level === "error")
			.slice(-limit);
		if (recent.length === 0) return "";
		return recent
			.map((e) => {
				const repeat = e.count > 1 ? ` (×${e.count})` : "";
				const extra = e.detail ? `: ${e.detail}` : "";
				return `- [${e.level}][${e.scope}] ${e.message}${extra}${repeat}`;
			})
			.join("\n");
	}

	clear(): void {
		this.entries = [];
	}
}

export const logger = new LiveCodeLogger();
