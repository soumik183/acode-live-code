import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import {
	getRelaySockets as getNostrSockets,
	joinRoom as joinNostrRoom,
	scale as nostrScale,
} from "trystero";
import {
	getRelaySockets as getTorrentSockets,
	joinRoom as joinTorrentRoom,
	scale as torrentScale,
} from "@trystero-p2p/torrent";
import {
	getRelaySockets as getMqttSockets,
	joinRoom as joinMqttRoom,
	scale as mqttScale,
} from "@trystero-p2p/mqtt";
import type {
	Room,
	RoomError,
	RoomWithPlugins,
	ScalePluginApi,
	TurnServerConfig,
	Unsubscribe,
	UserState,
	MessageAction,
} from "trystero";
import type { RoomCredentials } from "./invite";
import {
	byteLengthUtf8,
	formatBytes,
	normalizeRelativePath,
	sanitizeDisplayName,
} from "./smartFiles";
import {
	CHUNK_PLAINTEXT_BYTES,
	ChunkReassembler,
	createTransferId,
	MAX_RECEIVE_PAYLOAD_BYTES,
	maybeGzipCompress,
	maybeGzipDecompress,
	PeerRateLimiter,
	RoomCipher,
} from "./crypto";
import { logger } from "./logger";
import {
	computeWorkspaceFingerprint,
	hashFileContent,
	type WorkspaceFingerprint,
} from "./workspaceSync";
import {
	encodeSyncStep1,
	encodeUpdateMessage,
	handleSyncMessage,
	LOCAL_ORIGIN,
	REMOTE_ORIGIN,
} from "./ySync";
import {
	DEFAULT_MAX_DIRECT_PEERS,
	getAdaptivePresenceThrottleMs,
	getAdaptivePingIntervalMs,
	getAdaptiveSyncJitterMs,
	LiveTracker,
	MAX_ROOM_CAPACITY,
	type TelemetrySnapshot,
} from "./telemetry";

export const APP_ID = "com.live.code.v1";
export const MAX_ROOM_USERS = MAX_ROOM_CAPACITY;
export const FALLBACK_CHAIN: readonly TransportStrategy[] = [
	"nostr",
	"torrent",
	"mqtt",
];

export type SignalingMode = "auto" | "nostr" | "torrent" | "mqtt";
export type TransportStrategy = "nostr" | "torrent" | "mqtt";

export type NoticeLevel = "info" | "warn" | "error" | "success";

export interface SessionNotice {
	id: string;
	level: NoticeLevel;
	message: string;
	retryable?: boolean;
}

export type ConnectionState =
	| "connecting"
	| "waiting"
	| "connected"
	| "offline"
	| "relay-failed"
	| "error";

export interface PresenceState {
	name: string;
	color: string;
	file: string | null;
	cursor: number;
	anchor?: number;
	wsHash?: string;
}

export interface ParticipantInfo {
	userId: string;
	name: string;
	color: string;
	file: string | null;
	cursor: number;
	anchor: number;
	wsHash: string;
	isSelf: boolean;
	isHost: boolean;
	isEditing: boolean;
	direct: boolean;
	hops: number;
	rttMs: number | null;
}

export interface FocusBeacon {
	file: string;
	cursor: number;
	ts: number;
	by: string;
}

export interface SharedFileSummary {
	path: string;
	charLength: number;
	byteLength: number;
}

export interface SessionSnapshot {
	code: string;
	isCreator: boolean;
	connectionState: ConnectionState;
	strategy: TransportStrategy | null;
	relayOpenCount: number;
	relayTotalCount: number;
	peerCount: number;
	maxUsers: number;
	maxDirectPeers: number;
	zeroStorage: boolean;
	offlineCacheEnabled: boolean;
	waitingTooLong: boolean;
	reconnectInSec: number | null;
	participants: ParticipantInfo[];
	projectName: string | null;
	readOnly: boolean;
	roomLocked: boolean;
	announcement: string;
	focusBeacon: FocusBeacon | null;
	transferProgress: { received: number; total: number } | null;
	workspaceFingerprint: WorkspaceFingerprint;
	files: SharedFileSummary[];
	notice: SessionNotice | null;
	telemetry: TelemetrySnapshot;
}

/**
 * Parses an optional user-provided TURN URL string into Trystero TurnServerConfig[].
 * Supports `turn:host:port`, `turns:host:port`, or `turn:user:pass@host:port`.
 */
export function parseCustomTurnConfig(raw?: string): TurnServerConfig[] {
	if (!raw || typeof raw !== "string") return [];
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const parts = trimmed.split(/[\s,]+/).filter(Boolean).slice(0, 4);
	const out: TurnServerConfig[] = [];
	for (const part of parts) {
		const m = part.match(/^(turns?):(?:([^:@\s]+):([^@\s]+)@)?([^\s?]+(?:\?[^\s]*)?)$/i);
		if (!m) continue;
		const scheme = m[1].toLowerCase();
		const username = m[2];
		const credential = m[3];
		const host = m[4];
		const cfg: TurnServerConfig = { urls: `${scheme}:${host}` };
		if (username && credential) {
			cfg.username = username;
			cfg.credential = credential;
		}
		out.push(cfg);
	}
	return out;
}

export interface RoomSessionOptions {
	credentials: RoomCredentials;
	isCreator: boolean;
	displayName: string;
	signalingMode: SignalingMode;
	zeroStorage?: boolean;
	maxDirectPeers?: number;
	turnConfig?: TurnServerConfig[];
	onSnapshot: (snapshot: SessionSnapshot) => void;
	onFileListChange?: (files: SharedFileSummary[]) => void;
}

type ScaledRoom = Room & Partial<ScalePluginApi>;

export const CURSOR_COLORS: readonly string[] = [
	"#3b82f6", // Electric Blue
	"#10b981", // Emerald
	"#f59e0b", // Amber
	"#ec4899", // Pink
	"#8b5cf6", // Violet
	"#06b6d4", // Cyan
	"#f97316", // Orange
	"#ef4444", // Coral Red
	"#14b8a6", // Teal
	"#84cc16", // Lime
	"#6366f1", // Indigo
	"#e11d48", // Rose
	"#0ea5e9", // Sky
	"#a855f7", // Purple
	"#d946ef", // Fuchsia
	"#22c55e", // Green
];

const PARTICIPANT_COLORS = CURSOR_COLORS;

const NOTICE_COOLDOWN_MS = 10_000;
const WAITING_HINT_MS = 8_000;
const RELAY_STALL_FALLBACK_MS = 6_500;
const LOG_COOLDOWN_MS = 5_000;
const TOPOLOGY_POLL_MS = 1_500;
const MAX_PINGS_PER_TICK = 4;
const AUTO_RECONNECT_STEPS_MS = [3_000, 6_000, 12_000, 24_000];

// Verified LIVE fast public relays (probed 2026-12-19) so every Live Code
// device meets on the exact same healthy signaling servers immediately.
const FAST_NOSTR_RELAYS = [
	"wss://relay.snort.social",
	"wss://relay.ditto.pub",
	"wss://relay.damus.io",
	"wss://relay.nostr.com",
	"wss://relay.nostr.net",
	"wss://relay.primal.net",
];

const FAST_TORRENT_RELAYS = [
	"wss://tracker.openwebtorrent.com",
	"wss://tracker.webtorrent.dev",
	"wss://open.ftorrent.com",
];

const FAST_MQTT_RELAYS = [
	"wss://broker.hivemq.com:8884/mqtt",
];

const FAST_ICE_CONFIG: RTCConfiguration = {
	iceServers: [
		{ urls: "stun:stun.cloudflare.com:3478" },
		{ urls: "stun:stun.l.google.com:19302" },
		{ urls: "stun:stun1.l.google.com:19302" },
		{ urls: "stun:stun2.l.google.com:19302" },
	],
	iceCandidatePoolSize: 4,
};

function countRelaySockets(strategy: TransportStrategy | null): { open: number; total: number } {
	if (!strategy) return { open: 0, total: 0 };
	try {
		const map =
			strategy === "nostr"
				? getNostrSockets()
				: strategy === "torrent"
					? getTorrentSockets()
					: getMqttSockets();
		const sockets = Object.values(map);
		let open = 0;
		for (const ws of sockets) {
			if (ws && ws.readyState === 1) open++;
		}
		return { open, total: sockets.length };
	} catch {
		return { open: 0, total: 0 };
	}
}

function pickColor(seed: string, used?: Set<string>): string {
	let hash = 0;
	for (let i = 0; i < seed.length; i++) {
		hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
	}
	const start = Math.abs(hash) % PARTICIPANT_COLORS.length;
	if (used && used.size > 0 && used.size < PARTICIPANT_COLORS.length) {
		for (let offset = 0; offset < PARTICIPANT_COLORS.length; offset++) {
			const candidate = PARTICIPANT_COLORS[(start + offset) % PARTICIPANT_COLORS.length];
			if (!used.has(candidate.toLowerCase())) return candidate;
		}
	}
	return PARTICIPANT_COLORS[start];
}

