/**
 * 100% in-memory live telemetry, adaptive scaling, activity feed,
 * and structured error tracking. Never writes to any database or storage.
 */

import { logger } from "./logger";

export type ErrorCategory =
	| "relay"
	| "network"
	| "crypto"
	| "capacity"
	| "peer"
	| "sync"
	| "editor"
	| "filesystem"
	| "platform";

export type ActivityKind =
	| "join"
	| "leave"
	| "edit"
	| "share"
	| "sync"
	| "relay"
	| "error";

export type HealthLevel = "excellent" | "good" | "degraded" | "offline";

export interface TrackedError {
	ts: number;
	code: string;
	category: ErrorCategory;
	message: string;
	hint?: string;
	count: number;
}

export interface ActivityEvent {
	ts: number;
	kind: ActivityKind;
	text: string;
}

export interface PeerTelemetry {
	peerId: string;
	userId: string;
	direct: boolean;
	hops: number;
	rttMs: number | null;
	joinedAt: number;
	lastSeenAt: number;
	malformedCount: number;
	quarantined: boolean;
}

export interface TopologySummary {
	directPeers: number;
	relayedPeers: number;
	totalPeers: number;
	maxHops: number;
	messagesSent: number;
	messagesReceived: number;
	messagesForwarded: number;
	duplicatesDropped: number;
	signatureFailures: number;
}

export interface TelemetrySnapshot {
	uptimeSec: number;
	health: HealthLevel;
	avgRttMs: number | null;
	minRttMs: number | null;
	maxRttMs: number | null;
	bytesSent: number;
	bytesReceived: number;
	updatesSent: number;
	updatesReceived: number;
	malformedIgnored: number;
	sendFailures: number;
	encryptedSent: number;
	decryptedOk: number;
	rejectedFrames: number;
	rateLimitedDrops: number;
	quarantinedPeers: number;
	lastSyncAt: number | null;
	presenceThrottleMs: number;
	topology: TopologySummary;
	activeEditors: string[];
	recentActivity: ActivityEvent[];
	recentErrors: TrackedError[];
	errorTotalCount: number;
}

export const MAX_ROOM_CAPACITY = 64;
export const DEFAULT_MAX_DIRECT_PEERS = 6;
const MAX_ERROR_ENTRIES = 25;
const MAX_ACTIVITY_ENTRIES = 30;
const EDIT_COALESCE_MS = 3_000;
const EDITING_ACTIVE_TTL_MS = 4_000;
const MALFORMED_QUARANTINE_THRESHOLD = 8;

export function getAdaptivePresenceThrottleMs(peerCount: number): number {
	if (peerCount <= 8) return 120;
	if (peerCount <= 16) return 250;
	if (peerCount <= 32) return 500;
	if (peerCount <= 48) return 900;
	return 1400;
}

export function getAdaptivePingIntervalMs(peerCount: number): number {
	if (peerCount <= 8) return 5_000;
	if (peerCount <= 20) return 9_000;
	if (peerCount <= 40) return 14_000;
	return 20_000;
}

export function getAdaptiveSyncJitterMs(peerCount: number): number {
	if (peerCount <= 6) return 0;
	if (peerCount <= 16) return 180;
	if (peerCount <= 32) return 400;
	return 700;
}

export function classifyErrorCode(code: string): ErrorCategory {
	switch (code) {
		case "relay-failed":
			return "relay";
		case "peer-connect-failed":
			return "network";
		case "decrypt-failed":
		case "identity-failed":
			return "crypto";
		case "room-full":
		case "banned":
			return "capacity";
		case "handshake-failed":
		case "peer-error":
		case "plugin-failed":
			return "peer";
		case "malformed-sync":
		case "send-failed":
			return "sync";
		case "binding-failed":
			return "editor";
		case "fs-failed":
			return "filesystem";
		default:
			return "platform";
	}
}

export function computeHealthLevel(
	isOffline: boolean,
	peerCount: number,
	avgRttMs: number | null,
	recentFailureCount: number,
): HealthLevel {
	if (isOffline) return "offline";
	if (peerCount === 0) return "good";
	if (recentFailureCount >= 3 || (avgRttMs !== null && avgRttMs > 900)) {
		return "degraded";
	}
	if (avgRttMs !== null && avgRttMs > 300) {
		return "good";
	}
	return "excellent";
}

export function formatRelativeTime(ts: number, now: number = Date.now()): string {
	const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
	if (diffSec < 3) return "just now";
	if (diffSec < 60) return `${diffSec}s ago`;
	const min = Math.floor(diffSec / 60);
	if (min < 60) return `${min}m ago`;
	const hr = Math.floor(min / 60);
	return `${hr}h ago`;
}

