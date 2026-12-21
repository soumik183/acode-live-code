import "./collab/polyfills";
import plugin from "../plugin.json";
import {
	generateInviteCredentials,
	parseInviteCode,
	type RoomCredentials,
} from "./collab/invite";
import {
	buildAdvisoryHint,
	createSkipCounts,
	decodeShareableBytes,
	deduplicatePath,
	formatShareSummary,
	GitIgnoreMatcher,
	isBinaryExtension,
	isIgnoredDirectoryName,
	isSensitiveFileName,
	MAX_SKIPPED_SAMPLES,
	normalizeRelativePath,
	recordSkip,
	sanitizeDisplayName,
	sanitizeTabBasename,
	validateTextContent,
	type ShareReport,
	type SkipCounts,
	type SkipReason,
	type SkippedSample,
} from "./collab/smartFiles";
import {
	checkPlatformCapabilities,
	parseCustomTurnConfig,
	RoomSession,
	type ParticipantInfo,
	type SessionNotice,
	type SessionSnapshot,
	type SignalingMode,
} from "./collab/session";
import {
	CodeMirrorYBinding,
	loadCodeMirrorModules,
	type CmEditorView,
} from "./collab/binding";
import { LiveShareSidebar, type SidebarViewModel } from "./ui/sidebar";
import {
	getWorkspaceRecord,
	isInstallPromptDismissed,
	loadStore,
	markInstallPromptDismissed,
	safeAsync,
	safeCall,
	saveStore,
	upsertWorkspaceRecord,
	type LiveCodeStore,
	type LocalWorkspaceRecord,
} from "./collab/localStore";
import {
	compareWorkspaceMatch,
	computeWorkspaceFingerprint,
	diffWorkspaces,
	hashFileContent,
	hasWriteWork,
	parentDirOf,
	sanitizeFolderName,
	type FolderMatchResult,
} from "./collab/workspaceSync";

const SIDEBAR_APP_ID = "com-live-code";
const ICON_NAME = "com-live-code-icon";
const VALID_MODES = new Set<SignalingMode>(["auto", "nostr", "torrent", "mqtt"]);
const VALID_DIRECT_PEERS = new Set([4, 6, 8, 12]);

function normalizeUri(uri: string | undefined | null): string {
	if (!uri) return "";
	return uri.replace(/\/+$/, "");
}

