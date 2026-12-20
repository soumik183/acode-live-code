import { sha256Hex } from "./crypto";
import { byteLengthUtf8, normalizeRelativePath } from "./smartFiles";

export interface HashedFileEntry {
	path: string;
	byteLength: number;
	hash: string;
}

export interface WorkspaceFingerprint {
	/** SHA-256 hex of sorted normalized paths (verifies same folder structure). */
	structureHash: string;
	/** SHA-256 hex of sorted paths + sizes + content hashes (verifies exact content match). */
	contentHash: string;
	/** Short 8-char content hash broadcast in presence so peers spot mismatches live. */
	shortHash: string;
	/** Short 8-char structure hash. */
	shortStructureHash: string;
	fileCount: number;
	totalBytes: number;
}

export interface WorkspaceDiff {
	/** Present in room, missing locally. */
	added: string[];
	/** Present in both, content differs. */
	modified: string[];
	/** Present locally, absent in room. */
	removed: string[];
	/** Identical in both. */
	unchanged: string[];
}

export type FolderMatchStatus =
	| "not-linked"
	| "matched"
	| "out-of-sync"
	| "same-structure"
	| "different";

export interface FolderMatchResult {
	status: FolderMatchStatus;
	/** 0..1 ratio of overlapping paths relative to total unique paths. */
	overlapRatio: number;
	summary: string;
}

export function hashFileContent(content: string): string {
	return sha256Hex(content).slice(0, 16);
}

export function computeWorkspaceFingerprint(
	entries: readonly HashedFileEntry[],
): WorkspaceFingerprint {
	const clean = entries
		.map((e) => {
			const safe = normalizeRelativePath(e.path);
			return safe ? { path: safe, byteLength: e.byteLength, hash: e.hash } : null;
		})
		.filter((e): e is HashedFileEntry => e !== null)
		.sort((a, b) => a.path.localeCompare(b.path));

	const structureInput = clean.map((e) => e.path).join("\n");
	const contentInput = clean.map((e) => `${e.path}\0${e.byteLength}\0${e.hash}`).join("\n");

	const structureHash = sha256Hex(`ws-struct:v1:${structureInput}`);
	const contentHash = sha256Hex(`ws-content:v1:${contentInput}`);

	let totalBytes = 0;
	for (const e of clean) totalBytes += e.byteLength;

	return {
		structureHash,
		contentHash,
		shortHash: contentHash.slice(0, 8),
		shortStructureHash: structureHash.slice(0, 8),
		fileCount: clean.length,
		totalBytes,
	};
}

export function fingerprintFromContentMap(
	files: ReadonlyArray<{ path: string; content: string }>,
): { fingerprint: WorkspaceFingerprint; hashes: Map<string, string> } {
	const hashes = new Map<string, string>();
	const entries: HashedFileEntry[] = [];
	for (const f of files) {
		const safe = normalizeRelativePath(f.path);
		if (!safe) continue;
		const hash = hashFileContent(f.content);
		hashes.set(safe, hash);
		entries.push({
			path: safe,
			byteLength: byteLengthUtf8(f.content),
			hash,
		});
	}
	return {
		fingerprint: computeWorkspaceFingerprint(entries),
		hashes,
	};
}

export function diffWorkspaces(
	localHashes: ReadonlyMap<string, string> | Record<string, string>,
	remoteHashes: ReadonlyMap<string, string> | Record<string, string>,
): WorkspaceDiff {
	const local =
		localHashes instanceof Map
			? localHashes
			: new Map(Object.entries(localHashes));
	const remote =
		remoteHashes instanceof Map
			? remoteHashes
			: new Map(Object.entries(remoteHashes));

	const added: string[] = [];
	const modified: string[] = [];
	const removed: string[] = [];
	const unchanged: string[] = [];

	for (const [path, rHash] of remote) {
		const lHash = local.get(path);
		if (lHash === undefined) {
			added.push(path);
		} else if (lHash === rHash) {
			unchanged.push(path);
		} else {
			modified.push(path);
		}
	}

	for (const path of local.keys()) {
		if (!remote.has(path)) {
			removed.push(path);
		}
	}

	added.sort((a, b) => a.localeCompare(b));
	modified.sort((a, b) => a.localeCompare(b));
	removed.sort((a, b) => a.localeCompare(b));
	unchanged.sort((a, b) => a.localeCompare(b));

	return { added, modified, removed, unchanged };
}

export function compareWorkspaceMatch(
	localFp: { structureHash: string; contentHash: string } | null,
	remoteFp: WorkspaceFingerprint,
	diff: WorkspaceDiff | null,
): FolderMatchResult {
	if (!localFp) {
		return {
			status: "not-linked",
			overlapRatio: 0,
			summary: "No local folder linked yet",
		};
	}

	if (remoteFp.fileCount === 0) {
		return {
			status: "out-of-sync",
			overlapRatio: 0,
			summary: "Room has no shared files yet",
		};
	}

	if (localFp.contentHash === remoteFp.contentHash) {
		return {
			status: "matched",
			overlapRatio: 1,
			summary: "Synced — exact folder match",
		};
	}

	if (localFp.structureHash === remoteFp.structureHash) {
		const changed = diff ? diff.modified.length : 0;
		return {
			status: "same-structure",
			overlapRatio: 1,
			summary:
				changed > 0
					? `Same folder · ${changed} file${changed === 1 ? "" : "s"} differ`
					: "Same folder structure · contents differ",
		};
	}

	if (diff) {
		const sharedCount = diff.modified.length + diff.unchanged.length;
		const totalUnique =
			sharedCount + diff.added.length + diff.removed.length;
		const ratio = totalUnique > 0 ? sharedCount / totalUnique : 0;
		if (ratio >= 0.5) {
			const pending = diff.added.length + diff.modified.length;
			return {
				status: "out-of-sync",
				overlapRatio: ratio,
				summary:
					pending > 0
						? `Same project · ${pending} update${pending === 1 ? "" : "s"} available`
						: `Same project · ${diff.removed.length} local-only file${diff.removed.length === 1 ? "" : "s"}`,
			};
		}
		return {
			status: "different",
			overlapRatio: ratio,
			summary: `Different folder (${Math.round(ratio * 100)}% path overlap)`,
		};
	}

	return {
		status: "out-of-sync",
		overlapRatio: 0.5,
		summary: "Local folder differs from live room",
	};
}

export function sanitizeFolderName(raw: string, fallback = "live-code-project"): string {
	const cleaned = (raw ?? "")
		.replace(/[\x00-\x1f\x7f]/g, "")
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+/, "")
		.replace(/\.+$/, "")
		.slice(0, 60);
	if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
	return cleaned;
}

export function hasWriteWork(diff: WorkspaceDiff): boolean {
	return diff.added.length > 0 || diff.modified.length > 0;
}

export function parentDirOf(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx > 0 ? relPath.slice(0, idx) : "";
}