export function formatDuration(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const remS = s % 60;
	if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
	const h = Math.floor(m / 60);
	const remM = m % 60;
	return `${h}h ${remM}m`;
}

export class LiveTracker {
	readonly startedAt: number = Date.now();

	private peers = new Map<string, PeerTelemetry>();
	private activeEditors = new Map<string, number>(); // userId -> lastEditTs
	private activity: ActivityEvent[] = [];
	private errors: TrackedError[] = [];
	private errorTotalCount = 0;

	private bytesSent = 0;
	private bytesReceived = 0;
	private updatesSent = 0;
	private updatesReceived = 0;
	private malformedIgnored = 0;
	private sendFailures = 0;
	private encryptedSent = 0;
	private decryptedOk = 0;
	private rejectedFrames = 0;
	private rateLimitedDrops = 0;
	private recentWindowFailures = 0;
	private lastFailureWindowReset = Date.now();
	private lastSyncAt: number | null = null;
	private lastEditActivityByUser = new Map<string, number>();

	private topology: TopologySummary = {
		directPeers: 0,
		relayedPeers: 0,
		totalPeers: 0,
		maxHops: 0,
		messagesSent: 0,
		messagesReceived: 0,
		messagesForwarded: 0,
		duplicatesDropped: 0,
		signatureFailures: 0,
	};

	onPeerJoin(peerId: string, userId: string): void {
		const now = Date.now();
		this.peers.set(peerId, {
			peerId,
			userId,
			direct: true,
			hops: 1,
			rttMs: null,
			joinedAt: now,
			lastSeenAt: now,
			malformedCount: 0,
			quarantined: false,
		});
		this.pushActivity("join", "Peer joined the room");
	}

	onPeerLeave(peerId: string): void {
		const existing = this.peers.get(peerId);
		this.peers.delete(peerId);
		if (existing) {
			this.activeEditors.delete(existing.userId);
		}
		this.pushActivity("leave", "Peer left the room");
	}

	recordBytesSent(bytes: number): void {
		this.bytesSent += Math.max(0, bytes);
		this.updatesSent++;
		this.lastSyncAt = Date.now();
	}

	recordBytesReceived(peerId: string, bytes: number): void {
		const now = Date.now();
		this.bytesReceived += Math.max(0, bytes);
		this.updatesReceived++;
		this.lastSyncAt = now;
		const peer = this.peers.get(peerId);
		if (peer) {
			peer.lastSeenAt = now;
		}
	}

	recordUserEditing(userId: string, label: string, file?: string | null): void {
		if (!userId) return;
		const now = Date.now();
		this.activeEditors.set(userId, now);
		const last = this.lastEditActivityByUser.get(userId) ?? 0;
		if (now - last >= EDIT_COALESCE_MS) {
			this.lastEditActivityByUser.set(userId, now);
			const target = file ? ` in ${file}` : "";
			this.pushActivity("edit", `${label} edited${target}`);
		}
	}

	recordPeerRtt(peerId: string, rttMs: number): void {
		const peer = this.peers.get(peerId);
		if (!peer || !Number.isFinite(rttMs) || rttMs < 0) return;
		peer.rttMs = Math.round(rttMs);
		peer.lastSeenAt = Date.now();
	}

	recordMalformed(peerId: string): { quarantinedNow: boolean; isQuarantined: boolean } {
		this.malformedIgnored++;
		this.bumpRecentFailure();
		let peer = this.peers.get(peerId);
		if (!peer) {
			return { quarantinedNow: false, isQuarantined: false };
		}
		peer.malformedCount++;
		const wasQuarantined = peer.quarantined;
		if (peer.malformedCount >= MALFORMED_QUARANTINE_THRESHOLD) {
			peer.quarantined = true;
		}
		const quarantinedNow = !wasQuarantined && peer.quarantined;
		if (quarantinedNow) {
			this.recordError(
				"malformed-sync",
				"Repeated invalid sync packets from a peer (alerts muted for that peer).",
				"This usually means an outdated plugin version or packet corruption.",
			);
		}
		return { quarantinedNow, isQuarantined: peer.quarantined };
	}

	isPeerQuarantined(peerId: string): boolean {
		return this.peers.get(peerId)?.quarantined === true;
	}

	recordSendFailure(): void {
		this.sendFailures++;
		this.bumpRecentFailure();
	}

	recordEncryptedSent(): void {
		this.encryptedSent++;
	}

	recordDecryptedOk(): void {
		this.decryptedOk++;
	}

