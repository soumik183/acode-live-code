/**
 * Resilient versioned localStorage store & crash-guard helpers for Live Code.
 * - Never stores raw invite secrets unless the user explicitly enables
 *   "Remember invite code".
 * - Workspace install records are keyed by SHA-256 roomId (never raw hex).
 * - Fully respects Zero-storage mode (no writes, clears persisted state).
 * - Auto-recovers gracefully from corrupt JSON or quota errors.
 */

import { parseInviteCode } from "./invite";
import { sanitizeDisplayName } from "./smartFiles";
import { logger } from "./logger";
import type { SignalingMode } from "./session";

export const STORE_KEY = "com-live-code-store-v2";
const LEGACY_KEY = "com-live-code-settings";
const MAX_WORKSPACE_RECORDS = 12;
const MAX_FILE_HASHES_PER_ROOM = 5000;

export interface LocalWorkspaceRecord {
	/** SHA-256 derived roomId (never raw invite secret). */
	roomId: string;
	folderUrl: string;
	folderName: string;
	projectName: string;
	lastStructureHash: string;
	lastContentHash: string;
	/** Per-file content hashes (16-char SHA-256 prefix) for fast incremental diff. */
	fileHashes: Record<string, string>;
	fileCount: number;
	installedAt: number;
	lastSyncedAt: number;
}

export interface LiveCodeStore {
	v: 2;
	displayName: string;
	signalingMode: SignalingMode;
	zeroStorage: boolean;
	rememberLastRoom: boolean;
	maxDirectPeers: number;
	fileViewMode: "tree" | "flat";
	customTurnUrl: string;
	lastCode: string | null;
	/** Room IDs where the user chose "Cancel / Work virtually" on the install prompt. */
	dismissedInstallRoomIds: string[];
	/** Installed/linked local folders keyed by derived roomId. */
	workspaces: Record<string, LocalWorkspaceRecord>;
}

const VALID_MODES = new Set<SignalingMode>(["auto", "nostr", "torrent", "mqtt"]);
const VALID_DIRECT_PEERS = new Set([4, 6, 8, 12]);

export function createDefaultStore(): LiveCodeStore {
	return {
		v: 2,
		displayName: "Friend",
		signalingMode: "auto",
		zeroStorage: false,
		rememberLastRoom: false,
		maxDirectPeers: 6,
		fileViewMode: "tree",
		customTurnUrl: "",
		lastCode: null,
		dismissedInstallRoomIds: [],
		workspaces: {},
	};
}

function sanitizeWorkspaceRecord(
	roomId: string,
	raw: unknown,
): LocalWorkspaceRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Partial<LocalWorkspaceRecord>;
	if (typeof r.folderUrl !== "string" || !r.folderUrl.trim()) return null;
	if (typeof r.folderName !== "string" || !r.folderName.trim()) return null;

	const hashes: Record<string, string> = {};
	if (r.fileHashes && typeof r.fileHashes === "object") {
		let count = 0;
		for (const [k, v] of Object.entries(r.fileHashes)) {
			if (count >= MAX_FILE_HASHES_PER_ROOM) break;
			if (typeof v === "string" && v.length <= 64 && k.length <= 400) {
				hashes[k] = v;
				count++;
			}
		}
	}

	return {
		roomId,
		folderUrl: r.folderUrl,
		folderName: r.folderName.slice(0, 80),
		projectName: typeof r.projectName === "string" ? r.projectName.slice(0, 80) : r.folderName.slice(0, 80),
		lastStructureHash: typeof r.lastStructureHash === "string" ? r.lastStructureHash.slice(0, 64) : "",
		lastContentHash: typeof r.lastContentHash === "string" ? r.lastContentHash.slice(0, 64) : "",
		fileHashes: hashes,
		fileCount: typeof r.fileCount === "number" && Number.isFinite(r.fileCount) ? Math.max(0, Math.floor(r.fileCount)) : 0,
		installedAt: typeof r.installedAt === "number" && Number.isFinite(r.installedAt) ? r.installedAt : Date.now(),
		lastSyncedAt: typeof r.lastSyncedAt === "number" && Number.isFinite(r.lastSyncedAt) ? r.lastSyncedAt : Date.now(),
	};
}