function clampMaxDirectPeers(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_MAX_DIRECT_PEERS;
	}
	return Math.max(4, Math.min(32, Math.floor(value)));
}

function createRoomWithStrategy(
	strategy: TransportStrategy,
	credentials: RoomCredentials,
	opts: {
		password: string;
		zeroStorage: boolean;
		maxDirectPeers: number;
		turnConfig?: TurnServerConfig[];
	},
): ScaledRoom {
	const baseConfig = {
		appId: APP_ID,
		password: opts.password,
		maxUsers: MAX_ROOM_USERS,
		maxReceiveBytes: MAX_RECEIVE_PAYLOAD_BYTES,
		trickleIce: true,
		rtcConfig: FAST_ICE_CONFIG,
		// Always use fast ephemeral signaling identity ("none"): avoids Android
		// WebView navigator.locks / IndexedDB deadlocks that stall Create/Join.
		// Room E2EE (AES-256-GCM) and optional Yjs doc caching are unaffected.
		identity: "none" as const,
		...(opts.turnConfig && opts.turnConfig.length > 0 ? { turnConfig: opts.turnConfig } : {}),
	};

	switch (strategy) {
		case "nostr": {
			const r: RoomWithPlugins<readonly [ReturnType<typeof nostrScale>]> = joinNostrRoom(
				{
					...baseConfig,
					relayConfig: {
						warnOnRelayFailure: false,
						urls: FAST_NOSTR_RELAYS,
						redundancy: FAST_NOSTR_RELAYS.length,
					},
					use: [nostrScale({ maxDirectPeers: opts.maxDirectPeers })],
				},
				credentials.roomId,
			);
			return r;
		}
		case "torrent": {
			const r: RoomWithPlugins<readonly [ReturnType<typeof torrentScale>]> = joinTorrentRoom(
				{
					...baseConfig,
					relayConfig: {
						warnOnRelayFailure: false,
						urls: FAST_TORRENT_RELAYS,
						redundancy: FAST_TORRENT_RELAYS.length,
					},
					use: [torrentScale({ maxDirectPeers: opts.maxDirectPeers })],
				},
				credentials.roomId,
			);
			return r;
		}
		case "mqtt": {
			const r: RoomWithPlugins<readonly [ReturnType<typeof mqttScale>]> = joinMqttRoom(
				{
					...baseConfig,
					relayConfig: {
						warnOnRelayFailure: false,
						urls: FAST_MQTT_RELAYS,
						redundancy: FAST_MQTT_RELAYS.length,
					},
					use: [mqttScale({ maxDirectPeers: opts.maxDirectPeers })],
				},
				credentials.roomId,
			);
			return r;
		}
	}
}

export function strategyLabel(strategy: TransportStrategy | null): string {
	switch (strategy) {
		case "nostr":
			return "Nostr";
		case "torrent":
			return "BitTorrent";
		case "mqtt":
			return "MQTT";
		default:
			return "—";
	}
}

export function checkPlatformCapabilities(): string | null {
	if (typeof RTCPeerConnection === "undefined") {
		return "WebRTC is not supported in this WebView. Live Share requires WebRTC.";
	}
	if (typeof WebSocket === "undefined") {
		return "WebSocket is not supported in this WebView. Live Share cannot reach signaling relays.";
	}
	if (
		typeof crypto === "undefined" ||
		typeof crypto.getRandomValues !== "function" ||
		typeof crypto.subtle === "undefined"
	) {
		return "WebCrypto is unavailable in this environment. Encrypted peer signaling requires WebCrypto.";
	}
	return null;
}

export class RoomSession {
	readonly credentials: RoomCredentials;
	readonly isCreator: boolean;
	readonly doc: Y.Doc;
	readonly files: Y.Map<Y.Text>;
	readonly meta: Y.Map<string | number>;
	readonly zeroStorage: boolean;
	readonly maxDirectPeers: number;
	readonly tracker = new LiveTracker();

	private readonly cipher: RoomCipher;
	private readonly rateLimiter = new PeerRateLimiter(240, 512);
	private readonly chunkReassembler = new ChunkReassembler();
	private peerSyncTimers = new Set<ReturnType<typeof setTimeout>>();

	private displayName: string;
	private readonly signalingMode: SignalingMode;
	private readonly turnConfig?: TurnServerConfig[];
	private readonly onSnapshot: (snapshot: SessionSnapshot) => void;
	private readonly onFileListChange?: (files: SharedFileSummary[]) => void;

	private persistence: IndexeddbPersistence | null = null;
	private offlineCacheEnabled = false;

	private room: ScaledRoom | null = null;
	private yjsAction: MessageAction<Uint8Array> | null = null;
	private presenceState: UserState<PresenceState> | null = null;
	private roomUnsubs: Unsubscribe[] = [];

	private transportGen = 0;
	private destroyed = false;

	private strategyQueue: TransportStrategy[] = [];
	private currentStrategy: TransportStrategy | null = null;
	private connectionState: ConnectionState = "connecting";
	private selfUserId = "";
	private selfColor: string;
	private userPickedColor = false;
	private peerIds = new Set<string>();
	private userIdToPeerId = new Map<string, string>();
	private connectedAnyPeerInAttempt = false;
	private isOffline =
		typeof navigator !== "undefined" && navigator.onLine === false;

	private localPresence: PresenceState;
	private presenceTimer: ReturnType<typeof setTimeout> | null = null;
	private lastPresenceSentAt = 0;
	private waitingTimer: ReturnType<typeof setTimeout> | null = null;
	private relayStallTimer: ReturnType<typeof setTimeout> | null = null;
	private waitingTooLong = false;
	private relayOpenCount = 0;
	private relayTotalCount = 0;
	private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectCountdownTimer: ReturnType<typeof setInterval> | null = null;
	private reconnectAttempt = 0;
	private reconnectAt: number | null = null;

	private telemetryTimer: ReturnType<typeof setInterval> | null = null;
	private lastPingTickAt = 0;
	private pingCursor = 0;
	private syncJitterTimer: ReturnType<typeof setTimeout> | null = null;