function basenameFromPath(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
	const clamped = Math.max(0, Math.min(offset, text.length));
	let line = 1;
	let lastBreak = -1;
	for (let i = 0; i < clamped; i++) {
		if (text.charCodeAt(i) === 10) {
			line++;
			lastBreak = i;
		}
	}
	return { line, col: clamped - lastBreak };
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function runPool<T>(
	items: T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<void>,
	shouldStop?: () => boolean,
): Promise<void> {
	if (items.length === 0) return;
	const limit = Math.max(1, Math.min(concurrency, items.length));
	let next = 0;
	const runners: Promise<void>[] = [];
	for (let w = 0; w < limit; w++) {
		runners.push(
			(async () => {
				while (next < items.length) {
					if (shouldStop?.()) break;
					const idx = next++;
					await worker(items[idx], idx);
				}
			})(),
		);
	}
	await Promise.all(runners);
}

async function retryOnce<T>(fn: () => Promise<T>, delayMs = 80): Promise<T> {
	try {
		return await fn();
	} catch {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		return await fn();
	}
}

function getEditorFileCtor(): typeof Acode.EditorFile | null {
	try {
		const ctor = acode.require("editorfile") as typeof Acode.EditorFile | undefined;
		return typeof ctor === "function" ? ctor : null;
	} catch {
		return null;
	}
}

function getFs(): Acode.FS | null {
	try {
		const fs = acode.require("fs") as Acode.FS | undefined;
		return typeof fs === "function" ? fs : null;
	} catch {
		return null;
	}
}

function getFileBrowser(): FileBrowser | null {
	try {
		const fb = acode.require("fileBrowser") as FileBrowser | undefined;
		return typeof fb === "function" ? fb : null;
	} catch {
		return null;
	}
}

function getOpenFolder(): Acode.OpenFolder | null {
	try {
		const of = acode.require("openFolder") as Acode.OpenFolder | undefined;
		return typeof of === "function" ? of : null;
	} catch {
		return null;
	}
}

function getAddedFolders(): Acode.Folder[] {
	try {
		const list = acode.require("addedFolder") as Acode.AddedFolder | undefined;
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

function recordSkipSample(
	counts: SkipCounts,
	samples: SkippedSample[],
	path: string,
	reason: SkipReason,
): void {
	recordSkip(counts, reason);
	if (samples.length < MAX_SKIPPED_SAMPLES) {
		samples.push({ path, reason });
	}
}

function showToast(message: string): void {
	try {
		const toastFn = acode.require("toast") as Acode.Toast | undefined;
		toastFn?.(message, 2500);
	} catch {
		// ignore
	}
}

class LiveSharePlugin {
	baseUrl = "";

	private settings: LiveCodeStore = loadStore();
	private sidebar: LiveShareSidebar | null = null;
	private binding: CodeMirrorYBinding | null = null;
	private session: RoomSession | null = null;
	private lastSnapshot: SessionSnapshot | null = null;
	private sessionGen = 0;

	private unsupportedReason: string | null = null;
	private idleNotice: SessionNotice | null = null;
	private busy = false;
	private busyMessage: string | null = null;
	private shareCancelRequested = false;
	private lastShareReport: ShareReport | null = null;
	private activeFilePath: string | null = null;
	private sessionDismissedInstall = false;
	private linkedWorkspace: LocalWorkspaceRecord | null = null;
	private lastWsHashBroadcast = "";
	private followHost = false;
	private lastFollowedHostFile: string | null = null;
	private lastFollowedHostCursor = -1;
	private lastCursorColor = "#3b82f6";
	private lastReadOnlyApplied = false;
	private lockedKickHandled = false;

	// Host/guest file mappings for the active room
	private fileIdToPath = new Map<string, string>();
	private pathToUrl = new Map<string, string>();
	private uriToPath = new Map<string, string>();
	private virtualPrefix = "";

	private syncActiveTimer: ReturnType<typeof setTimeout> | null = null;
	private attachRetryTimer: ReturnType<typeof setTimeout> | null = null;
	private attachRetryAttempts = 0;
	private followTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly onEditorEvent = () => {
		this.scheduleActiveFileSync();
	};
	private readonly onOnline = () => {
		this.session?.setOffline(false);
	};
	private readonly onOffline = () => {
		this.session?.setOffline(true);
	};
	private readonly onVisibilityChange = () => {
		if (document.visibilityState === "visible") {
			this.session?.resume();
		}
	};

	async init(
		_page: Acode.WCPage,
		_cacheFile: Acode.FileSystem,
		_cacheFileUrl: string,
	): Promise<void> {
		this.settings = loadStore();
		this.unsupportedReason = this.detectUnsupportedReason();

		if (!this.unsupportedReason) {
			const cmMods = loadCodeMirrorModules();
			if (cmMods) {
				this.binding = new CodeMirrorYBinding(cmMods.state, cmMods.view);
			} else {
				this.unsupportedReason =
					"CodeMirror 6 modules are unavailable in this Acode build. Live Share requires modern Acode (CodeMirror 6).";
			}
		}

		// Register custom icon (preserve navy + white + electric blue palette)
		let iconId = "share";
		try {
			acode.addIcon(ICON_NAME, `${this.baseUrl}icon.png`, { monochrome: false });
			iconId = ICON_NAME;
		} catch {
			iconId = "share";
		}

		const sidebarApps = acode.require("sidebarApps") as Acode.SidebarApps | undefined;
		if (sidebarApps) {
			sidebarApps.add(
				iconId,
				SIDEBAR_APP_ID,
				"Live Code",
				(container) => this.mountSidebar(container),
				false,
				() => this.refreshSidebar(),
			);
		}

		this.bindGlobalListeners();
	}

	private detectUnsupportedReason(): string | null {
		if (typeof editorManager === "undefined" || !editorManager.isCodeMirror) {
			return "This Acode build uses the legacy editor. Live Share requires modern Acode with CodeMirror 6.";
		}
		return checkPlatformCapabilities();
	}

	private bindGlobalListeners(): void {
		const events: Acode.EditorEvent[] = [
			"switch-file",
			"file-loaded",
			"file-content-changed",
			"update",
			"remove-file",
		];
		for (const ev of events) {
			try {
				editorManager.on(ev, this.onEditorEvent);
			} catch {
				// ignore
			}
		}
		window.addEventListener("online", this.onOnline);
		window.addEventListener("offline", this.onOffline);
		document.addEventListener("visibilitychange", this.onVisibilityChange);
	}

	private unbindGlobalListeners(): void {
		const events: Acode.EditorEvent[] = [
			"switch-file",
			"file-loaded",
			"file-content-changed",
			"update",
			"remove-file",
		];
		for (const ev of events) {
			try {
				editorManager.off(ev, this.onEditorEvent);
			} catch {
				// ignore
			}
		}
		window.removeEventListener("online", this.onOnline);
		window.removeEventListener("offline", this.onOffline);
		document.removeEventListener("visibilitychange", this.onVisibilityChange);
	}

	private mountSidebar(container: HTMLElement): void {
		this.sidebar?.destroy();
		this.sidebar = new LiveShareSidebar(container, {
			onDisplayNameChange: (name) => this.handleDisplayNameChange(name),
			onSignalingModeChange: (mode) => this.handleSignalingModeChange(mode),
			onZeroStorageChange: (enabled) => this.handleZeroStorageChange(enabled),
			onRememberLastRoomChange: (enabled) => this.handleRememberLastRoomChange(enabled),
			onMaxDirectPeersChange: (count) => this.handleMaxDirectPeersChange(count),
			onCustomTurnUrlChange: (url) => {
				this.settings.customTurnUrl = url.trim().slice(0, 240);
				saveStore(this.settings);
			},
			onCursorColorChange: (color) => {
				this.lastCursorColor = color;
				this.session?.setCursorColor(color);
				this.refreshSidebar();
			},
			onFollowHostChange: (enabled) => {
				this.followHost = Boolean(enabled);
				this.lastFollowedHostFile = null;
				this.lastFollowedHostCursor = -1;
				if (this.followHost) this.maybeFollowHost();
				this.refreshSidebar();
			},
			onReadOnlyChange: (readOnly) => {
				this.session?.setReadOnlyMode(readOnly);
			},
			onRoomLockedChange: (locked) => {
				this.session?.setRoomLocked(locked);
			},
			onAnnouncementChange: (text) => {
				this.session?.setAnnouncement(text);
			},
			onBringAllHere: () => {
				const session = this.session;
				if (!session || !this.activeFilePath) return;
				const head = editorManager.editor?.state?.selection?.main?.head ?? 0;
				session.broadcastFocusHere(this.activeFilePath, head);
				showToast("Pinged everyone to your file");
			},
			onJumpToBeacon: () => {
				const beacon = this.lastSnapshot?.focusBeacon;
				if (!beacon) return;
				this.handleFollowParticipant({
					userId: "host-beacon",
					name: beacon.by,
					color: "#3b82f6",
					file: beacon.file,
					cursor: beacon.cursor,
					anchor: beacon.cursor,
					wsHash: "",
					isSelf: false,
					isHost: true,
					isEditing: false,
					direct: true,
					hops: 1,
					rttMs: null,
				});
			},
			onCreateRoom: () => this.handleCreateRoom(),
			onJoinRoom: (code) => this.handleJoinRoom(code),
			onRejoinLast: () => this.handleRejoinLast(),
			onForgetLast: () => this.handleForgetLast(),
			onRetry: () => this.session?.retry(),
			onSwitchRelay: () => this.session?.switchStrategy(),
			onForceResync: () => this.session?.forceResync(),
			onCopyDiagnostics: async () =>
				this.session?.getDiagnosticsReport() ??
				"Acode Live Share Diagnostics: no active room.",
			onClearLogs: () => this.session?.clearLogs(),
			onDismissNotice: () => {
				if (this.session) {
					this.session.dismissNotice();
				} else {
					this.idleNotice = null;
					this.refreshSidebar();
				}
			},
			onShareOpenFiles: () => void this.handleShareOpenFiles(),
			onShareProject: () => void this.handleShareProject(),
			onShareFolder: () => void this.handleShareFolder(),
			onShareFile: () => void this.handleShareSingleFile(),
			onCancelShare: () => {
				this.shareCancelRequested = true;
			},
			onDismissShareReport: () => {
				this.lastShareReport = null;
				this.refreshSidebar();
			},
			onRemoveFile: (path) => void this.handleRemoveFile(path),
			onRemoveFolder: (folderPath) => void this.handleRemoveFolder(folderPath),
			onInstallProject: () => void this.handleInstallProjectToFolder(),
			onLinkFolder: () => void this.handleLinkExistingFolder(),
			onDismissInstallPrompt: () => this.handleDismissInstallPrompt(),
			onSaveToDevice: () => void this.handleSaveToDevice(),
			onOpenFile: (path) => this.openSharedFile(path),
			onFollowParticipant: (p) => this.handleFollowParticipant(p),
			onLeaveRoom: () => void this.leaveRoom(),
		});
		this.refreshSidebar();
	}

	private computeFolderMatchState(): {
		match: FolderMatchResult;
		showInstallPrompt: boolean;
		linkedFolderName: string | null;
	} {
		const session = this.session;
		if (!session || !this.lastSnapshot) {
			return {
				match: {
					status: "not-linked",
					overlapRatio: 0,
					summary: "No local folder linked yet",
				},
				showInstallPrompt: false,
				linkedFolderName: null,
			};
		}

		const remoteFp = this.lastSnapshot.workspaceFingerprint;
		const remoteHashes = session.getFileHashes();

		if (this.linkedWorkspace) {
			const diff = diffWorkspaces(this.linkedWorkspace.fileHashes, remoteHashes);
			const match = compareWorkspaceMatch(
				{
					structureHash: this.linkedWorkspace.lastStructureHash,
					contentHash: this.linkedWorkspace.lastContentHash,
				},
				remoteFp,
				diff,
			);
			return {
				match,
				showInstallPrompt: false,
				linkedFolderName: this.linkedWorkspace.folderName,
			};
		}

		// Host who hasn't saved a workspace record yet still has mapped files
		if (session.isCreator && this.pathToUrl.size > 0) {
			return {
				match: {
					status: "matched",
					overlapRatio: 1,
					summary: `Host workspace (${this.pathToUrl.size} local file${this.pathToUrl.size === 1 ? "" : "s"})`,
				},
				showInstallPrompt: false,
				linkedFolderName: this.lastSnapshot.projectName || "Host files",
			};
		}

		const alreadyDismissed =
			this.sessionDismissedInstall ||
			(!this.settings.zeroStorage &&
				isInstallPromptDismissed(this.settings, session.credentials.roomId));

		const showInstallPrompt =
			!session.isCreator &&
			remoteFp.fileCount > 0 &&
			!alreadyDismissed;

		return {
			match: {
				status: "not-linked",
				overlapRatio: 0,
				summary: "Virtual mode — install to save locally",
			},
			showInstallPrompt,
			linkedFolderName: null,
		};
	}

	private computeModifiedPaths(): Set<string> {
		const out = new Set<string>();
		if (!this.session || !this.linkedWorkspace) return out;
		const localHashes = this.linkedWorkspace.fileHashes;
		const remoteHashes = this.session.getFileHashes();
		const diff = diffWorkspaces(localHashes, remoteHashes);
		for (const p of diff.added) out.add(p);
		for (const p of diff.modified) out.add(p);
		return out;
	}

	private refreshSidebar(): void {
		if (!this.sidebar) return;
		const folderState = this.computeFolderMatchState();
		const vm: SidebarViewModel = {
			unsupportedReason: this.unsupportedReason,
			displayName: this.settings.displayName,
			signalingMode: this.settings.signalingMode,
			zeroStorage: this.settings.zeroStorage,
			rememberLastRoom: this.settings.rememberLastRoom,
			maxDirectPeers: this.settings.maxDirectPeers,
			customTurnUrl: this.settings.customTurnUrl,
			lastCode: this.settings.lastCode,
			busy: this.busy,
			busyMessage: this.busyMessage,
			hasProjectFolder: getAddedFolders().length > 0,
			lastShareReport: this.lastShareReport,
			activeFilePath: this.activeFilePath,
			modifiedPaths: this.computeModifiedPaths(),
			canSaveToDevice: Boolean(
				(this.session?.isCreator && this.pathToUrl.size > 0) ||
					this.linkedWorkspace !== null,
			),
			linkedFolderName: folderState.linkedFolderName,
			folderMatch: folderState.match,
			showInstallPrompt: folderState.showInstallPrompt,
			followHost: this.followHost,
			cursorColor:
				this.lastSnapshot?.participants.find((p) => p.isSelf)?.color ??
				this.lastCursorColor,
			idleNotice: this.idleNotice,
			session: this.lastSnapshot,
		};
		this.sidebar.render(vm);
	}

	private handleDisplayNameChange(raw: string): void {
		const clean = sanitizeDisplayName(raw);
		if (clean === this.settings.displayName) return;
		this.settings.displayName = clean;
		saveStore(this.settings);
		this.session?.setDisplayName(clean);
	}

	private handleSignalingModeChange(mode: SignalingMode): void {
		if (!VALID_MODES.has(mode)) return;
		this.settings.signalingMode = mode;
		saveStore(this.settings);
	}

	private handleZeroStorageChange(enabled: boolean): void {
		this.settings.zeroStorage = Boolean(enabled);
		if (this.settings.zeroStorage) {
			this.settings.rememberLastRoom = false;
			this.settings.lastCode = null;
			this.settings.workspaces = {};
			this.settings.dismissedInstallRoomIds = [];
		}
		saveStore(this.settings);
		this.refreshSidebar();
	}

	private handleRememberLastRoomChange(enabled: boolean): void {
		this.settings.rememberLastRoom = !this.settings.zeroStorage && Boolean(enabled);
		if (!this.settings.rememberLastRoom) {
			this.settings.lastCode = null;
		}
		saveStore(this.settings);
		this.refreshSidebar();
	}

	private handleMaxDirectPeersChange(count: number): void {
		if (!VALID_DIRECT_PEERS.has(count)) return;
		this.settings.maxDirectPeers = count;
		saveStore(this.settings);
	}

	private handleCreateRoom(): void {
		if (this.unsupportedReason || this.session) return;
		let credentials: RoomCredentials;
		try {
			credentials = generateInviteCredentials();
		} catch (err) {
			this.idleNotice = {
				id: "crypto-err",
				level: "error",
				message: err instanceof Error ? err.message : "Could not generate invite code.",
			};
			this.refreshSidebar();
			return;
		}
		this.startRoom(credentials, true);
	}

	private handleJoinRoom(rawCode: string): void {
		if (this.unsupportedReason || this.session) return;
		const parsed = parseInviteCode(rawCode);
		if (!parsed.ok) {
			this.idleNotice = {
				id: "bad-code",
				level: "error",
				message: parsed.error,
			};
			this.refreshSidebar();
			return;
		}
		this.startRoom(parsed.credentials, false);
	}

	private handleRejoinLast(): void {
		if (!this.settings.lastCode || this.session) return;
		const parsed = parseInviteCode(this.settings.lastCode);
		if (!parsed.ok) {
			this.settings.lastCode = null;
			saveStore(this.settings);
			this.refreshSidebar();
			return;
		}
		this.startRoom(parsed.credentials, false);
	}

	private handleForgetLast(): void {
		this.settings.lastCode = null;
		saveStore(this.settings);
		this.refreshSidebar();
	}

	private handleDismissInstallPrompt(): void {
		this.sessionDismissedInstall = true;
		if (this.session && !this.settings.zeroStorage) {
			markInstallPromptDismissed(this.settings, this.session.credentials.roomId);
		}
		this.refreshSidebar();
	}

	private startRoom(credentials: RoomCredentials, isCreator: boolean): void {
		this.idleNotice = null;
		this.busy = false;
		this.busyMessage = null;
		this.sessionDismissedInstall = false;
		this.lastWsHashBroadcast = "";
		this.clearRoomMappings();

		// Restore previously installed/linked folder metadata for this room (if any)
		this.linkedWorkspace = this.settings.zeroStorage
			? null
			: getWorkspaceRecord(this.settings, credentials.roomId);

		const gen = ++this.sessionGen;
		this.virtualPrefix = `als:${credentials.roomId.slice(0, 14)}:`;
		if (!this.settings.zeroStorage && this.settings.rememberLastRoom) {
			this.settings.lastCode = credentials.code;
			saveStore(this.settings);
		}

		try {
			const turnConfig = parseCustomTurnConfig(this.settings.customTurnUrl);
			const session = new RoomSession({
				credentials,
				isCreator,
				displayName: this.settings.displayName,
				signalingMode: this.settings.signalingMode,
				zeroStorage: this.settings.zeroStorage,
				maxDirectPeers: this.settings.maxDirectPeers,
				turnConfig: turnConfig.length > 0 ? turnConfig : undefined,
				onSnapshot: (snapshot) => {
					if (gen !== this.sessionGen) return;
					this.lastSnapshot = snapshot;
					// Advisory room lock: warn newly joined guests if host locked the room
					if (
						!isCreator &&
						snapshot.roomLocked &&
						!this.lockedKickHandled &&
						snapshot.files.length === 0 &&
						!this.activeFilePath
					) {
						this.lockedKickHandled = true;
						this.idleNotice = {
							id: "room-locked",
							level: "warn",
							message: "This room is locked by the host.",
						};
						void this.leaveRoom();
						return;
					}
					// Broadcast short workspace hash via microtask (never re-entrant, never TDZ)
					const hashToShare = this.linkedWorkspace
						? this.linkedWorkspace.lastContentHash.slice(0, 8)
						: isCreator
							? snapshot.workspaceFingerprint.shortHash
							: "";
					if (hashToShare && hashToShare !== this.lastWsHashBroadcast) {
						this.lastWsHashBroadcast = hashToShare;
						queueMicrotask(() => {
							if (gen === this.sessionGen && this.session) {
								this.session.updatePresence({ wsHash: hashToShare });
							}
						});
					}
					this.syncRemoteCursors(snapshot);
					this.applyAdvisoryReadOnly(snapshot);
					if (this.followHost && !isCreator) {
						this.maybeFollowHost();
					}
					this.refreshSidebar();
				},
				onFileListChange: () => {
					if (gen !== this.sessionGen) return;
					this.scheduleActiveFileSync();
				},
			});

			this.session = session;
			this.lastSnapshot = session.getSnapshot();
			this.refreshSidebar();
			this.scheduleActiveFileSync();
		} catch (err) {
			this.session = null;
			this.lastSnapshot = null;
			this.idleNotice = {
				id: "start-room-error",
				level: "error",
				message: `Could not start room: ${err instanceof Error ? err.message : "unknown error"}`,
			};
			this.refreshSidebar();
		}
	}

	private async leaveRoom(): Promise<void> {
		this.sessionGen++;
		this.clearTimers();
		this.binding?.detach();
		this.clearRoomMappings();

		this.activeFilePath = null;
		this.busy = false;
		this.busyMessage = null;
		this.shareCancelRequested = false;
		this.lastShareReport = null;
		this.linkedWorkspace = null;
		this.sessionDismissedInstall = false;
		this.lastWsHashBroadcast = "";
		this.followHost = false;
		this.lastFollowedHostFile = null;
		this.lastFollowedHostCursor = -1;
		this.lockedKickHandled = false;
		this.lastReadOnlyApplied = false;

		const session = this.session;
		this.session = null;
		this.lastSnapshot = null;
		this.refreshSidebar();

		if (session) {
			try {
				await session.destroy();
			} catch {
				// ignore
			}
		}
	}

	private clearRoomMappings(): void {
		this.fileIdToPath.clear();
		this.pathToUrl.clear();
		this.uriToPath.clear();
		this.virtualPrefix = "";
	}

	private clearTimers(): void {
		if (this.syncActiveTimer !== null) {
			clearTimeout(this.syncActiveTimer);
			this.syncActiveTimer = null;
		}
		if (this.attachRetryTimer !== null) {
			clearTimeout(this.attachRetryTimer);
			this.attachRetryTimer = null;
		}
		if (this.followTimer !== null) {
			clearTimeout(this.followTimer);
			this.followTimer = null;
		}
		this.attachRetryAttempts = 0;
	}

	private resolvePathForFile(file: Acode.EditorFile | null): string | null {
		if (!file || !this.session) return null;

		// Virtual tab opened by Live Share
		if (this.virtualPrefix && file.id.startsWith(this.virtualPrefix)) {
			const rel = file.id.slice(this.virtualPrefix.length);
			return this.session.getFileText(rel) ? rel : null;
		}

		// Direct tab mapping (host open tabs)
		const mapped = this.fileIdToPath.get(file.id);
		if (mapped && this.session.getFileText(mapped)) {
			return mapped;
		}

		// URI mapping (host folder files)
		const uri = normalizeUri(file.uri);
		if (uri) {
			const byUri = this.uriToPath.get(uri);
			if (byUri && this.session.getFileText(byUri)) {
				this.fileIdToPath.set(file.id, byUri);
				return byUri;
			}
		}

		return null;
	}

	private scheduleActiveFileSync(): void {
		if (this.syncActiveTimer !== null) {
			clearTimeout(this.syncActiveTimer);
		}
		this.syncActiveTimer = setTimeout(() => {
			this.syncActiveTimer = null;
			this.syncActiveFileBinding();
		}, 60);
	}

	private syncRemoteCursors(snapshot: SessionSnapshot): void {
		const binding = this.binding;
		const activePath = this.activeFilePath;
		if (!binding || !activePath) return;
		const remotes = snapshot.participants
			.filter((p) => !p.isSelf && p.file === activePath)
			.map((p) => ({
				userId: p.userId,
				name: p.name,
				color: p.color,
				head: p.cursor,
				anchor: p.anchor,
			}));
		binding.setRemoteCursors(remotes);
	}

	private applyAdvisoryReadOnly(snapshot: SessionSnapshot): void {
		if (!this.session || !this.binding) return;
		const shouldLock = !snapshot.isCreator && snapshot.readOnly;
		this.binding.setReadOnly(shouldLock);
		if (shouldLock !== this.lastReadOnlyApplied) {
			this.lastReadOnlyApplied = shouldLock;
			const active = editorManager.activeFile;
			if (active && this.activeFilePath && typeof active.setReadOnly === "function") {
				safeCall(() => active.setReadOnly(shouldLock), undefined, "setReadOnly");
			}
		}
	}

	private maybeFollowHost(): void {
		if (!this.session || this.session.isCreator || !this.lastSnapshot) return;
		const host = this.lastSnapshot.participants.find((p) => p.isHost && !p.isSelf);
		if (!host?.file) return;
		if (host.file !== this.lastFollowedHostFile && host.file !== this.activeFilePath) {
			this.lastFollowedHostFile = host.file;
			this.lastFollowedHostCursor = host.cursor;
			this.handleFollowParticipant(host);
			return;
		}
		// Smooth viewport tracking when host moves cursor inside the same file
		if (
			host.file === this.activeFilePath &&
			Math.abs(host.cursor - this.lastFollowedHostCursor) >= 40
		) {
			this.lastFollowedHostCursor = host.cursor;
			this.binding?.revealOffset(host.cursor);
		}
	}

	private syncActiveFileBinding(): void {
		if (this.attachRetryTimer !== null) {
			clearTimeout(this.attachRetryTimer);
			this.attachRetryTimer = null;
		}

		const session = this.session;
		const binding = this.binding;
		if (!session || !binding) {
			binding?.detach();
			this.activeFilePath = null;
			return;
		}

		const activeFile = editorManager.activeFile;
		const path = this.resolvePathForFile(activeFile);
		if (!activeFile || !path) {
			binding.detach();
			if (this.activeFilePath !== null) {
				this.activeFilePath = null;
				session.updatePresence({ file: null, cursor: 0 });
				this.refreshSidebar();
			}
			return;
		}

		// Wait while a local file is still loading from disk (retry up to ~4s)
		if (activeFile.loading || !activeFile.loaded) {
			if (this.attachRetryAttempts < 20) {
				this.attachRetryAttempts++;
				this.attachRetryTimer = setTimeout(() => {
					this.attachRetryTimer = null;
					this.syncActiveFileBinding();
				}, 200);
			}
			return;
		}

		this.attachRetryAttempts = 0;

		const yText = session.getFileText(path);
		if (!yText) {
			binding.detach();
			this.activeFilePath = null;
			session.updatePresence({ file: null, cursor: 0 });
			this.refreshSidebar();
			return;
		}

		const view = editorManager.editor as unknown as CmEditorView | undefined;
		if (!view || !view.state?.doc || typeof view.dispatch !== "function") {
			return;
		}

		const pathChanged = this.activeFilePath !== path;
		this.activeFilePath = path;

		const shouldLock = !session.isCreator && session.isReadOnlyMode();
		binding.attach({
			view,
			doc: session.doc,
			yText,
			path,
			readOnly: shouldLock,
			onCursor: (head, anchor) => {
				if (this.session === session && this.activeFilePath === path) {
					session.updatePresence({ file: path, cursor: head, anchor });
				}
			},
			onRemoteEdit: () => {
				const current = editorManager.activeFile;
				if (current && current.id === activeFile.id) {
					try {
						current.isUnsaved = true;
						current.markChanged = true;
					} catch {
						// ignore
					}
				}
			},
		});

		if (typeof activeFile.setReadOnly === "function") {
			safeCall(() => activeFile.setReadOnly(shouldLock), undefined, "setReadOnly");
		}
		this.lastReadOnlyApplied = shouldLock;

		if (this.lastSnapshot) {
			this.syncRemoteCursors(this.lastSnapshot);
		}

		if (pathChanged) {
			const main = view.state.selection?.main;
			session.updatePresence({
				file: path,
				cursor: main?.head ?? 0,
				anchor: main?.anchor ?? main?.head ?? 0,
			});
			this.refreshSidebar();
		}
	}

	private openSharedFile(path: string): void {
		const session = this.session;
		if (!session) return;
		const safePath = normalizeRelativePath(path);
		if (!safePath) {
			showToast("Ignored unsafe file path.");
			return;
		}
		const yText = session.getFileText(safePath);
		if (!yText) {
			showToast("File is no longer in this room.");
			return;
		}
		path = safePath;

		const basename = basenameFromPath(path);

		// 1. Check already-open tabs matching this path or virtual id
		const virtualId = `${this.virtualPrefix}${path}`;
		const existingByVirtual = editorManager.getFile(virtualId, "id");
		if (existingByVirtual) {
			existingByVirtual.makeActive();
			this.scheduleActiveFileSync();
			return;
		}

		const localUrl = this.pathToUrl.get(path);
		for (const f of editorManager.files) {
			if (this.fileIdToPath.get(f.id) === path) {
				f.makeActive();
				this.scheduleActiveFileSync();
				return;
			}
			if (localUrl && normalizeUri(f.uri) === normalizeUri(localUrl)) {
				this.fileIdToPath.set(f.id, path);
				f.makeActive();
				this.scheduleActiveFileSync();
				return;
			}
		}

		const EditorFile = getEditorFileCtor();
		if (!EditorFile) {
			session.setCustomNotice("error", "Could not access Acode EditorFile API.");
			return;
		}

		try {
			if (session.isCreator && localUrl) {
				const file = new EditorFile(basename, {
					uri: localUrl,
					render: true,
				});
				this.fileIdToPath.set(file.id, path);
				this.uriToPath.set(normalizeUri(localUrl), path);
			} else {
				new EditorFile(basename, {
					id: virtualId,
					text: yText.toString(),
					isUnsaved: true,
					editable: true,
					render: true,
				});
			}
			this.attachRetryAttempts = 0;
			this.scheduleActiveFileSync();
		} catch (err) {
			session.setCustomNotice(
				"error",
				`Could not open ${path}: ${err instanceof Error ? err.message : "unknown error"}`,
			);
		}
	}

	private handleFollowParticipant(participant: ParticipantInfo): void {
		if (!participant.file || !this.session) return;
		const targetPath = participant.file;
		const targetCursor = participant.cursor;
		this.openSharedFile(targetPath);

		if (this.followTimer !== null) clearTimeout(this.followTimer);
		this.followTimer = setTimeout(() => {
			this.followTimer = null;
			const session = this.session;
			if (!session || this.activeFilePath !== targetPath) return;
			const yText = session.getFileText(targetPath);
			if (!yText) return;
			const { line, col } = offsetToLineCol(yText.toString(), targetCursor);
			try {
				editorManager.editor.gotoLine(line, Math.max(0, col - 1), false);
			} catch {
				// ignore
			}
			this.binding?.revealOffset(targetCursor);
		}, 250);
	}

	private getTabContent(file: Acode.EditorFile): string | null {
		try {
			if (
				editorManager.activeFile?.id === file.id &&
				editorManager.editor?.state?.doc
			) {
				return editorManager.editor.state.doc.toString();
			}
			if (file.session && typeof file.session.getValue === "function") {
				return file.session.getValue();
			}
			return null;
		} catch {
			return null;
		}
	}

	private async handleShareOpenFiles(): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator || this.busy) return;

		const gen = this.sessionGen;
		this.busy = true;
		this.busyMessage = "Reading open tabs…";
		this.refreshSidebar();

		try {
			const existingPaths = session.getExistingPaths();
			const usedPaths = new Set<string>(existingPaths);
			let totalBytes = session.getTotalSharedBytes();
			let sharedBytes = 0;
			let maxSingleBytes = 0;
			let alreadyShared = 0;
			const skipped = createSkipCounts();
			const samples: SkippedSample[] = [];
			const candidates: Array<{ path: string; content: string }> = [];

			for (const file of editorManager.files) {
				if (gen !== this.sessionGen) return;
				if (file.isPanePlaceholder || !file.loaded || file.loading) continue;
				if (this.virtualPrefix && file.id.startsWith(this.virtualPrefix)) continue;

				const rawName = sanitizeTabBasename(file.filename || file.name);
				if (isSensitiveFileName(rawName)) {
					recordSkipSample(skipped, samples, rawName, "secret");
					continue;
				}
				if (isBinaryExtension(rawName)) {
					recordSkipSample(skipped, samples, rawName, "binary");
					continue;
				}

				const alreadyMapped = this.fileIdToPath.get(file.id);
				if (alreadyMapped && existingPaths.has(alreadyMapped)) {
					alreadyShared++;
					continue;
				}

				const normalizedUri = normalizeUri(file.uri);
				if (normalizedUri && this.uriToPath.has(normalizedUri)) {
					const mappedPath = this.uriToPath.get(normalizedUri)!;
					if (existingPaths.has(mappedPath)) {
						this.fileIdToPath.set(file.id, mappedPath);
						alreadyShared++;
						continue;
					}
				}

				const content = this.getTabContent(file);
				if (content === null) {
					recordSkipSample(skipped, samples, rawName, "unreadable");
					continue;
				}

				const checked = validateTextContent(content);
				if (!checked.ok) {
					recordSkipSample(skipped, samples, rawName, checked.reason);
					continue;
				}

				const path = deduplicatePath(rawName, usedPaths);
				usedPaths.add(path);
				totalBytes += checked.byteLength;
				sharedBytes += checked.byteLength;
				if (checked.byteLength > maxSingleBytes) maxSingleBytes = checked.byteLength;

				candidates.push({ path, content: checked.text });
				this.fileIdToPath.set(file.id, path);
				if (file.uri) {
					this.pathToUrl.set(path, file.uri);
					this.uriToPath.set(normalizedUri, path);
				}
			}

			const added = await session.addSharedFilesBatched(candidates, {
				maxBatchFiles: 25,
				maxBatchBytes: 256 * 1024,
				delayMs: 10,
				onProgress: (done, total) => {
					if (gen === this.sessionGen) {
						this.busyMessage = `Uploading ${done}/${total}…`;
						this.refreshSidebar();
					}
				},
				shouldCancel: () => gen !== this.sessionGen || this.shareCancelRequested,
			});
			const summary = formatShareSummary(added.length, sharedBytes, skipped, alreadyShared);
			const hint = buildAdvisoryHint(totalBytes, maxSingleBytes, existingPaths.size + added.length);
			this.lastShareReport = {
				sourceLabel: "Open tabs",
				sharedCount: added.length,
				sharedBytes,
				alreadySharedCount: alreadyShared,
				skipped,
				samples,
				timestamp: Date.now(),
			};
			session.setCustomNotice(
				added.length > 0 ? "success" : "info",
				hint ? `${summary} · ${hint}` : summary,
			);
			this.scheduleActiveFileSync();
		} catch (err) {
			session.setCustomNotice(
				"error",
				`Failed sharing open tabs: ${err instanceof Error ? err.message : "unknown error"}`,
			);
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.refreshSidebar();
			}
		}
	}

	private async handleShareProject(): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator || this.busy) return;
		const folders = getAddedFolders();
		if (folders.length === 0) {
			await this.handleShareFolder();
			return;
		}
		if (folders.length === 1) {
			await this.walkAndShareFolder(folders[0].url, folders[0].title || "Project");
			return;
		}
		try {
			const picked = await acode.select(
				"Select project to share",
				folders.map((f, idx): [string, string] => [String(idx), f.title || f.url]),
			);
			const target = folders[Number(picked)];
			if (target?.url) {
				await this.walkAndShareFolder(target.url, target.title || "Project");
			}
		} catch {
			// cancelled
		}
	}

	private async handleShareFolder(): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator || this.busy) return;

		const fileBrowser = getFileBrowser();
		if (!fileBrowser) {
			session.setCustomNotice("error", "Acode file browser API is unavailable.");
			return;
		}

		let selected: SelectedFile;
		try {
			selected = await fileBrowser("folder", "Select folder to share");
		} catch {
			return; // User cancelled
		}
		if (!selected?.url || session !== this.session) return;
		await this.walkAndShareFolder(selected.url, selected.name || "Shared folder");
	}

	private async handleShareSingleFile(): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator || this.busy) return;
		const fileBrowser = getFileBrowser();
		const fs = getFs();
		if (!fileBrowser || !fs) {
			session.setCustomNotice("error", "Acode file browser API is unavailable.");
			return;
		}

		let selected: SelectedFile;
		try {
			selected = await fileBrowser("file", "Select file to share");
		} catch {
			return;
		}
		if (!selected?.url || session !== this.session) return;

		const rawName = sanitizeTabBasename(selected.name || "file.txt");
		const skipped = createSkipCounts();
		const samples: SkippedSample[] = [];

		if (isSensitiveFileName(rawName)) {
			recordSkipSample(skipped, samples, rawName, "secret");
			this.lastShareReport = {
				sourceLabel: rawName,
				sharedCount: 0,
				sharedBytes: 0,
				alreadySharedCount: 0,
				skipped,
				samples,
				timestamp: Date.now(),
			};
			session.setCustomNotice("warn", `Skipped secret file: ${rawName}`);
			return;
		}
		if (isBinaryExtension(rawName)) {
			recordSkipSample(skipped, samples, rawName, "binary");
			session.setCustomNotice("warn", `Skipped binary file: ${rawName}`);
			return;
		}

		const gen = this.sessionGen;
		this.busy = true;
		this.busyMessage = `Reading ${rawName}…`;
		this.refreshSidebar();

		try {
			const existingPaths = session.getExistingPaths();
			const normUrl = normalizeUri(selected.url);
			const existingMapped = this.uriToPath.get(normUrl);
			if (existingMapped && existingPaths.has(existingMapped)) {
				session.setCustomNotice("info", `${existingMapped} is already shared.`);
				return;
			}

			const rawBytes = await fs(selected.url).readFile();
			if (gen !== this.sessionGen) return;

			const decoded = decodeShareableBytes(rawBytes);
			if (!decoded.ok) {
				recordSkipSample(skipped, samples, rawName, decoded.reason);
				this.lastShareReport = {
					sourceLabel: rawName,
					sharedCount: 0,
					sharedBytes: 0,
					alreadySharedCount: 0,
					skipped,
					samples,
					timestamp: Date.now(),
				};
				session.setCustomNotice("warn", `Skipped ${rawName} (${decoded.reason}).`);
				return;
			}

			const path = deduplicatePath(rawName, existingPaths);
			this.pathToUrl.set(path, selected.url);
			this.uriToPath.set(normUrl, path);
			const added = session.addSharedFiles([{ path, content: decoded.text }]);
			const hint = buildAdvisoryHint(
				session.getTotalSharedBytes(),
				decoded.byteLength,
				existingPaths.size + added.length,
			);
			this.lastShareReport = {
				sourceLabel: rawName,
				sharedCount: added.length,
				sharedBytes: decoded.byteLength,
				alreadySharedCount: 0,
				skipped,
				samples,
				timestamp: Date.now(),
			};
			session.setCustomNotice("success", hint ? `Shared ${path} · ${hint}` : `Shared ${path}`);
			this.scheduleActiveFileSync();
		} catch (err) {
			if (gen === this.sessionGen) {
				session.setCustomNotice(
					"error",
					`Could not read ${rawName}: ${err instanceof Error ? err.message : "unknown error"}`,
				);
			}
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.refreshSidebar();
			}
		}
	}

	private async walkAndShareFolder(rootUrl: string, rootLabel: string): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator || this.busy) return;
		const fs = getFs();
		if (!fs) {
			session.setCustomNotice("error", "Filesystem API is unavailable.");
			return;
		}

		const gen = this.sessionGen;
		this.busy = true;
		this.shareCancelRequested = false;
		this.busyMessage = `Scanning ${rootLabel}…`;
		this.refreshSidebar();

		try {
			const existingPaths = session.getExistingPaths();
			const visitedDirs = new Set<string>();
			const gitignore = new GitIgnoreMatcher();
			let totalBytes = session.getTotalSharedBytes();
			let sharedBytes = 0;
			let maxSingleBytes = 0;
			let alreadyShared = 0;
			let scannedDirs = 0;
			const skipped = createSkipCounts();
			const samples: SkippedSample[] = [];
			const fileTargets: Array<{ relPath: string; url: string }> = [];
			const candidates: Array<{ path: string; content: string }> = [];

			const queue: Array<{ url: string; relDir: string; depth: number }> = [
				{ url: rootUrl, relDir: "", depth: 0 },
			];

			// Phase 1: fast directory walk (unlimited depth, loop-protected via visitedDirs)
			while (queue.length > 0 && !this.shareCancelRequested) {
				if (gen !== this.sessionGen) return;
				const current = queue.shift()!;
				const normDirUrl = normalizeUri(current.url);
				if (normDirUrl && visitedDirs.has(normDirUrl)) continue;
				if (normDirUrl) visitedDirs.add(normDirUrl);

				let entries: Acode.File[];
				try {
					entries = await retryOnce(() => fs(current.url).lsDir(), 60);
				} catch {
					recordSkipSample(skipped, samples, current.relDir || rootLabel, "unreadable");
					continue;
				}

				// Load .gitignore in this folder before filtering children
				const giEntry = entries.find(
					(e) => e.isFile && e.name.toLowerCase() === ".gitignore",
				);
				if (giEntry) {
					try {
						const giBytes = await fs(giEntry.url).readFile();
						const giDecoded = decodeShareableBytes(giBytes, 32 * 1024);
						if (giDecoded.ok) {
							gitignore.addFile(current.relDir, giDecoded.text);
						}
					} catch {
						// ignore unreadable .gitignore
					}
				}

				// Sort directories and files deterministically
				entries.sort((a, b) => a.name.localeCompare(b.name));

				for (const entry of entries) {
					if (gen !== this.sessionGen) return;
					if (this.shareCancelRequested) break;
					if (entry.isLink) continue;

					const rawRel = current.relDir
						? `${current.relDir}/${entry.name}`
						: entry.name;

					if (entry.isDirectory) {
						if (isIgnoredDirectoryName(entry.name)) {
							recordSkipSample(skipped, samples, `${rawRel}/`, "ignored-dir");
							continue;
						}
						if (gitignore.isIgnored(rawRel, true)) {
							recordSkipSample(skipped, samples, `${rawRel}/`, "gitignore");
							continue;
						}
						if (!normalizeRelativePath(rawRel)) {
							recordSkipSample(skipped, samples, rawRel, "invalid-path");
							continue;
						}
						queue.push({
							url: entry.url,
							relDir: rawRel,
							depth: current.depth + 1,
						});
						continue;
					}

					if (!entry.isFile) continue;

					const relPath = normalizeRelativePath(rawRel);
					if (!relPath) {
						recordSkipSample(skipped, samples, rawRel, "invalid-path");
						continue;
					}
					if (isSensitiveFileName(relPath)) {
						recordSkipSample(skipped, samples, relPath, "secret");
						continue;
					}
					if (gitignore.isIgnored(relPath, false)) {
						recordSkipSample(skipped, samples, relPath, "gitignore");
						continue;
					}
					if (isBinaryExtension(entry.name)) {
						recordSkipSample(skipped, samples, relPath, "binary");
						continue;
					}

					this.pathToUrl.set(relPath, entry.url);
					this.uriToPath.set(normalizeUri(entry.url), relPath);

					if (existingPaths.has(relPath)) {
						alreadyShared++;
						continue;
					}

					fileTargets.push({ relPath, url: entry.url });
				}

				scannedDirs++;
				if (scannedDirs % 5 === 0) {
					this.busyMessage = `Scanning ${rootLabel} (${fileTargets.length} files)…`;
					this.refreshSidebar();
					await yieldToEventLoop();
				}
			}

			if (gen !== this.sessionGen) return;

			// Phase 2: bounded parallel file reads (concurrency 4) with single retry & error isolation
			let readDone = 0;
			await runPool(
				fileTargets,
				4,
				async (target) => {
					if (gen !== this.sessionGen || this.shareCancelRequested) return;
					let rawBytes: ArrayBuffer;
					try {
						rawBytes = await retryOnce(() => fs(target.url).readFile(), 80);
					} catch {
						recordSkipSample(skipped, samples, target.relPath, "unreadable");
						readDone++;
						return;
					}

					const decoded = decodeShareableBytes(rawBytes);
					if (!decoded.ok) {
						recordSkipSample(skipped, samples, target.relPath, decoded.reason);
						readDone++;
						return;
					}

					existingPaths.add(target.relPath);
					totalBytes += decoded.byteLength;
					sharedBytes += decoded.byteLength;
					if (decoded.byteLength > maxSingleBytes) maxSingleBytes = decoded.byteLength;
					candidates.push({ path: target.relPath, content: decoded.text });

					readDone++;
					if (readDone % 8 === 0 || readDone === fileTargets.length) {
						this.busyMessage = `Reading ${readDone}/${fileTargets.length}…`;
						this.refreshSidebar();
					}
				},
				() => gen !== this.sessionGen || this.shareCancelRequested,
			);

			if (gen !== this.sessionGen) return;

			if (candidates.length > 0 && !session.getProjectName()) {
				session.setProjectName(sanitizeTabBasename(rootLabel));
			}

			this.busyMessage = `Uploading 0/${candidates.length}…`;
			this.refreshSidebar();

			const added = await session.addSharedFilesBatched(candidates, {
				maxBatchFiles: 25,
				maxBatchBytes: 256 * 1024,
				delayMs: 10,
				onProgress: (done, total) => {
					if (gen === this.sessionGen) {
						this.busyMessage = `Uploading ${done}/${total}…`;
						this.refreshSidebar();
					}
				},
				shouldCancel: () => gen !== this.sessionGen || this.shareCancelRequested,
			});

			// Save host workspace record so Live Code recognizes this exact folder on rejoin
			if (!this.settings.zeroStorage) {
				const fp = session.getWorkspaceFingerprint();
				const fileHashesObj: Record<string, string> = {};
				for (const [k, v] of session.getFileHashes()) {
					fileHashesObj[k] = v;
				}
				const record: LocalWorkspaceRecord = {
					roomId: session.credentials.roomId,
					folderUrl: rootUrl,
					folderName: sanitizeFolderName(rootLabel, "project"),
					projectName: session.getProjectName() ?? sanitizeFolderName(rootLabel, "project"),
					lastStructureHash: fp.structureHash,
					lastContentHash: fp.contentHash,
					fileHashes: fileHashesObj,
					fileCount: fp.fileCount,
					installedAt: Date.now(),
					lastSyncedAt: Date.now(),
				};
				this.linkedWorkspace = record;
				upsertWorkspaceRecord(this.settings, record);
			}
			const summary = formatShareSummary(added.length, sharedBytes, skipped, alreadyShared);
			const hint = buildAdvisoryHint(totalBytes, maxSingleBytes, existingPaths.size);
			const baseMsg = this.shareCancelRequested
				? `Stopped early · ${summary}`
				: summary;
			const finalMsg = hint && !this.shareCancelRequested ? `${baseMsg} · ${hint}` : baseMsg;

			this.lastShareReport = {
				sourceLabel: rootLabel,
				sharedCount: added.length,
				sharedBytes,
				alreadySharedCount: alreadyShared,
				skipped,
				samples,
				cancelled: this.shareCancelRequested,
				timestamp: Date.now(),
			};

			session.setCustomNotice(
				added.length > 0 ? "success" : "info",
				finalMsg,
			);
			this.scheduleActiveFileSync();
		} catch (err) {
			if (gen === this.sessionGen) {
				session.setCustomNotice(
					"error",
					`Failed sharing folder: ${err instanceof Error ? err.message : "unknown error"}`,
				);
			}
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.shareCancelRequested = false;
				this.refreshSidebar();
			}
		}
	}

	private async handleRemoveFile(path: string): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator) return;
		const safe = normalizeRelativePath(path);
		if (!safe) return;

		if (session.removeSharedFile(safe)) {
			const url = this.pathToUrl.get(safe);
			if (url) this.uriToPath.delete(normalizeUri(url));
			this.pathToUrl.delete(safe);
			for (const [fid, mapped] of this.fileIdToPath) {
				if (mapped === safe) this.fileIdToPath.delete(fid);
			}
			if (this.activeFilePath === safe) {
				this.binding?.detach();
				this.activeFilePath = null;
				session.updatePresence({ file: null, cursor: 0 });
			}
			showToast(`Removed ${safe}`);
			this.refreshSidebar();
		}
	}

	private async handleRemoveFolder(folderPath: string): Promise<void> {
		const session = this.session;
		if (!session || !session.isCreator) return;
		const safe = normalizeRelativePath(folderPath);
		if (!safe) return;

		let confirmed = false;
		try {
			confirmed = await acode.confirm(
				"Remove folder",
				`Stop sharing "${safe}/" and remove all its files from the room? (Your device files are untouched.)`,
			);
		} catch {
			return;
		}
		if (!confirmed || this.session !== session) return;

		const removed = session.removeSharedFolder(safe);
		if (removed > 0) {
			const prefix = `${safe}/`;
			for (const [p, url] of this.pathToUrl) {
				if (p.startsWith(prefix)) {
					this.uriToPath.delete(normalizeUri(url));
					this.pathToUrl.delete(p);
				}
			}
			for (const [fid, mapped] of this.fileIdToPath) {
				if (mapped.startsWith(prefix)) this.fileIdToPath.delete(fid);
			}
			if (this.activeFilePath?.startsWith(prefix)) {
				this.binding?.detach();
				this.activeFilePath = null;
				session.updatePresence({ file: null, cursor: 0 });
			}
			showToast(`Removed ${removed} file${removed === 1 ? "" : "s"} from room`);
			this.refreshSidebar();
		}
	}

	private async ensureDirRecursive(
		fs: Acode.FS,
		rootUrl: string,
		relDir: string,
		cache: Map<string, string>,
		inFlight?: Map<string, Promise<string>>,
	): Promise<string> {
		if (!relDir) return rootUrl;
		const cached = cache.get(relDir);
		if (cached) return cached;

		const segments = relDir.split("/").filter(Boolean);
		let currentUrl = rootUrl;
		let running = "";
		for (const seg of segments) {
			running = running ? `${running}/${seg}` : seg;
			const hit = cache.get(running);
			if (hit) {
				currentUrl = hit;
				continue;
			}
			const pending = inFlight?.get(running);
			if (pending) {
				currentUrl = await pending;
				continue;
			}
			const parentUrl = currentUrl;
			const stepKey = running;
			const promise = (async () => {
				const children = await safeAsync(
					() => fs(parentUrl).lsDir(),
					[] as Acode.File[],
					"lsDir",
				);
				const existing = children.find((e) => e.isDirectory && e.name === seg);
				if (existing) {
					cache.set(stepKey, existing.url);
					return existing.url;
				}
				const created = await retryOnce(() => fs(parentUrl).createDirectory(seg), 80);
				cache.set(stepKey, created);
				return created;
			})();
			inFlight?.set(stepKey, promise);
			try {
				currentUrl = await promise;
			} finally {
				inFlight?.delete(stepKey);
			}
		}
		return currentUrl;
	}

	private getDirFileMap(
		fs: Acode.FS,
		dirUrl: string,
		dirFilesCache: Map<string, Promise<Map<string, string>>>,
	): Promise<Map<string, string>> {
		const existing = dirFilesCache.get(dirUrl);
		if (existing) return existing;
		const promise = (async () => {
			const children = await safeAsync(() => fs(dirUrl).lsDir(), [] as Acode.File[], "lsDir");
			const map = new Map<string, string>();
			for (const entry of children) {
				if (entry.isFile && entry.name) map.set(entry.name, entry.url);
			}
			return map;
		})();
		dirFilesCache.set(dirUrl, promise);
		return promise;
	}

	private async writeFileIntoFolder(
		fs: Acode.FS,
		rootUrl: string,
		relPath: string,
		content: string,
		dirCache: Map<string, string>,
		inFlightDirs?: Map<string, Promise<string>>,
		dirFilesCache?: Map<string, Promise<Map<string, string>>>,
	): Promise<string> {
		const dirRel = parentDirOf(relPath);
		const fileName = basenameFromPath(relPath);
		const dirUrl = await this.ensureDirRecursive(fs, rootUrl, dirRel, dirCache, inFlightDirs);
		const existingUrl = this.pathToUrl.get(relPath);
		if (existingUrl) {
			await retryOnce(() => fs(existingUrl).writeFile(content), 80);
			return existingUrl;
		}
		if (dirFilesCache) {
			const fileMap = await this.getDirFileMap(fs, dirUrl, dirFilesCache);
			const knownUrl = fileMap.get(fileName);
			if (knownUrl) {
				await retryOnce(() => fs(knownUrl).writeFile(content), 80);
				return knownUrl;
			}
			const createdUrl = await retryOnce(() => fs(dirUrl).createFile(fileName, content), 80);
			fileMap.set(fileName, createdUrl);
			return createdUrl;
		}
		const children = await safeAsync(() => fs(dirUrl).lsDir(), [] as Acode.File[], "lsDir");
		const existing = children.find((e) => e.isFile && e.name === fileName);
		if (existing) {
			await retryOnce(() => fs(existing.url).writeFile(content), 80);
			return existing.url;
		}
		return await retryOnce(() => fs(dirUrl).createFile(fileName, content), 80);
	}

	private async handleInstallProjectToFolder(): Promise<void> {
		const session = this.session;
		if (!session || this.busy) return;
		const fs = getFs();
		const fileBrowser = getFileBrowser();
		if (!fs || !fileBrowser) {
			session.setCustomNotice("error", "Acode filesystem or browser API is unavailable.");
			return;
		}

		const entries = session.getFileEntries();
		if (entries.length === 0) {
			session.setCustomNotice("info", "No shared files in this room to download yet.");
			return;
		}

		// If already downloaded & linked, offer quick update or re-link or cancel
		if (this.linkedWorkspace) {
			try {
				const choice = await acode.select("Project already linked", [
					["sync", `Update "${this.linkedWorkspace.folderName}" (changed files only)`],
					["relink", "Choose a different folder"],
					["cancel", "Cancel"],
				]);
				if (choice === "sync") {
					await this.handleSaveToDevice();
					return;
				}
				if (choice !== "relink") return;
			} catch {
				return;
			}
		}

		let parentSelected: SelectedFile;
		try {
			parentSelected = await fileBrowser("folder", "Choose folder to install project");
		} catch {
			return; // cancelled cleanly
		}
		if (!parentSelected?.url || session !== this.session) return;

		const projectFolderName = sanitizeFolderName(
			session.getProjectName() || "live-code-project",
		);
		let targetUrl = parentSelected.url;
		let targetName = parentSelected.name || projectFolderName;

		try {
			const mode = await acode.select("Install location", [
				["subfolder", `Create "${projectFolderName}/" subfolder (recommended)`],
				["direct", `Install directly into "${targetName}"`],
				["cancel", "Cancel"],
			]);
			if (mode === "cancel") return;
			if (mode === "subfolder") {
				const children = await safeAsync(() => fs(parentSelected.url).lsDir(), [] as Acode.File[], "lsDir");
				const existingDir = children.find((e) => e.isDirectory && e.name === projectFolderName);
				targetUrl = existingDir
					? existingDir.url
					: await fs(parentSelected.url).createDirectory(projectFolderName);
				targetName = projectFolderName;
			}
		} catch (err) {
			session.setCustomNotice(
				"error",
				`Could not prepare folder: ${err instanceof Error ? err.message : "permission denied"}`,
			);
			return;
		}

		const gen = this.sessionGen;
		this.busy = true;
		this.shareCancelRequested = false;
		this.busyMessage = `Installing ${entries.length} files…`;
		this.refreshSidebar();

		const dirCache = new Map<string, string>();
		const inFlightDirs = new Map<string, Promise<string>>();
		const dirFilesCache = new Map<string, Promise<Map<string, string>>>();
		const savedHashes: Record<string, string> = {};
		let written = 0;
		let completed = 0;
		const failures: string[] = [];

		try {
			await runPool(
				entries,
				4,
				async (entry) => {
					if (gen !== this.sessionGen || this.shareCancelRequested) return;
					try {
						const fileUrl = await this.writeFileIntoFolder(
							fs,
							targetUrl,
							entry.path,
							entry.content,
							dirCache,
							inFlightDirs,
							dirFilesCache,
						);
						this.pathToUrl.set(entry.path, fileUrl);
						this.uriToPath.set(normalizeUri(fileUrl), entry.path);
						savedHashes[entry.path] = entry.hash;
						written++;
					} catch {
						failures.push(entry.path);
					}
					completed++;
					if (completed % 6 === 0 || completed === entries.length) {
						this.busyMessage = `Installing ${completed}/${entries.length}…`;
						this.refreshSidebar();
					}
				},
				() => gen !== this.sessionGen || this.shareCancelRequested,
			);

			if (gen !== this.sessionGen) return;

			const fp = session.getWorkspaceFingerprint();
			const record: LocalWorkspaceRecord = {
				roomId: session.credentials.roomId,
				folderUrl: targetUrl,
				folderName: targetName,
				projectName: session.getProjectName() ?? targetName,
				lastStructureHash: fp.structureHash,
				lastContentHash: failures.length === 0 && !this.shareCancelRequested ? fp.contentHash : "",
				fileHashes: savedHashes,
				fileCount: written,
				installedAt: this.linkedWorkspace?.installedAt ?? Date.now(),
				lastSyncedAt: Date.now(),
			};
			this.linkedWorkspace = record;
			if (!this.settings.zeroStorage) {
				upsertWorkspaceRecord(this.settings, record);
			}
			session.updatePresence({ wsHash: fp.shortHash });
			this.lastWsHashBroadcast = fp.shortHash;

			// Open installed folder inside Acode sidebar explorer
			const openFolder = getOpenFolder();
			if (openFolder) {
				safeCall(() => openFolder(targetUrl, { name: targetName }), undefined, "openFolder");
			}

			if (this.shareCancelRequested) {
				session.setCustomNotice(
					"info",
					`Install stopped · Saved ${written}/${entries.length} files to "${targetName}".`,
				);
			} else if (failures.length === 0) {
				session.setCustomNotice(
					"success",
					`Installed ${written} file${written === 1 ? "" : "s"} to "${targetName}".`,
				);
			} else {
				session.setCustomNotice(
					"warn",
					`Installed ${written} · Failed ${failures.length}: ${failures.slice(0, 3).join(", ")}`,
				);
			}
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.shareCancelRequested = false;
				this.refreshSidebar();
			}
		}
	}

	private async handleLinkExistingFolder(): Promise<void> {
		const session = this.session;
		if (!session || this.busy) return;
		const fs = getFs();
		const fileBrowser = getFileBrowser();
		if (!fs || !fileBrowser) {
			session.setCustomNotice("error", "Acode filesystem or browser API is unavailable.");
			return;
		}

		let selected: SelectedFile;
		try {
			selected = await fileBrowser("folder", "Select existing folder to link & verify");
		} catch {
			return;
		}
		if (!selected?.url || session !== this.session) return;

		const gen = this.sessionGen;
		this.busy = true;
		this.shareCancelRequested = false;
		this.busyMessage = "Checking folder match…";
		this.refreshSidebar();

		try {
			const localHashes = new Map<string, string>();
			const localUrls = new Map<string, string>();
			const visited = new Set<string>();
			const gi = new GitIgnoreMatcher();
			const queue: Array<{ url: string; relDir: string; depth: number }> = [
				{ url: selected.url, relDir: "", depth: 0 },
			];

			const localTargets: Array<{ relPath: string; url: string }> = [];
			while (queue.length > 0 && !this.shareCancelRequested) {
				if (gen !== this.sessionGen) return;
				const current = queue.shift()!;
				const normUrl = normalizeUri(current.url);
				if (normUrl && visited.has(normUrl)) continue;
				if (normUrl) visited.add(normUrl);

				const entries = await safeAsync(() => fs(current.url).lsDir(), [] as Acode.File[], "lsDir");
				const giEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === ".gitignore");
				if (giEntry) {
					const bytes = await safeAsync(() => fs(giEntry.url).readFile(), null as ArrayBuffer | null);
					if (bytes) {
						const dec = decodeShareableBytes(bytes, 32 * 1024);
						if (dec.ok) gi.addFile(current.relDir, dec.text);
					}
				}

				for (const entry of entries) {
					if (entry.isLink) continue;
					const rawRel = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;
					if (entry.isDirectory) {
						if (isIgnoredDirectoryName(entry.name) || gi.isIgnored(rawRel, true)) continue;
						queue.push({ url: entry.url, relDir: rawRel, depth: current.depth + 1 });
					} else if (entry.isFile) {
						const safeRel = normalizeRelativePath(rawRel);
						if (!safeRel || isSensitiveFileName(safeRel) || gi.isIgnored(safeRel, false) || isBinaryExtension(entry.name)) {
							continue;
						}
						localTargets.push({ relPath: safeRel, url: entry.url });
					}
				}
			}

			if (gen !== this.sessionGen || this.shareCancelRequested) return;

			let scanned = 0;
			await runPool(
				localTargets,
				4,
				async (target) => {
					if (gen !== this.sessionGen || this.shareCancelRequested) return;
					const bytes = await safeAsync(() => fs(target.url).readFile(), null as ArrayBuffer | null);
					scanned++;
					if (!bytes) return;
					const decoded = decodeShareableBytes(bytes);
					if (!decoded.ok) return;
					localHashes.set(target.relPath, hashFileContent(decoded.text));
					localUrls.set(target.relPath, target.url);
					if (scanned % 10 === 0 || scanned === localTargets.length) {
						this.busyMessage = `Checking ${scanned}/${localTargets.length}…`;
						this.refreshSidebar();
					}
				},
				() => gen !== this.sessionGen || this.shareCancelRequested,
			);

			if (gen !== this.sessionGen || this.shareCancelRequested) return;

			const remoteFp = session.getWorkspaceFingerprint();
			const remoteHashes = session.getFileHashes();
			const diff = diffWorkspaces(localHashes, remoteHashes);
			const localEntries = Array.from(localHashes.entries()).map(([path, hash]) => ({
				path,
				byteLength: 0,
				hash,
			}));
			const localFp = computeWorkspaceFingerprint(localEntries);
			const match = compareWorkspaceMatch(localFp, remoteFp, diff);

			if (match.status === "different") {
				const ok = await safeAsync(
					() =>
						acode.confirm(
							"Different folder detected",
							`${match.summary}. Link "${selected.name}" anyway?`,
						),
					false,
				);
				if (!ok) return;
			} else if (match.status !== "matched" && remoteFp.fileCount > 0) {
				const ok = await safeAsync(
					() =>
						acode.confirm(
							"Link folder",
							`${match.summary}\nNew: ${diff.added.length}, Changed: ${diff.modified.length}, Local-only: ${diff.removed.length}\nLink "${selected.name}"?`,
						),
					false,
				);
				if (!ok) return;
			}

			// Commit link mapping
			for (const [p, url] of localUrls) {
				this.pathToUrl.set(p, url);
				this.uriToPath.set(normalizeUri(url), p);
			}
			const hashObj: Record<string, string> = {};
			for (const [k, v] of localHashes) hashObj[k] = v;

			const record: LocalWorkspaceRecord = {
				roomId: session.credentials.roomId,
				folderUrl: selected.url,
				folderName: selected.name || "Linked folder",
				projectName: session.getProjectName() ?? selected.name ?? "Project",
				lastStructureHash: localFp.structureHash,
				lastContentHash: localFp.contentHash,
				fileHashes: hashObj,
				fileCount: localHashes.size,
				installedAt: this.linkedWorkspace?.installedAt ?? Date.now(),
				lastSyncedAt: Date.now(),
			};
			this.linkedWorkspace = record;
			if (!this.settings.zeroStorage) {
				upsertWorkspaceRecord(this.settings, record);
			}
			session.updatePresence({ wsHash: localFp.shortHash });
			this.lastWsHashBroadcast = localFp.shortHash;
			session.setCustomNotice(
				match.status === "matched" ? "success" : "info",
				`Linked "${record.folderName}" · ${match.summary}`,
			);
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.shareCancelRequested = false;
				this.refreshSidebar();
			}
		}
	}

	private async handleSaveToDevice(): Promise<void> {
		const session = this.session;
		if (!session || this.busy) return;
		const fs = getFs();
		if (!fs) {
			session.setCustomNotice("error", "Filesystem API is unavailable.");
			return;
		}

		const entries = session.getFileEntries();
		const entryMap = new Map(entries.map((e) => [e.path, e]));

		// Smart incremental save when a folder is linked
		const localHashes = this.linkedWorkspace?.fileHashes ?? {};
		const remoteHashes = session.getFileHashes();
		const diff = diffWorkspaces(localHashes, remoteHashes);
		const useIncremental = Boolean(this.linkedWorkspace);

		const targetPaths = useIncremental
			? [...diff.added, ...diff.modified]
			: Array.from(this.pathToUrl.keys()).filter((p) => entryMap.has(p));

		if (useIncremental && !hasWriteWork(diff)) {
			showToast("Already synced — 0 files changed.");
			session.setCustomNotice("success", "Folder is already up to date.");
			return;
		}

		if (targetPaths.length === 0) {
			if (!session.isCreator) {
				await this.handleInstallProjectToFolder();
				return;
			}
			session.setCustomNotice("info", "No shared files are linked to local device paths.");
			return;
		}

		const folderLabel = this.linkedWorkspace?.folderName ?? "device";
		const detail = useIncremental
			? `Write ${diff.added.length} new, ${diff.modified.length} updated file${targetPaths.length === 1 ? "" : "s"} to "${folderLabel}"? (${diff.unchanged.length} unchanged skipped)`
			: `Overwrite ${targetPaths.length} local file${targetPaths.length === 1 ? "" : "s"} with the current shared room contents?`;

		const confirmed = await safeAsync(
			() => acode.confirm("Sync to folder", detail),
			false,
		);
		if (!confirmed || this.session !== session) return;

		const gen = this.sessionGen;
		this.busy = true;
		this.shareCancelRequested = false;
		this.busyMessage = `Saving 0/${targetPaths.length}…`;
		this.refreshSidebar();

		let saved = 0;
		let completed = 0;
		const failures: string[] = [];
		const dirCache = new Map<string, string>();
		const inFlightDirs = new Map<string, Promise<string>>();
		const dirFilesCache = new Map<string, Promise<Map<string, string>>>();
		const nextHashes: Record<string, string> = { ...localHashes };

		try {
			await runPool(
				targetPaths,
				4,
				async (path) => {
					if (gen !== this.sessionGen || this.shareCancelRequested) return;
					const entry = entryMap.get(path);
					if (!entry) {
						completed++;
						return;
					}

					try {
						let url = this.pathToUrl.get(path);
						if (url) {
							await retryOnce(() => fs(url!).writeFile(entry.content), 80);
						} else if (this.linkedWorkspace) {
							url = await this.writeFileIntoFolder(
								fs,
								this.linkedWorkspace.folderUrl,
								path,
								entry.content,
								dirCache,
								inFlightDirs,
								dirFilesCache,
							);
							this.pathToUrl.set(path, url);
							this.uriToPath.set(normalizeUri(url), path);
						} else {
							failures.push(path);
							completed++;
							return;
						}
						saved++;
						nextHashes[path] = entry.hash;

						const open = editorManager.files.find(
							(f) =>
								this.fileIdToPath.get(f.id) === path ||
								(url && normalizeUri(f.uri) === normalizeUri(url)),
						);
						if (open) {
							open.isUnsaved = false;
							open.markChanged = false;
						}
					} catch {
						failures.push(path);
					}

					completed++;
					if (completed % 6 === 0 || completed === targetPaths.length) {
						this.busyMessage = `Saving ${completed}/${targetPaths.length}…`;
						this.refreshSidebar();
					}
				},
				() => gen !== this.sessionGen || this.shareCancelRequested,
			);

			if (this.linkedWorkspace && saved > 0) {
				const fp = session.getWorkspaceFingerprint();
				this.linkedWorkspace = {
					...this.linkedWorkspace,
					fileHashes: nextHashes,
					lastStructureHash: failures.length === 0 ? fp.structureHash : this.linkedWorkspace.lastStructureHash,
					lastContentHash: failures.length === 0 && !this.shareCancelRequested ? fp.contentHash : this.linkedWorkspace.lastContentHash,
					fileCount: Object.keys(nextHashes).length,
					lastSyncedAt: Date.now(),
				};
				if (!this.settings.zeroStorage) {
					upsertWorkspaceRecord(this.settings, this.linkedWorkspace);
				}
				session.updatePresence({ wsHash: fp.shortHash });
				this.lastWsHashBroadcast = fp.shortHash;
			}

			if (failures.length === 0) {
				session.setCustomNotice(
					"success",
					`Synced ${saved} file${saved === 1 ? "" : "s"} to "${folderLabel}".`,
				);
			} else {
				const preview = failures.slice(0, 3).join(", ");
				const extra = failures.length > 3 ? ` (+${failures.length - 3} more)` : "";
				session.setCustomNotice(
					"warn",
					`Synced ${saved} · Failed ${failures.length}: ${preview}${extra}`,
				);
			}
		} finally {
			if (gen === this.sessionGen) {
				this.busy = false;
				this.busyMessage = null;
				this.shareCancelRequested = false;
				this.refreshSidebar();
			}
		}
	}

	async destroy(): Promise<void> {
		this.sessionGen++;
		this.clearTimers();
		this.unbindGlobalListeners();

		try {
			await this.leaveRoom();
		} catch {
			// ignore
		}

		try {
			this.binding?.destroy();
		} catch {
			// ignore
		}
		this.binding = null;

		try {
			this.sidebar?.destroy();
		} catch {
			// ignore
		}
		this.sidebar = null;

		try {
			const sidebarApps = acode.require("sidebarApps") as Acode.SidebarApps | undefined;
			sidebarApps?.remove(SIDEBAR_APP_ID);
		} catch {
			// ignore
		}
	}
}

if (window.acode) {
	const acodePlugin = new LiveSharePlugin();

	acode.setPluginInit(
		plugin.id,
		async (baseUrl, $page, { cacheFileUrl, cacheFile }) => {
			acodePlugin.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
			await acodePlugin.init($page, cacheFile, cacheFileUrl);
		},
	);

	acode.setPluginUnmount(plugin.id, () => {
		void acodePlugin.destroy();
	});
}