	recordRejectedFrame(peerId: string): { quarantinedNow: boolean; isQuarantined: boolean } {
		this.rejectedFrames++;
		return this.recordMalformed(peerId);
	}

	recordRateLimited(): void {
		this.rateLimitedDrops++;
		this.bumpRecentFailure();
	}

	recordError(code: string, message: string, hint?: string): void {
		const now = Date.now();
		this.errorTotalCount++;
		if (code !== "relay-failed" || this.peers.size === 0) {
			this.bumpRecentFailure();
		}
		const category = classifyErrorCode(code);
		const existing = this.errors.find((e) => e.code === code && e.message === message);
		if (existing) {
			existing.count++;
			existing.ts = now;
			// Move most recent to front
			this.errors = [existing, ...this.errors.filter((e) => e !== existing)];
		} else {
			this.errors.unshift({ ts: now, code, category, message, hint, count: 1 });
			if (this.errors.length > MAX_ERROR_ENTRIES) {
				this.errors.length = MAX_ERROR_ENTRIES;
			}
		}
		this.pushActivity("error", message);
	}

	pushActivity(kind: ActivityKind, text: string): void {
		this.activity.unshift({ ts: Date.now(), kind, text });
		if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
			this.activity.length = MAX_ACTIVITY_ENTRIES;
		}
	}

	updateTopology(snapshot: {
		directPeerIds: string[];
		roomPeerIds: string[];
		routes: Record<string, { hops: number }>;
		stats: {
			messagesSent: number;
			messagesReceived: number;
			messagesForwarded: number;
			duplicatesDropped: number;
			signatureFailures: number;
		};
	}): void {
		const directSet = new Set(snapshot.directPeerIds);
		let maxHops = directSet.size > 0 ? 1 : 0;
		for (const [peerId, route] of Object.entries(snapshot.routes)) {
			if (route.hops > maxHops) maxHops = route.hops;
			const peer = this.peers.get(peerId);
			if (peer) {
				peer.direct = directSet.has(peerId);
				peer.hops = route.hops;
			}
		}
		for (const [peerId, peer] of this.peers) {
			if (directSet.has(peerId)) {
				peer.direct = true;
				peer.hops = 1;
			}
		}
		const totalPeers = Math.max(this.peers.size, snapshot.roomPeerIds.filter((id) => !directSet.has(id)).length + directSet.size);
		const relayedPeers = Math.max(0, totalPeers - directSet.size);
		this.topology = {
			directPeers: directSet.size,
			relayedPeers,
			totalPeers,
			maxHops,
			messagesSent: snapshot.stats.messagesSent,
			messagesReceived: snapshot.stats.messagesReceived,
			messagesForwarded: snapshot.stats.messagesForwarded,
			duplicatesDropped: snapshot.stats.duplicatesDropped,
			signatureFailures: snapshot.stats.signatureFailures,
		};
	}

	getDirectPeerIds(): string[] {
		const out: string[] = [];
		for (const peer of this.peers.values()) {
			if (peer.direct) out.push(peer.peerId);
		}
		return out;
	}

	getPeerTelemetry(peerId: string): PeerTelemetry | undefined {
		return this.peers.get(peerId);
	}

	getSnapshot(isOffline: boolean): TelemetrySnapshot {
		const now = Date.now();
		if (now - this.lastFailureWindowReset > 30_000) {
			this.recentWindowFailures = 0;
			this.lastFailureWindowReset = now;
		}

		// Prune stale editing badges
		const activeEditors: string[] = [];
		for (const [uid, ts] of this.activeEditors) {
			if (now - ts <= EDITING_ACTIVE_TTL_MS) {
				activeEditors.push(uid);
			} else {
				this.activeEditors.delete(uid);
			}
		}

		// Compute RTT stats across direct peers
		let rttSum = 0;
		let rttCount = 0;
		let minRtt: number | null = null;
		let maxRtt: number | null = null;
		let quarantinedPeers = 0;
		let directCount = 0;
		let relayedCount = 0;
		let maxHops = 0;

		for (const p of this.peers.values()) {
			if (p.quarantined) quarantinedPeers++;
			if (p.direct) directCount++;
			else relayedCount++;
			if (p.hops > maxHops) maxHops = p.hops;
			if (p.rttMs !== null) {
				rttSum += p.rttMs;
				rttCount++;
				if (minRtt === null || p.rttMs < minRtt) minRtt = p.rttMs;
				if (maxRtt === null || p.rttMs > maxRtt) maxRtt = p.rttMs;
			}
		}

		const avgRttMs = rttCount > 0 ? Math.round(rttSum / rttCount) : null;
		const peerCount = this.peers.size;

		const topology: TopologySummary = {
			...this.topology,
			directPeers: this.topology.totalPeers > 0 ? this.topology.directPeers : directCount,
			relayedPeers: this.topology.totalPeers > 0 ? this.topology.relayedPeers : relayedCount,
			totalPeers: peerCount,
			maxHops: Math.max(this.topology.maxHops, maxHops),
		};

		return {
			uptimeSec: Math.floor((now - this.startedAt) / 1000),
			health: computeHealthLevel(isOffline, peerCount, avgRttMs, this.recentWindowFailures),
			avgRttMs,
			minRttMs: minRtt,
			maxRttMs: maxRtt,
			bytesSent: this.bytesSent,
			bytesReceived: this.bytesReceived,
			updatesSent: this.updatesSent,
			updatesReceived: this.updatesReceived,
			malformedIgnored: this.malformedIgnored,
			sendFailures: this.sendFailures,
			encryptedSent: this.encryptedSent,
			decryptedOk: this.decryptedOk,
			rejectedFrames: this.rejectedFrames,
			rateLimitedDrops: this.rateLimitedDrops,
			quarantinedPeers,
			lastSyncAt: this.lastSyncAt,
			presenceThrottleMs: getAdaptivePresenceThrottleMs(peerCount),
			topology,
			activeEditors,
			recentActivity: this.activity.slice(0, 12),
			recentErrors: this.errors.slice(0, 10),
			errorTotalCount: this.errorTotalCount,
		};
	}

	buildDiagnosticsReport(meta: {
		strategy: string | null;
		connectionState: string;
		peerCount: number;
		zeroStorage: boolean;
		offlineCacheEnabled: boolean;
	}): string {
		const snap = this.getSnapshot(meta.connectionState === "offline");
		const lines = [
			"Live Code Diagnostics (in-memory, no secrets included)",
			`Uptime: ${formatDuration(snap.uptimeSec)}`,
			`State: ${meta.connectionState} | Strategy: ${meta.strategy ?? "none"}`,
			`Health: ${snap.health} | Storage: ${meta.zeroStorage ? "RAM-only (zero-storage)" : meta.offlineCacheEnabled ? "IndexedDB cache" : "memory fallback"}`,
			`Peers: ${meta.peerCount} (${snap.topology.directPeers} direct, ${snap.topology.relayedPeers} relayed, max hops ${snap.topology.maxHops})`,
			`Latency: avg ${snap.avgRttMs ?? "—"}ms / min ${snap.minRttMs ?? "—"}ms / max ${snap.maxRttMs ?? "—"}ms`,
			`Sync: sent ${snap.updatesSent} (${snap.bytesSent} B) | recv ${snap.updatesReceived} (${snap.bytesReceived} B)`,
			`Overlay: fwd ${snap.topology.messagesForwarded} | dup ${snap.topology.duplicatesDropped} | sigFail ${snap.topology.signatureFailures}`,
			`E2EE: AES-256-GCM+HKDF | sealed ${snap.encryptedSent} | verified ${snap.decryptedOk} | rejected ${snap.rejectedFrames} | rateLimited ${snap.rateLimitedDrops}`,
			`Issues: malformed ${snap.malformedIgnored} | sendFail ${snap.sendFailures} | quarantined ${snap.quarantinedPeers} | errors ${snap.errorTotalCount}`,
		];
		if (snap.recentErrors.length > 0) {
			lines.push("Recent errors:");
			for (const err of snap.recentErrors.slice(0, 6)) {
				lines.push(`- [${err.category}] ${err.code} (x${err.count}): ${err.message}`);
			}
		}
		const recentLogs = logger.formatForDiagnostics(12);
		if (recentLogs) {
			lines.push("Recent logs (redacted):");
			lines.push(recentLogs);
		}
		return lines.join("\n");
	}

	private bumpRecentFailure(): void {
		const now = Date.now();
		if (now - this.lastFailureWindowReset > 30_000) {
			this.recentWindowFailures = 0;
			this.lastFailureWindowReset = now;
		}
		this.recentWindowFailures++;
	}

	clearLogs(): void {
		this.errors = [];
		this.activity = [];
		this.errorTotalCount = 0;
	}

	resetRoomPeers(): void {
		this.peers.clear();
		this.activeEditors.clear();
		this.topology = {
			directPeers: 0,
			relayedPeers: 0,
			totalPeers: 0,
			maxHops: 0,
			messagesSent: 0,
			messagesReceived: 0,
			messagesForwarded: 0,
			duplicatesDropped: 0,
			signatureFailures: 0,
		};
	}
}