	private notice: SessionNotice | null = null;
	private noticeCooldowns = new Map<string, number>();
	private lastSendErrorLogAt = 0;
	private snapshotDirtyTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly docUpdateHandler: (update: Uint8Array, origin: unknown) => void;
	private readonly filesObserveHandler: () => void;
	private readonly metaObserveHandler: () => void;
	private readonly fileTextObservers = new Map<string, { text: Y.Text; fn: () => void }>();
	private readonly fileHashCache = new Map<string, { byteLength: number; hash: string }>();
	private cachedFingerprint: WorkspaceFingerprint | null = null;
	private cachedFileList: SharedFileSummary[] | null = null;
	private transferProgress: { received: number; total: number } | null = null;
	private fileListTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: RoomSessionOptions) {
		this.credentials = options.credentials;
		this.isCreator = options.isCreator;
		this.displayName = sanitizeDisplayName(options.displayName);
		this.signalingMode = options.signalingMode;
		this.zeroStorage = Boolean(options.zeroStorage);
		this.maxDirectPeers = clampMaxDirectPeers(options.maxDirectPeers);
		this.turnConfig = options.turnConfig;
		this.onSnapshot = options.onSnapshot;
		this.onFileListChange = options.onFileListChange;

		this.doc = new Y.Doc();
		this.files = this.doc.getMap<Y.Text>("files");
		this.meta = this.doc.getMap<string | number>("meta");
		this.cipher = new RoomCipher(options.credentials.hex, options.credentials.roomId);
		// Eagerly derive the E2EE AES-256-GCM key so the very first sync packet is instant
		void this.cipher.ready().catch(() => {});

		this.selfColor = pickColor(`${this.displayName}-${Date.now()}`);
		this.localPresence = {
			name: this.displayName,
			color: this.selfColor,
			file: null,
			cursor: 0,
			anchor: 0,
			wsHash: "",
		};

		this.docUpdateHandler = (update, origin) => {
			if (this.destroyed || origin === REMOTE_ORIGIN) return;
			if (origin === LOCAL_ORIGIN) {
				this.tracker.recordUserEditing(
					this.selfUserId || "self",
					this.displayName,
					this.localPresence.file,
				);
			}
			this.broadcastUpdate(update);
		};
		this.doc.on("update", this.docUpdateHandler);

		this.filesObserveHandler = () => {
			if (this.destroyed) return;
			this.cachedFingerprint = null;
			this.cachedFileList = null;
			this.syncFileTextObservers();
			this.scheduleFileListRefresh();
		};
		this.files.observe(this.filesObserveHandler);

		this.metaObserveHandler = () => {
			if (this.destroyed) return;
			this.emitSnapshot();
		};
		this.meta.observe(this.metaObserveHandler);

		if (this.zeroStorage) {
			this.offlineCacheEnabled = false;
			this.tracker.pushActivity("sync", "Zero-storage mode active (RAM only)");
		} else {
			this.initIndexedDb();
		}

		this.startTelemetryLoop();
		// Defer transport startup by one microtask so the caller finishes assigning
		// `session` and renders the Room view immediately (<5ms, zero TDZ crash).
		queueMicrotask(() => {
			if (this.destroyed) return;
			this.emitSnapshot();
			this.startTransport(false);
		});
	}

	private initIndexedDb(): void {
		if (typeof indexedDB === "undefined") {
			this.offlineCacheEnabled = false;
			this.tracker.recordError("idb-unavailable", "IndexedDB unavailable — running in memory.");
			this.setNotice(
				"idb-unavailable",
				"warn",
				"Offline cache is disabled (IndexedDB unavailable). Edits still sync live.",
			);
			return;
		}
		try {
			const persistence = new IndexeddbPersistence(
				this.credentials.dbName,
				this.doc,
			);
			this.persistence = persistence;
			this.offlineCacheEnabled = true;

			const internalDb = (persistence as unknown as { _db?: Promise<unknown> })._db;
			if (internalDb && typeof internalDb.catch === "function") {
				internalDb.catch((err) => {
					if (this.destroyed) return;
					this.offlineCacheEnabled = false;
					this.persistence = null;
					try {
						void persistence.destroy().catch(() => {});
					} catch {
						// ignore
					}
					logger.warn("store", "IndexedDB open failed", err);
					this.tracker.recordError("idb-failed", "Offline cache could not open; running in memory.");
					this.setNotice(
						"idb-failed",
						"warn",
						"Offline cache unavailable on this device. Edits still sync live.",
					);
				});
			}

			persistence.whenSynced
				.then(() => {
					if (this.destroyed) return;
					this.syncFileTextObservers();
					this.tracker.pushActivity("sync", "Loaded local room cache");
					this.emitSnapshot();
					this.scheduleSyncStep1();
				})
				.catch(() => {
					// handled above
				});
		} catch (err) {
			this.offlineCacheEnabled = false;
			logger.warn("store", "IndexedDB init threw", err);
			this.tracker.recordError("idb-failed", "Offline cache init failed; running in memory.");
			this.setNotice(
				"idb-failed",
				"warn",
				"Offline cache unavailable. Edits still sync live.",
			);
		}
	}

	private buildStrategyQueue(): TransportStrategy[] {
		if (this.signalingMode === "auto") {
			return [...FALLBACK_CHAIN];
		}
		return [this.signalingMode];
	}

	private startTransport(clearNotice: boolean): void {
		if (this.destroyed) return;
		this.clearReconnectTimers();
		if (clearNotice) {
			this.notice = null;
			this.noticeCooldowns.clear();
			this.reconnectAttempt = 0;
		}
		this.strategyQueue = this.buildStrategyQueue();
		this.connectNextStrategy();
	}

	retry(): void {
		if (this.destroyed) return;
		this.reconnectAttempt = 0;
		if (this.peerIds.size > 0) {
			this.forceResync();
			return;
		}
		this.startTransport(true);
	}

	switchStrategy(): void {
		if (this.destroyed) return;
		this.reconnectAttempt = 0;
		this.clearReconnectTimers();
		const currentIdx = this.currentStrategy
			? FALLBACK_CHAIN.indexOf(this.currentStrategy)
			: -1;
		const nextStrategy = FALLBACK_CHAIN[(currentIdx + 1) % FALLBACK_CHAIN.length];
		this.strategyQueue = [
			nextStrategy,
			...FALLBACK_CHAIN.filter((s) => s !== nextStrategy),
		];
		this.tracker.pushActivity("relay", `Switching signaling to ${strategyLabel(nextStrategy)}`);
		this.setNotice(
			"relay-switch",
			"info",
			`Switching signaling network to ${strategyLabel(nextStrategy)}…`,
			true,
		);
		this.connectNextStrategy();
	}

	forceResync(): void {
		if (this.destroyed) return;
		this.tracker.pushActivity("sync", "Requested full peer resync");
		this.sendSyncStep1();
		this.publishPresenceNow();
		this.sampleTopology();
		this.emitSnapshot();
	}

	getDiagnosticsReport(): string {
		return this.tracker.buildDiagnosticsReport({
			strategy: this.currentStrategy,
			connectionState: this.connectionState,
			peerCount: this.peerIds.size,
			zeroStorage: this.zeroStorage,
			offlineCacheEnabled: this.offlineCacheEnabled,
		});
	}

	clearLogs(): void {
		this.tracker.clearLogs();
		this.emitSnapshot();
	}

	private connectNextStrategy(): void {
		if (this.destroyed) return;
		this.teardownRoom();

		const next = this.strategyQueue.shift();
		if (!next) {
			this.currentStrategy = null;
			this.connectionState = this.isOffline ? "offline" : "relay-failed";
			this.clearWaitingTimer();
			this.tracker.recordError(
				"relay-failed",
				this.isOffline
					? "Device appears offline."
					: "All public signaling relays failed to connect.",
				"Edits remain safe in memory; retrying automatically with backoff.",
			);
			this.setNotice(
				"all-relays-failed",
				"warn",
				this.isOffline
					? "You appear to be offline. Edits stay local and will sync when back online."
					: "Could not reach public signaling relays. Local editing continues — auto-retrying shortly.",
				true,
				true,
			);
			if (!this.isOffline) {
				this.scheduleAutoReconnect();
			}
			this.emitSnapshot();
			return;
		}

		const gen = ++this.transportGen;
		this.currentStrategy = next;
		this.connectedAnyPeerInAttempt = false;
		this.waitingTooLong = false;
		this.connectionState = this.isOffline ? "offline" : "connecting";
		this.tracker.pushActivity("relay", `Connecting via ${strategyLabel(next)}`);
		this.emitSnapshot();

		let room: ScaledRoom;
		try {
			room = createRoomWithStrategy(next, this.credentials, {
				password: this.credentials.password,
				zeroStorage: this.zeroStorage,
				maxDirectPeers: this.maxDirectPeers,
				turnConfig: this.turnConfig,
			});
		} catch (err) {
			logger.warn("relay", `Failed to join via ${next}`, err);
			this.tracker.recordError(
				"relay-failed",
				`Failed starting ${strategyLabel(next)} transport.`,
			);
			if (gen === this.transportGen && !this.destroyed) {
				this.scheduleFallback(gen);
			}
			return;
		}

		this.room = room;
		this.attachRoomHandlers(room, gen);
		this.startWaitingTimer(gen);
		this.startRelayStallTimer(gen);

		// Attach rejection handler on room.ready so WebView errors surface cleanly
		if (room.ready && typeof room.ready.then === "function") {
			room.ready
				.then(() => {
					if (gen !== this.transportGen || this.destroyed) return;
					this.sampleRelays();
					if (this.connectionState === "connecting" && !this.isOffline) {
						this.connectionState = "waiting";
					}
					this.emitSnapshot();
				})
				.catch((err) => {
					if (gen !== this.transportGen || this.destroyed) return;
					logger.warn("relay", "room.ready rejected", err);
				});
		}

		room.getSelf()
			.then((selfInfo) => {
				if (gen !== this.transportGen || this.destroyed) return;
				this.selfUserId = selfInfo.userId;
				if (!this.userPickedColor) {
					const used = new Set<string>();
					if (this.presenceState) {
						for (const [uid, st] of Object.entries(this.presenceState.getAll())) {
							if (uid !== selfInfo.userId && st?.color) used.add(st.color.toLowerCase());
						}
					}
					this.selfColor = pickColor(selfInfo.userId, used);
					this.localPresence = { ...this.localPresence, color: this.selfColor };
				}
				if (this.isCreator && !this.meta.get("hostId")) {
					this.doc.transact(() => {
						if (!this.meta.get("hostId")) {
							this.meta.set("hostId", selfInfo.userId);
							this.meta.set("hostName", this.displayName);
							this.meta.set("createdAt", Date.now());
						}
					}, LOCAL_ORIGIN);
				}
				if (this.connectionState === "connecting" && !this.isOffline) {
					this.connectionState = "waiting";
				}
				this.publishPresenceNow();
				this.emitSnapshot();
			})
			.catch((err) => {
				if (gen !== this.transportGen || this.destroyed) return;
				logger.warn("session", "getSelf failed", err);
				this.tracker.recordError(
					"identity-failed",
					"Failed reading local peer identity.",
				);
			});
	}

	private attachRoomHandlers(room: ScaledRoom, gen: number): void {
		const isCurrent = () => gen === this.transportGen && !this.destroyed && this.room === room;

		const yjsAction = room.makeAction<Uint8Array>("yjs");
		this.yjsAction = yjsAction;

		const presence = room.makeUserState<PresenceState>(
			"presence",
			{
				name: this.displayName,
				color: this.selfColor,
				file: null,
				cursor: 0,
				wsHash: this.localPresence.wsHash ?? "",
			},
			{
				maxBytes: 4096,
				validate: (next) => {
					if (!next || typeof next !== "object") return false;
					if (typeof next.name !== "string" || next.name.length > 64) return false;
					if (typeof next.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(next.color)) return false;
					if (
						next.file !== null &&
						(typeof next.file !== "string" ||
							next.file.length > 3500 ||
							normalizeRelativePath(next.file) === null)
					) {
						return false;
					}
					if (next.wsHash !== undefined && (typeof next.wsHash !== "string" || next.wsHash.length > 16)) {
						return false;
					}
					if (
						typeof next.cursor !== "number" ||
						!Number.isFinite(next.cursor) ||
						next.cursor < 0 ||
						next.cursor > Number.MAX_SAFE_INTEGER
					) {
						return false;
					}
					if (
						next.anchor !== undefined &&
						(typeof next.anchor !== "number" ||
							!Number.isFinite(next.anchor) ||
							next.anchor < 0 ||
							next.anchor > Number.MAX_SAFE_INTEGER)
					) {
						return false;
					}
					return true;
				},
			},
		);
		this.presenceState = presence;

		this.roomUnsubs.push(
			yjsAction.onMessage((data, ctx) => {
				if (!isCurrent()) return;

				// Drop traffic immediately from quarantined peers (fixes log-only quarantine)
				if (this.tracker.isPeerQuarantined(ctx.peerId)) return;

				// Per-peer inbound flood protection
				if (!this.rateLimiter.allow(ctx.peerId)) {
					this.tracker.recordRateLimited();
					return;
				}

				const rawData = data as unknown;
				const byteLen =
					rawData instanceof Uint8Array
						? rawData.byteLength
						: rawData instanceof ArrayBuffer
							? rawData.byteLength
							: 0;
				this.tracker.recordBytesReceived(ctx.peerId, byteLen);

				// Verify and decrypt application-layer AES-256-GCM envelope (single or chunked)
				this.cipher
					.openAny(data)
					.then(async (opened) => {
						if (!isCurrent() || this.tracker.isPeerQuarantined(ctx.peerId)) return;
						if (!opened.ok) {
							const q = this.tracker.recordRejectedFrame(ctx.peerId);
							if (q.quarantinedNow || opened.reason === "decrypt-failed") {
								this.tracker.recordError(
									"decrypt-failed",
									"Rejected tampered or unauthorized encrypted frame.",
									"Ensure everyone has the exact same invite code and plugin version.",
								);
							}
							this.scheduleSnapshotEmit();
							return;
						}

						this.tracker.recordDecryptedOk();

						let payload: Uint8Array;
						if (opened.kind === "single") {
							payload = opened.plaintext;
						} else {
							const reassembled = this.chunkReassembler.push(ctx.peerId, opened);
							if (reassembled.status === "pending") {
								this.transferProgress = {
									received: reassembled.received,
									total: reassembled.total,
								};
								this.scheduleSnapshotEmit();
								return;
							}
							if (reassembled.status === "invalid") {
								this.transferProgress = null;
								this.tracker.recordRejectedFrame(ctx.peerId);
								this.scheduleSnapshotEmit();
								return;
							}
							this.transferProgress = null;
							payload = reassembled.payload;
						}

						const decodedPayload = await maybeGzipDecompress(payload);
						if (!isCurrent() || this.tracker.isPeerQuarantined(ctx.peerId)) return;
						if (!decodedPayload) {
							logger.warn("sync", "Failed decompressing gzip sync payload");
							this.tracker.recordMalformed(ctx.peerId);
							this.scheduleSnapshotEmit();
							return;
						}

						const result = handleSyncMessage(this.doc, decodedPayload, REMOTE_ORIGIN);
						if (!result.ok) {
							const q = this.tracker.recordMalformed(ctx.peerId);
							if (!q.isQuarantined || q.quarantinedNow) {
								logger.warn("sync", "Ignored malformed sync payload", result.error);
							}
							return;
						}
						// Mark sender as actively editing on incremental Yjs updates (type 2)
						if (result.messageType === 2 && ctx.userId) {
							const senderState = this.presenceState?.get(ctx.userId);
							const label = senderState?.name
								? sanitizeDisplayName(senderState.name)
								: "Peer";
							const safeFile =
								typeof senderState?.file === "string"
									? normalizeRelativePath(senderState.file)
									: null;
							this.tracker.recordUserEditing(ctx.userId, label, safeFile);
						}
						if (result.reply && result.reply.byteLength > 0) {
							this.safeSend(yjsAction, result.reply, ctx.peerId);
						}
						this.scheduleSnapshotEmit();
					})
					.catch(() => {
						if (!isCurrent()) return;
						this.tracker.recordRejectedFrame(ctx.peerId);
					});
			}),
		);

		this.roomUnsubs.push(
			room.onPeerJoin(({ peerId, userId }) => {
				if (!isCurrent()) return;
				this.peerIds.add(peerId);
				if (userId) this.userIdToPeerId.set(userId, peerId);
				this.tracker.onPeerJoin(peerId, userId || peerId);
				this.connectedAnyPeerInAttempt = true;
				this.reconnectAttempt = 0;
				this.clearReconnectTimers();
				this.clearWaitingTimer();
				this.waitingTooLong = false;
				this.connectionState = "connected";
				if (
					this.notice &&
					(this.notice.id === "all-relays-failed" ||
						this.notice.id === "offline" ||
						this.notice.id === "relay-switch")
				) {
					this.notice = null;
				}
				this.scheduleSyncStep1(peerId);
				this.publishPresenceNow();
				this.sampleTopology();
				this.emitSnapshot();
			}),
		);

		this.roomUnsubs.push(
			room.onPeerLeave(({ peerId, userId }) => {
				if (!isCurrent()) return;
				this.peerIds.delete(peerId);
				this.rateLimiter.delete(peerId);
				this.chunkReassembler.deletePeer(peerId);
				if (this.chunkReassembler.activeCount === 0) {
					this.transferProgress = null;
				}
				if (userId && this.userIdToPeerId.get(userId) === peerId) {
					this.userIdToPeerId.delete(userId);
				}
				this.tracker.onPeerLeave(peerId);
				if (this.peerIds.size === 0) {
					this.connectionState = this.isOffline ? "offline" : "waiting";
					this.startWaitingTimer(gen);
				}
				this.sampleTopology();
				this.emitSnapshot();
			}),
		);

		this.roomUnsubs.push(
			presence.onChange(() => {
				if (!isCurrent()) return;
				this.scheduleSnapshotEmit();
			}),
		);

		this.roomUnsubs.push(
			room.onError((error) => {
				if (!isCurrent()) return;
				this.handleRoomError(error, gen);
			}),
		);
	}

	private handleRoomError(error: RoomError, gen: number): void {
		logger.warn("relay", `Room error (${error.code})`, error.message);

		switch (error.code) {
			case "relay-failed": {
				if (this.peerIds.size === 0 && !this.connectedAnyPeerInAttempt) {
					if (this.strategyQueue.length > 0) {
						const next = this.strategyQueue[0];
						this.tracker.pushActivity("relay", `Relay failed — trying ${strategyLabel(next)}`);
						this.setNotice(
							"relay-switch",
							"info",
							`Switching signaling network to ${strategyLabel(next)}…`,
						);
						this.scheduleFallback(gen);
					} else {
						this.connectionState = this.isOffline ? "offline" : "relay-failed";
						this.clearWaitingTimer();
						this.tracker.recordError(
							"relay-failed",
							"Signaling relays unreachable.",
							"Auto-retry scheduled; local edits remain safe.",
						);
						this.setNotice(
							"all-relays-failed",
							"warn",
							this.isOffline
								? "You appear to be offline. Edits stay local until reconnected."
								: "Public signaling relays failed. Local editing continues — auto-retrying shortly.",
							true,
							true,
						);
						if (!this.isOffline) {
							this.scheduleAutoReconnect();
						}
						this.emitSnapshot();
					}
				}
				break;
			}
			case "decrypt-failed":
				this.tracker.recordError(
					"decrypt-failed",
					"Rejected peer signal (mismatched invite code).",
					"Verify every participant pasted the exact same AL-… code.",
				);
				this.setNotice(
					"decrypt-failed",
					"error",
					"Couldn't connect to a peer — make sure everyone uses the exact same invite code.",
				);
				break;
			case "room-full":
				this.tracker.recordError(
					"room-full",
					`Room reached capacity (${MAX_ROOM_USERS} users).`,
				);
				if (this.peerIds.size === 0) {
					this.setNotice(
						"room-full",
						"error",
						`Room is full (${MAX_ROOM_USERS} people max).`,
					);
				}
				break;
			case "peer-connect-failed":
				this.tracker.recordError(
					"peer-connect-failed",
					"Direct WebRTC connection blocked by NAT/firewall.",
					error.turnConfigured
						? "Try retrying or switching networks."
						: "Switch to Wi-Fi or tap Retry.",
				);
				this.setNotice(
					"peer-connect-failed",
					"warn",
					error.turnConfigured
						? "Direct connection to a peer failed. Try retrying or switching networks."
						: "Direct connection blocked by network/NAT. Try Wi-Fi or Retry.",
					true,
				);
				break;
			case "identity-failed":
				this.connectionState = "error";
				this.tracker.recordError(
					"identity-failed",
					"Could not initialize local peer identity.",
					"Enable Zero-storage mode in Connection settings or tap Retry.",
				);
				this.setNotice(
					"identity-failed",
					"error",
					"Could not initialize local peer identity. Tap Retry or try Zero-storage mode.",
					true,
					true,
				);
				this.emitSnapshot();
				break;
			case "handshake-failed":
			case "peer-error":
				this.tracker.recordError(
					error.code,
					"Peer handshake or transport error (auto-retrying).",
				);
				this.setNotice(
					"peer-error",
					"warn",
					"A peer connection ran into an error. Retrying automatically…",
				);
				break;
			case "banned":
				this.tracker.recordError(
					"banned",
					error.reason ? `Blocked from room: ${error.reason}` : "Blocked from room.",
				);
				this.setNotice(
					"banned",
					"error",
					error.reason
						? `Unable to join room: ${error.reason}`
						: "Unable to join this room.",
				);
				break;
			case "plugin-failed":
				this.tracker.recordError(
					"plugin-failed",
					`Overlay plugin error${error.plugin ? ` (${error.plugin})` : ""}.`,
				);
				this.setNotice(
					"plugin-failed",
					"warn",
					"Overlay scaling plugin reported an error; direct peers continue working.",
				);
				break;
		}
	}

	private scheduleAutoReconnect(): void {
		this.clearReconnectTimers();
		const idx = Math.min(this.reconnectAttempt, AUTO_RECONNECT_STEPS_MS.length - 1);
		const baseDelay = AUTO_RECONNECT_STEPS_MS[idx];
		const jitter = Math.floor(Math.random() * 1500);
		const delay = baseDelay + jitter;
		this.reconnectAttempt++;
		this.reconnectAt = Date.now() + delay;

		this.reconnectTimer = setTimeout(() => {
			this.clearReconnectTimers();
			if (this.destroyed || this.isOffline || this.peerIds.size > 0) return;
			this.tracker.pushActivity("relay", "Auto-retrying signaling relays…");
			this.startTransport(false);
		}, delay);

		this.reconnectCountdownTimer = setInterval(() => {
			if (this.destroyed) {
				this.clearReconnectTimers();
				return;
			}
			this.emitSnapshot();
		}, 1000);
	}

	private clearReconnectTimers(): void {
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.reconnectCountdownTimer !== null) {
			clearInterval(this.reconnectCountdownTimer);
			this.reconnectCountdownTimer = null;
		}
		this.reconnectAt = null;
	}

	private startRelayStallTimer(gen: number): void {
		if (this.relayStallTimer !== null) {
			clearTimeout(this.relayStallTimer);
			this.relayStallTimer = null;
		}
		if (this.signalingMode !== "auto" || this.strategyQueue.length === 0) return;
		this.relayStallTimer = setTimeout(() => {
			this.relayStallTimer = null;
			if (gen !== this.transportGen || this.destroyed || this.isOffline) return;
			if (this.peerIds.size > 0 || this.connectedAnyPeerInAttempt) return;
			this.sampleRelays();
			if (this.relayOpenCount === 0 && this.strategyQueue.length > 0) {
				const next = this.strategyQueue[0];
				this.tracker.pushActivity(
					"relay",
					`No open ${strategyLabel(this.currentStrategy)} socket — trying ${strategyLabel(next)}`,
				);
				this.setNotice(
					"relay-switch",
					"info",
					`${strategyLabel(this.currentStrategy)} slow — switching to ${strategyLabel(next)}…`,
				);
				this.connectNextStrategy();
			}
		}, RELAY_STALL_FALLBACK_MS);
	}

	private sampleRelays(): void {
		const counts = countRelaySockets(this.currentStrategy);
		this.relayOpenCount = counts.open;
		this.relayTotalCount = counts.total;
		if (counts.open > 0 && this.relayStallTimer !== null) {
			clearTimeout(this.relayStallTimer);
			this.relayStallTimer = null;
		}
	}

	private startTelemetryLoop(): void {
		if (this.telemetryTimer !== null) return;
		this.telemetryTimer = setInterval(() => {
			if (this.destroyed) return;
			const prevOpen = this.relayOpenCount;
			this.sampleRelays();
			this.sampleTopology();
			const pingInterval = getAdaptivePingIntervalMs(this.peerIds.size);
			if (Date.now() - this.lastPingTickAt >= pingInterval) {
				this.lastPingTickAt = Date.now();
				this.samplePeerPings();
			}
			if (this.peerIds.size > 0 || prevOpen !== this.relayOpenCount) {
				this.scheduleSnapshotEmit();
			}
		}, TOPOLOGY_POLL_MS);
	}

	private sampleTopology(): void {
		const room = this.room;
		if (!room || typeof room.getTopology !== "function") return;
		try {
			const snap = room.getTopology();
			this.tracker.updateTopology(snap);
		} catch {
			// scale topology unavailable before room init
		}
	}

	private samplePeerPings(): void {
		const room = this.room;
		if (!room || this.peerIds.size === 0 || this.isOffline) return;
		const directIds = this.tracker.getDirectPeerIds();
		const candidates = directIds.length > 0 ? directIds : Array.from(this.peerIds);
		if (candidates.length === 0) return;

		const count = Math.min(MAX_PINGS_PER_TICK, candidates.length);
		const gen = this.transportGen;
		for (let i = 0; i < count; i++) {
			const target = candidates[(this.pingCursor + i) % candidates.length];
			if (!this.peerIds.has(target)) continue;
			room.ping(target)
				.then((rtt) => {
					if (gen !== this.transportGen || this.destroyed) return;
					this.tracker.recordPeerRtt(target, rtt);
				})
				.catch(() => {
					// Peer disconnected or busy; next tick handles it
				});
		}
		this.pingCursor = (this.pingCursor + count) % candidates.length;
	}

	private scheduleFallback(gen: number): void {
		if (this.fallbackTimer !== null) return;
		this.fallbackTimer = setTimeout(() => {
			this.fallbackTimer = null;
			if (gen === this.transportGen && !this.destroyed && this.peerIds.size === 0) {
				this.connectNextStrategy();
			}
		}, 150);
	}

	private startWaitingTimer(gen: number): void {
		this.clearWaitingTimer();
		if (this.isCreator) return;
		this.waitingTimer = setTimeout(() => {
			this.waitingTimer = null;
			if (gen !== this.transportGen || this.destroyed) return;
			if (this.peerIds.size === 0) {
				this.waitingTooLong = true;
				this.emitSnapshot();
			}
		}, WAITING_HINT_MS);
	}

	private clearWaitingTimer(): void {
		if (this.waitingTimer !== null) {
			clearTimeout(this.waitingTimer);
			this.waitingTimer = null;
		}
	}

	private broadcastUpdate(update: Uint8Array): void {
		if (!this.yjsAction || this.peerIds.size === 0) return;
		const msg = encodeUpdateMessage(update);
		this.safeSend(this.yjsAction, msg);
	}

	private scheduleSyncStep1(targetPeerId?: string): void {
		const maxJitter = getAdaptiveSyncJitterMs(this.peerIds.size);
		if (maxJitter <= 0) {
			this.sendSyncStep1(targetPeerId);
			return;
		}
		if (targetPeerId) {
			const gen = this.transportGen;
			const delay = Math.floor(Math.random() * maxJitter);
			const timer = setTimeout(() => {
				this.peerSyncTimers.delete(timer);
				if (gen === this.transportGen && !this.destroyed && this.peerIds.has(targetPeerId)) {
					this.sendSyncStep1(targetPeerId);
				}
			}, delay);
			this.peerSyncTimers.add(timer);
			return;
		}
		if (this.syncJitterTimer !== null) return;
		const gen = this.transportGen;
		this.syncJitterTimer = setTimeout(() => {
			this.syncJitterTimer = null;
			if (gen === this.transportGen && !this.destroyed) {
				this.sendSyncStep1();
			}
		}, Math.floor(Math.random() * maxJitter));
	}

	sendSyncStep1(targetPeerId?: string): void {
		if (this.destroyed || !this.yjsAction) return;
		if (!targetPeerId && this.peerIds.size === 0) return;
		const msg = encodeSyncStep1(this.doc);
		this.safeSend(this.yjsAction, msg, targetPeerId);
	}

	private safeSend(
		action: MessageAction<Uint8Array>,
		data: Uint8Array,
		target?: string,
	): void {
		if (data.byteLength === 0) return;
		const gen = this.transportGen;
		const options = target ? { target } : undefined;

		(async () => {
			// Compress large payloads with native gzip before sealing/chunking (4-6x faster on code)
			const wire = await maybeGzipCompress(data);
			if (gen !== this.transportGen || this.destroyed || this.yjsAction !== action) {
				return;
			}

			if (wire.byteLength <= CHUNK_PLAINTEXT_BYTES) {
				const sealed = await this.cipher.seal(wire);
				if (gen !== this.transportGen || this.destroyed || this.yjsAction !== action) {
					return;
				}
				this.tracker.recordEncryptedSent();
				this.tracker.recordBytesSent(sealed.byteLength);
				await action.send(sealed, options);
				return;
			}

			// Smart streaming chunked send for arbitrarily large payloads (keeps each frame <= ~200 KB)
			const transferId = createTransferId();
			const totalChunks = Math.ceil(wire.byteLength / CHUNK_PLAINTEXT_BYTES);
			for (let idx = 0; idx < totalChunks; idx++) {
				if (gen !== this.transportGen || this.destroyed || this.yjsAction !== action) {
					return;
				}
				const start = idx * CHUNK_PLAINTEXT_BYTES;
				const end = Math.min(wire.byteLength, start + CHUNK_PLAINTEXT_BYTES);
				const sealed = await this.cipher.sealChunk(
					transferId,
					idx,
					totalChunks,
					wire.subarray(start, end),
				);
				if (gen !== this.transportGen || this.destroyed || this.yjsAction !== action) {
					return;
				}
				this.tracker.recordEncryptedSent();
				this.tracker.recordBytesSent(sealed.byteLength);
				await action.send(sealed, options);
				if ((idx + 1) % 4 === 0 && idx + 1 < totalChunks) {
					await new Promise((resolve) => setTimeout(resolve, 0));
				}
			}
		})().catch((err) => {
			if (gen !== this.transportGen || this.destroyed) return;
			this.tracker.recordSendFailure();
			const now = Date.now();
			if (now - this.lastSendErrorLogAt > LOG_COOLDOWN_MS) {
				this.lastSendErrorLogAt = now;
				logger.warn("sync", "Action send failed", err);
			}
		});
	}

	setDisplayName(name: string): void {
		const clean = sanitizeDisplayName(name);
		if (clean === this.displayName) return;
		this.displayName = clean;
		this.localPresence = { ...this.localPresence, name: clean };
		this.publishPresenceNow();
		this.emitSnapshot();
	}

	setCursorColor(color: string): void {
		if (this.destroyed || !/^#[0-9a-fA-F]{6}$/.test(color)) return;
		this.userPickedColor = true;
		this.selfColor = color;
		this.localPresence = { ...this.localPresence, color };
		this.publishPresenceNow();
		this.emitSnapshot();
	}

	setReadOnlyMode(readOnly: boolean): void {
		if (this.destroyed || !this.isCreator) return;
		this.doc.transact(() => {
			this.meta.set("readOnly", readOnly ? 1 : 0);
		}, LOCAL_ORIGIN);
		this.tracker.pushActivity("share", readOnly ? "Host enabled view-only mode" : "Host re-enabled editing");
		this.emitSnapshot();
	}

	isReadOnlyMode(): boolean {
		return this.meta.get("readOnly") === 1;
	}

	setRoomLocked(locked: boolean): void {
		if (this.destroyed || !this.isCreator) return;
		this.doc.transact(() => {
			this.meta.set("locked", locked ? 1 : 0);
		}, LOCAL_ORIGIN);
		this.tracker.pushActivity("share", locked ? "Host locked room to new joiners" : "Host unlocked room");
		this.emitSnapshot();
	}

	isRoomLocked(): boolean {
		return this.meta.get("locked") === 1;
	}

	setAnnouncement(text: string): void {
		if (this.destroyed || !this.isCreator) return;
		const clean = text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
		this.doc.transact(() => {
			if (clean) this.meta.set("announcement", clean);
			else this.meta.delete("announcement");
		}, LOCAL_ORIGIN);
		this.emitSnapshot();
	}

	getAnnouncement(): string {
		const raw = this.meta.get("announcement");
		return typeof raw === "string" ? raw.slice(0, 120) : "";
	}

	broadcastFocusHere(file: string, cursor: number): void {
		if (this.destroyed || !this.isCreator) return;
		const safe = normalizeRelativePath(file);
		if (!safe) return;
		const payload = JSON.stringify({
			file: safe,
			cursor: Math.max(0, Math.floor(cursor)),
			ts: Date.now(),
			by: this.displayName,
		});
		this.doc.transact(() => {
			this.meta.set("focusBeacon", payload);
		}, LOCAL_ORIGIN);
		this.tracker.pushActivity("share", `Called everyone to ${safe}`);
		this.emitSnapshot();
	}

	getFocusBeacon(): FocusBeacon | null {
		const raw = this.meta.get("focusBeacon");
		if (typeof raw !== "string" || !raw) return null;
		try {
			const parsed = JSON.parse(raw) as Partial<FocusBeacon>;
			if (typeof parsed.file !== "string") return null;
			const safe = normalizeRelativePath(parsed.file);
			if (!safe) return null;
			return {
				file: safe,
				cursor: typeof parsed.cursor === "number" && Number.isFinite(parsed.cursor) ? Math.max(0, Math.floor(parsed.cursor)) : 0,
				ts: typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : 0,
				by: typeof parsed.by === "string" ? sanitizeDisplayName(parsed.by, "Host") : "Host",
			};
		} catch {
			return null;
		}
	}

	updatePresence(patch: { file?: string | null; cursor?: number; anchor?: number; wsHash?: string }): void {
		if (this.destroyed) return;
		const nextFile = patch.file !== undefined ? patch.file : this.localPresence.file;
		const nextCursor =
			patch.cursor !== undefined ? Math.max(0, Math.floor(patch.cursor)) : this.localPresence.cursor;
		const nextAnchor =
			patch.anchor !== undefined ? Math.max(0, Math.floor(patch.anchor)) : (this.localPresence.anchor ?? nextCursor);
		const nextWsHash = patch.wsHash !== undefined ? patch.wsHash.slice(0, 8) : (this.localPresence.wsHash ?? "");
		const fileChanged = nextFile !== this.localPresence.file;
		const hashChanged = nextWsHash !== (this.localPresence.wsHash ?? "");
		if (
			!fileChanged &&
			!hashChanged &&
			nextCursor === this.localPresence.cursor &&
			nextAnchor === (this.localPresence.anchor ?? nextCursor)
		) {
			return;
		}

		this.localPresence = {
			...this.localPresence,
			file: nextFile,
			cursor: nextCursor,
			anchor: nextAnchor,
			wsHash: nextWsHash,
		};

		if (fileChanged || hashChanged) {
			this.publishPresenceNow();
			this.emitSnapshot();
			return;
		}

		const throttleMs = getAdaptivePresenceThrottleMs(this.peerIds.size);
		const elapsed = Date.now() - this.lastPresenceSentAt;
		if (elapsed >= throttleMs) {
			this.publishPresenceNow();
		} else if (this.presenceTimer === null) {
			this.presenceTimer = setTimeout(() => {
				this.presenceTimer = null;
				this.publishPresenceNow();
			}, throttleMs - elapsed);
		}
	}

	private publishPresenceNow(): void {
		if (this.destroyed || !this.presenceState) return;
		if (this.presenceTimer !== null) {
			clearTimeout(this.presenceTimer);
			this.presenceTimer = null;
		}
		this.lastPresenceSentAt = Date.now();
		const payload: PresenceState = {
			...this.localPresence,
			// Omit extraordinarily long paths from lightweight presence packets so cursor/wsHash still sync
			file:
				this.localPresence.file && this.localPresence.file.length > 3000
					? null
					: this.localPresence.file,
		};
		this.presenceState.set(payload).catch(() => {
			// Trystero stages/retries presence automatically if peer list is empty or transitioning
		});
	}

	setOffline(offline: boolean): void {
		if (this.destroyed || this.isOffline === offline) return;
		this.isOffline = offline;
		if (offline) {
			this.clearReconnectTimers();
			this.connectionState = "offline";
			this.tracker.pushActivity("relay", "Network offline — working locally");
			this.setNotice(
				"offline",
				"warn",
				"Offline — edits stay local and will merge when back online.",
				true,
			);
			this.emitSnapshot();
		} else {
			this.tracker.pushActivity("relay", "Network back online");
			if (this.notice?.id === "offline") {
				this.notice = null;
			}
			this.resume();
		}
	}

	resume(): void {
		if (this.destroyed) return;
		if (this.peerIds.size > 0) {
			this.connectionState = "connected";
			this.scheduleSyncStep1();
			this.publishPresenceNow();
			this.sampleTopology();
			this.emitSnapshot();
		} else if (this.connectionState === "relay-failed" || this.connectionState === "offline") {
			this.reconnectAttempt = 0;
			this.startTransport(false);
		} else {
			this.publishPresenceNow();
		}
	}

	dismissNotice(): void {
		this.notice = null;
		this.emitSnapshot();
	}

	setCustomNotice(level: NoticeLevel, message: string, retryable = false): void {
		if (level === "error") {
			this.tracker.recordError("app-notice", message);
		} else if (level === "success") {
			this.tracker.pushActivity("share", message);
		}
		this.notice = {
			id: `custom-${Date.now()}`,
			level,
			message,
			retryable,
		};
		this.emitSnapshot();
	}

	private setNotice(
		id: string,
		level: NoticeLevel,
		message: string,
		force = false,
		retryable = false,
	): void {
		const now = Date.now();
		const last = this.noticeCooldowns.get(id) ?? 0;
		if (!force && now - last < NOTICE_COOLDOWN_MS) return;
		this.noticeCooldowns.set(id, now);
		this.notice = { id, level, message, retryable };
		this.emitSnapshot();
	}

	getFileText(path: string): Y.Text | undefined {
		const safe = normalizeRelativePath(path);
		if (!safe) return undefined;
		return this.files.get(safe);
	}

	getExistingPaths(): Set<string> {
		const set = new Set<string>();
		this.files.forEach((_val, key) => {
			set.add(key);
		});
		return set;
	}

	getTotalSharedBytes(): number {
		let total = 0;
		this.files.forEach((yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe || !(yText instanceof Y.Text)) return;
			const cached = this.fileHashCache.get(safe);
			if (cached) {
				total += cached.byteLength;
			} else {
				total += byteLengthUtf8(yText.toString());
			}
		});
		return total;
	}

	setProjectName(name: string): void {
		if (this.destroyed || !this.isCreator) return;
		const clean = sanitizeDisplayName(name, "").slice(0, 60);
		if (!clean) return;
		this.doc.transact(() => {
			this.meta.set("projectName", clean);
		}, LOCAL_ORIGIN);
		this.emitSnapshot();
	}

	getProjectName(): string | null {
		const raw = this.meta.get("projectName");
		return typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 60) : null;
	}

	removeSharedFile(path: string): boolean {
		if (this.destroyed || !this.isCreator) return false;
		const safe = normalizeRelativePath(path);
		if (!safe || !this.files.has(safe)) return false;
		this.doc.transact(() => {
			this.files.delete(safe);
		}, LOCAL_ORIGIN);
		this.tracker.pushActivity("share", `Removed ${safe}`);
		this.syncFileTextObservers();
		this.emitSnapshot();
		return true;
	}

	removeSharedFolder(folderPath: string): number {
		if (this.destroyed || !this.isCreator) return 0;
		const safe = normalizeRelativePath(folderPath);
		if (!safe) return 0;
		const prefix = `${safe}/`;
		const toDelete: string[] = [];
		this.files.forEach((_val, key) => {
			if (key.startsWith(prefix)) toDelete.push(key);
		});
		if (toDelete.length === 0) return 0;
		this.doc.transact(() => {
			for (const k of toDelete) this.files.delete(k);
		}, LOCAL_ORIGIN);
		this.tracker.pushActivity("share", `Removed folder ${safe}/ (${toDelete.length})`);
		this.syncFileTextObservers();
		this.emitSnapshot();
		return toDelete.length;
	}

	addSharedFiles(
		entries: Array<{ path: string; content: string }>,
		opts?: { silent?: boolean },
	): string[] {
		if (this.destroyed || entries.length === 0) return [];
		const added: string[] = [];
		let totalBytes = 0;
		this.doc.transact(() => {
			for (const entry of entries) {
				const safe = normalizeRelativePath(entry.path);
				if (!safe || this.files.has(safe)) continue;
				const yText = new Y.Text();
				if (entry.content.length > 0) {
					yText.insert(0, entry.content);
				}
				this.files.set(safe, yText);
				added.push(safe);
				totalBytes += byteLengthUtf8(entry.content);
			}
		}, LOCAL_ORIGIN);
		if (added.length > 0) {
			this.cachedFileList = null;
			this.cachedFingerprint = null;
			if (!opts?.silent) {
				this.tracker.pushActivity(
					"share",
					`Shared ${added.length} file${added.length === 1 ? "" : "s"} (${formatBytes(totalBytes)})`,
				);
				this.syncFileTextObservers();
				this.emitSnapshot();
			}
		}
		return added;
	}

	async addSharedFilesBatched(
		entries: Array<{ path: string; content: string }>,
		chunkSizeOrOptions:
			| number
			| {
					maxBatchFiles?: number;
					maxBatchBytes?: number;
					delayMs?: number;
					onProgress?: (done: number, total: number, failed: number) => void;
					shouldCancel?: () => boolean;
			  } = 25,
	): Promise<string[]> {
		if (this.destroyed || entries.length === 0) return [];
		const opts =
			typeof chunkSizeOrOptions === "number"
				? { maxBatchFiles: chunkSizeOrOptions }
				: chunkSizeOrOptions;
		const maxBatchFiles = Math.max(1, opts.maxBatchFiles ?? 25);
		const maxBatchBytes = Math.max(16 * 1024, opts.maxBatchBytes ?? 256 * 1024);
		const delayMs = Math.max(0, opts.delayMs ?? 10);
		const onProgress = opts.onProgress;
		const shouldCancel = opts.shouldCancel;

		const allAdded: string[] = [];
		let processed = 0;
		let failed = 0;
		let i = 0;

		while (i < entries.length) {
			if (this.destroyed || shouldCancel?.()) break;

			const batch: Array<{ path: string; content: string }> = [];
			let batchBytes = 0;
			while (i < entries.length && batch.length < maxBatchFiles) {
				const entry = entries[i];
				const size = byteLengthUtf8(entry.content);
				if (batch.length > 0 && batchBytes + size > maxBatchBytes) break;
				batch.push(entry);
				batchBytes += size;
				i++;
			}

			try {
				const added = this.addSharedFiles(batch, { silent: true });
				allAdded.push(...added);
			} catch (err) {
				// Isolate failures: retry items individually so one bad entry never blocks others
				for (const item of batch) {
					if (this.destroyed || shouldCancel?.()) break;
					try {
						const added = this.addSharedFiles([item], { silent: true });
						allAdded.push(...added);
					} catch {
						failed++;
					}
				}
				this.tracker.recordError(
					"sync-batch-failed",
					"Batch upload partially failed",
					err instanceof Error ? err.message : "Failed inserting one or more files",
				);
			}

			processed += batch.length;
			onProgress?.(processed, entries.length, failed);

			if (i < entries.length && delayMs > 0) {
				await new Promise((r) => setTimeout(r, delayMs));
			}
		}
		if (allAdded.length > 0 && !this.destroyed) {
			this.tracker.pushActivity(
				"share",
				`Shared ${allAdded.length} file${allAdded.length === 1 ? "" : "s"}`,
			);
			this.syncFileTextObservers();
			this.emitSnapshot();
		}
		return allAdded;
	}

	getWorkspaceFingerprint(): WorkspaceFingerprint {
		if (this.cachedFingerprint) return this.cachedFingerprint;
		const entries: Array<{ path: string; byteLength: number; hash: string }> = [];
		this.files.forEach((yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe || !(yText instanceof Y.Text)) return;
			let cached = this.fileHashCache.get(safe);
			if (!cached) {
				const str = yText.toString();
				cached = {
					byteLength: byteLengthUtf8(str),
					hash: hashFileContent(str),
				};
				this.fileHashCache.set(safe, cached);
			}
			entries.push({ path: safe, byteLength: cached.byteLength, hash: cached.hash });
		});
		this.cachedFingerprint = computeWorkspaceFingerprint(entries);
		return this.cachedFingerprint;
	}

	getFileHashes(): Map<string, string> {
		this.getWorkspaceFingerprint();
		const out = new Map<string, string>();
		this.files.forEach((_yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe) return;
			const cached = this.fileHashCache.get(safe);
			if (cached) out.set(safe, cached.hash);
		});
		return out;
	}

	getFileEntries(): Array<{ path: string; content: string; hash: string }> {
		const out: Array<{ path: string; content: string; hash: string }> = [];
		this.files.forEach((yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe || !(yText instanceof Y.Text)) return;
			const content = yText.toString();
			const hash = hashFileContent(content);
			this.fileHashCache.set(safe, {
				byteLength: byteLengthUtf8(content),
				hash,
			});
			out.push({ path: safe, content, hash });
		});
		out.sort((a, b) => a.path.localeCompare(b.path));
		return out;
	}

	getFileList(): SharedFileSummary[] {
		if (this.cachedFileList) return this.cachedFileList;
		const list: SharedFileSummary[] = [];
		this.files.forEach((yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe || !(yText instanceof Y.Text)) return;
			const str = yText.toString();
			let cached = this.fileHashCache.get(safe);
			if (!cached) {
				cached = {
					byteLength: byteLengthUtf8(str),
					hash: hashFileContent(str),
				};
				this.fileHashCache.set(safe, cached);
			}
			list.push({
				path: safe,
				charLength: str.length,
				byteLength: cached.byteLength,
			});
		});
		list.sort((a, b) => a.path.localeCompare(b.path));
		this.cachedFileList = list;
		return list;
	}

	private syncFileTextObservers(): void {
		const present = new Set<string>();
		this.files.forEach((yText, path) => {
			const safe = normalizeRelativePath(path);
			if (!safe || !(yText instanceof Y.Text)) return;
			present.add(safe);
			const existing = this.fileTextObservers.get(safe);
			if (existing && existing.text === yText) return;
			if (existing) {
				existing.text.unobserve(existing.fn);
			}
			const fn = () => {
				if (!this.destroyed) {
					this.fileHashCache.delete(safe);
					this.cachedFingerprint = null;
					this.cachedFileList = null;
					this.scheduleFileListRefresh();
				}
			};
			yText.observe(fn);
			this.fileTextObservers.set(safe, { text: yText, fn });
		});

		for (const [path, entry] of this.fileTextObservers) {
			if (!present.has(path)) {
				entry.text.unobserve(entry.fn);
				this.fileTextObservers.delete(path);
				this.fileHashCache.delete(path);
				this.cachedFingerprint = null;
				this.cachedFileList = null;
			}
		}
	}

	private scheduleFileListRefresh(): void {
		if (this.fileListTimer !== null) return;
		const count = this.files.size;
		const delay = count > 500 ? 1000 : count > 100 ? 600 : 300;
		this.fileListTimer = setTimeout(() => {
			this.fileListTimer = null;
			if (this.destroyed) return;
			const files = this.getFileList();
			this.onFileListChange?.(files);
			this.emitSnapshot();
		}, delay);
	}

	private scheduleSnapshotEmit(): void {
		if (this.snapshotDirtyTimer !== null) return;
		const delay = this.peerIds.size > 12 ? 220 : 80;
		this.snapshotDirtyTimer = setTimeout(() => {
			this.snapshotDirtyTimer = null;
			this.emitSnapshot();
		}, delay);
	}

	private getParticipants(editingSet: Set<string>): ParticipantInfo[] {
		const hostId = typeof this.meta.get("hostId") === "string"
			? (this.meta.get("hostId") as string)
			: this.isCreator
				? this.selfUserId
				: "";

		const byUserId = new Map<string, ParticipantInfo>();

		const selfKey = this.selfUserId || "self";
		const usedColors = new Set<string>([this.localPresence.color.toLowerCase()]);
		byUserId.set(selfKey, {
			userId: selfKey,
			name: this.localPresence.name,
			color: this.localPresence.color,
			file: this.localPresence.file,
			cursor: this.localPresence.cursor,
			anchor: this.localPresence.anchor ?? this.localPresence.cursor,
			wsHash: this.localPresence.wsHash ?? "",
			isSelf: true,
			isHost: this.isCreator || (Boolean(hostId) && hostId === selfKey),
			isEditing: editingSet.has(selfKey),
			direct: true,
			hops: 0,
			rttMs: null,
		});

		if (this.presenceState) {
			const all = this.presenceState.getAll();
			for (const [userId, state] of Object.entries(all)) {
				if (!state || userId === this.selfUserId) continue;
				const peerId = this.userIdToPeerId.get(userId);
				const peerTel = peerId ? this.tracker.getPeerTelemetry(peerId) : undefined;
				let color =
					typeof state.color === "string" && /^#[0-9a-fA-F]{6}$/.test(state.color)
						? state.color
						: pickColor(userId, usedColors);
				// Guarantee distinct visual cursor color per online peer when possible
				if (usedColors.has(color.toLowerCase()) && usedColors.size < PARTICIPANT_COLORS.length) {
					color = pickColor(userId, usedColors);
				}
				usedColors.add(color.toLowerCase());
				const cursor =
					typeof state.cursor === "number" && Number.isFinite(state.cursor)
						? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(state.cursor)))
						: 0;
				const anchor =
					typeof state.anchor === "number" && Number.isFinite(state.anchor)
						? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(state.anchor)))
						: cursor;
				byUserId.set(userId, {
					userId,
					name: sanitizeDisplayName(state.name || "Friend"),
					color,
					file: typeof state.file === "string" ? normalizeRelativePath(state.file) : null,
					cursor,
					anchor,
					wsHash: typeof state.wsHash === "string" ? state.wsHash.slice(0, 8) : "",
					isSelf: false,
					isHost: Boolean(hostId) && hostId === userId,
					isEditing: editingSet.has(userId),
					direct: peerTel ? peerTel.direct : true,
					hops: peerTel ? peerTel.hops : 1,
					rttMs: peerTel ? peerTel.rttMs : null,
				});
			}
		}

		const list = Array.from(byUserId.values());
		list.sort((a, b) => {
			if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
			if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
			if (a.isEditing !== b.isEditing) return a.isEditing ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
		return list;
	}

	getSnapshot(): SessionSnapshot {
		const telemetry = this.tracker.getSnapshot(this.isOffline);
		const editingSet = new Set(telemetry.activeEditors);
		const reconnectInSec =
			this.reconnectAt !== null
				? Math.max(0, Math.ceil((this.reconnectAt - Date.now()) / 1000))
				: null;

		return {
			code: this.credentials.code,
			isCreator: this.isCreator,
			connectionState: this.connectionState,
			strategy: this.currentStrategy,
			relayOpenCount: this.relayOpenCount,
			relayTotalCount: this.relayTotalCount,
			peerCount: this.peerIds.size,
			maxUsers: MAX_ROOM_USERS,
			maxDirectPeers: this.maxDirectPeers,
			zeroStorage: this.zeroStorage,
			offlineCacheEnabled: this.offlineCacheEnabled,
			waitingTooLong: this.waitingTooLong,
			reconnectInSec,
			participants: this.getParticipants(editingSet),
			projectName: this.getProjectName(),
			readOnly: this.isReadOnlyMode(),
			roomLocked: this.isRoomLocked(),
			announcement: this.getAnnouncement(),
			focusBeacon: this.getFocusBeacon(),
			transferProgress: this.transferProgress ? { ...this.transferProgress } : null,
			workspaceFingerprint: this.getWorkspaceFingerprint(),
			files: this.getFileList(),
			notice: this.notice,
			telemetry,
		};
	}

	private emitSnapshot(): void {
		if (this.destroyed) return;
		this.onSnapshot(this.getSnapshot());
	}

	private teardownRoom(): void {
		this.transportGen++;
		this.clearWaitingTimer();
		if (this.relayStallTimer !== null) {
			clearTimeout(this.relayStallTimer);
			this.relayStallTimer = null;
		}
		this.relayOpenCount = 0;
		this.relayTotalCount = 0;
		if (this.fallbackTimer !== null) {
			clearTimeout(this.fallbackTimer);
			this.fallbackTimer = null;
		}
		if (this.presenceTimer !== null) {
			clearTimeout(this.presenceTimer);
			this.presenceTimer = null;
		}
		if (this.syncJitterTimer !== null) {
			clearTimeout(this.syncJitterTimer);
			this.syncJitterTimer = null;
		}
		for (const timer of this.peerSyncTimers) {
			clearTimeout(timer);
		}
		this.peerSyncTimers.clear();
		this.rateLimiter.clear();
		this.chunkReassembler.clear();
		this.transferProgress = null;

		for (const unsub of this.roomUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.roomUnsubs = [];

		const room = this.room;
		this.room = null;
		this.yjsAction = null;
		this.presenceState = null;
		this.peerIds.clear();
		this.userIdToPeerId.clear();
		this.tracker.resetRoomPeers();

		if (room) {
			try {
				void room.leave().catch(() => {});
			} catch {
				// ignore
			}
		}
	}

	async destroy(): Promise<void> {
		if (this.destroyed) return;
		this.destroyed = true;

		this.clearReconnectTimers();
		if (this.telemetryTimer !== null) {
			clearInterval(this.telemetryTimer);
			this.telemetryTimer = null;
		}
		if (this.snapshotDirtyTimer !== null) {
			clearTimeout(this.snapshotDirtyTimer);
			this.snapshotDirtyTimer = null;
		}
		if (this.fileListTimer !== null) {
			clearTimeout(this.fileListTimer);
			this.fileListTimer = null;
		}

		this.teardownRoom();

		for (const entry of this.fileTextObservers.values()) {
			try {
				entry.text.unobserve(entry.fn);
			} catch {
				// ignore
			}
		}
		this.fileTextObservers.clear();
		this.fileHashCache.clear();
		this.cachedFingerprint = null;

		this.files.unobserve(this.filesObserveHandler);
		this.meta.unobserve(this.metaObserveHandler);
		this.doc.off("update", this.docUpdateHandler);

		const persistence = this.persistence;
		this.persistence = null;
		if (persistence) {
			try {
				await persistence.destroy().catch(() => {});
			} catch {
				// ignore
			}
		}

		try {
			this.doc.destroy();
		} catch {
			// ignore
		}
	}
}