export function loadStore(): LiveCodeStore {
	const defaults = createDefaultStore();
	try {
		const raw = localStorage.getItem(STORE_KEY) ?? localStorage.getItem(LEGACY_KEY);
		if (!raw) return defaults;
		const parsed = JSON.parse(raw) as Partial<LiveCodeStore>;
		if (!parsed || typeof parsed !== "object") return defaults;

		const signalingMode =
			parsed.signalingMode && VALID_MODES.has(parsed.signalingMode)
				? parsed.signalingMode
				: "auto";
		const maxDirectPeers =
			typeof parsed.maxDirectPeers === "number" &&
			VALID_DIRECT_PEERS.has(parsed.maxDirectPeers)
				? parsed.maxDirectPeers
				: 6;
		const zeroStorage = Boolean(parsed.zeroStorage);
		const rememberLastRoom = !zeroStorage && Boolean(parsed.rememberLastRoom);
		const lastCode =
			rememberLastRoom &&
			typeof parsed.lastCode === "string" &&
			parseInviteCode(parsed.lastCode).ok
				? parsed.lastCode
				: null;
		const fileViewMode = parsed.fileViewMode === "flat" ? "flat" : "tree";
		const customTurnUrl =
			typeof parsed.customTurnUrl === "string"
				? parsed.customTurnUrl.trim().slice(0, 240)
				: "";

		const workspaces: Record<string, LocalWorkspaceRecord> = {};
		if (!zeroStorage && parsed.workspaces && typeof parsed.workspaces === "object") {
			const entries: LocalWorkspaceRecord[] = [];
			for (const [id, val] of Object.entries(parsed.workspaces)) {
				if (!id || id.length > 80) continue;
				const rec = sanitizeWorkspaceRecord(id, val);
				if (rec) entries.push(rec);
			}
			// Keep most recently synced rooms only
			entries.sort((a, b) => b.lastSyncedAt - a.lastSyncedAt);
			for (const rec of entries.slice(0, MAX_WORKSPACE_RECORDS)) {
				workspaces[rec.roomId] = rec;
			}
		}

		const dismissedInstallRoomIds =
			!zeroStorage && Array.isArray(parsed.dismissedInstallRoomIds)
				? parsed.dismissedInstallRoomIds
						.filter((x): x is string => typeof x === "string" && x.length <= 80)
						.slice(-24)
				: [];

		return {
			v: 2,
			displayName: sanitizeDisplayName(parsed.displayName ?? "Friend"),
			signalingMode,
			zeroStorage,
			rememberLastRoom,
			maxDirectPeers,
			fileViewMode,
			customTurnUrl,
			lastCode,
			dismissedInstallRoomIds,
			workspaces,
		};
	} catch {
		return defaults;
	}
}

export function saveStore(store: LiveCodeStore): void {
	try {
		if (store.zeroStorage) {
			localStorage.removeItem(STORE_KEY);
			localStorage.removeItem(LEGACY_KEY);
			return;
		}
		// Enforce LRU cap on workspaces before writing
		const wsEntries = Object.values(store.workspaces)
			.sort((a, b) => b.lastSyncedAt - a.lastSyncedAt)
			.slice(0, MAX_WORKSPACE_RECORDS);
		const prunedWorkspaces: Record<string, LocalWorkspaceRecord> = {};
		for (const rec of wsEntries) {
			prunedWorkspaces[rec.roomId] = rec;
		}

		const payload: LiveCodeStore = {
			...store,
			v: 2,
			lastCode: store.rememberLastRoom ? store.lastCode : null,
			dismissedInstallRoomIds: store.dismissedInstallRoomIds.slice(-24),
			workspaces: prunedWorkspaces,
		};
		const json = JSON.stringify(payload);
		try {
			localStorage.setItem(STORE_KEY, json);
		} catch {
			// Quota exceeded (e.g. huge unlimited-file workspace): keep workspace links
			// and root hashes intact by omitting per-file hash maps.
			const compactWorkspaces: Record<string, LocalWorkspaceRecord> = {};
			for (const [id, rec] of Object.entries(prunedWorkspaces)) {
				compactWorkspaces[id] = { ...rec, fileHashes: {} };
			}
			localStorage.setItem(
				STORE_KEY,
				JSON.stringify({ ...payload, workspaces: compactWorkspaces }),
			);
		}
	} catch {
		// Restricted WebView — continue smoothly in RAM
	}
}

export function upsertWorkspaceRecord(
	store: LiveCodeStore,
	record: LocalWorkspaceRecord,
): void {
	store.workspaces[record.roomId] = record;
	saveStore(store);
}

export function getWorkspaceRecord(
	store: LiveCodeStore,
	roomId: string,
): LocalWorkspaceRecord | null {
	return store.workspaces[roomId] ?? null;
}

export function removeWorkspaceRecord(
	store: LiveCodeStore,
	roomId: string,
): void {
	delete store.workspaces[roomId];
	saveStore(store);
}

export function markInstallPromptDismissed(
	store: LiveCodeStore,
	roomId: string,
): void {
	if (!store.dismissedInstallRoomIds.includes(roomId)) {
		store.dismissedInstallRoomIds.push(roomId);
		if (store.dismissedInstallRoomIds.length > 24) {
			store.dismissedInstallRoomIds.shift();
		}
	}
	saveStore(store);
}

export function isInstallPromptDismissed(
	store: LiveCodeStore,
	roomId: string,
): boolean {
	return store.dismissedInstallRoomIds.includes(roomId);
}

/**
 * Crash-guard helpers so unexpected Acode/WebView exceptions never kill the plugin.
 */
export function safeCall<T>(fn: () => T, fallback: T, label?: string): T {
	try {
		return fn();
	} catch (err) {
		if (label) {
			logger.warn("store", `${label} failed`, err);
		}
		return fallback;
	}
}

export async function safeAsync<T>(
	fn: () => Promise<T>,
	fallback: T,
	label?: string,
): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (label) {
			logger.warn("store", `${label} failed`, err);
		}
		return fallback;
	}
}
