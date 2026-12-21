import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import {
	credentialsFromHex,
	extractInviteCodeFromText,
	formatInviteCode,
	generateInviteCredentials,
	maskInviteCode,
	normalizeInviteHex,
	parseInviteCode,
} from "../src/collab/invite";
import {
	buildAdvisoryHint,
	containsPrivateKeyBlock,
	createSkipCounts,
	decodeShareableBytes,
	deduplicatePath,
	formatBytes,
	formatShareSummary,
	GitIgnoreMatcher,
	isBinaryExtension,
	isIgnoredDirectoryName,
	isSensitiveFileName,
	normalizeRelativePath,
	recordSkip,
	sanitizeDisplayName,
	sanitizeTabBasename,
	SHARE_LIMITS,
	validateTextContent,
} from "../src/collab/smartFiles";
import {
	buildFileTree,
	collectParentDirs,
	countAllFolders,
} from "../src/collab/treeModel";
import {
	compareWorkspaceMatch,
	diffWorkspaces,
	fingerprintFromContentMap,
	hasWriteWork,
	sanitizeFolderName,
} from "../src/collab/workspaceSync";
import { parseCustomTurnConfig, RoomSession } from "../src/collab/session";
import {
	ChunkReassembler,
	ENVELOPE_MIN_BYTES,
	isGzipPayload,
	maybeGzipCompress,
	maybeGzipDecompress,
	PeerRateLimiter,
	RoomCipher,
	sha256Hex,
} from "../src/collab/crypto";
import {
	encodeSyncStep1,
	encodeUpdateMessage,
	handleSyncMessage,
	LOCAL_ORIGIN,
	REMOTE_ORIGIN,
	yTextDeltaToChanges,
	type TextChangeSpec,
} from "../src/collab/ySync";
import { LiveCodeLogger, redactSecrets } from "../src/collab/logger";
import {
	classifyErrorCode,
	computeHealthLevel,
	formatDuration,
	getAdaptivePingIntervalMs,
	getAdaptivePresenceThrottleMs,
	getAdaptiveSyncJitterMs,
	LiveTracker,
} from "../src/collab/telemetry";

let passed = 0;

function test(name: string, fn: () => void): void {
	fn();
	passed++;
	console.log(`  PASS  ${name}`);
}

function applyChanges(source: string, changes: TextChangeSpec[]): string {
	// Validate sorted, non-overlapping old-doc ranges (CM6 invariant)
	for (let i = 0; i < changes.length; i++) {
		const c = changes[i];
		assert.ok(c.from >= 0, `from >= 0: ${c.from}`);
		assert.ok(c.to >= c.from, `to >= from: ${c.from}..${c.to}`);
		assert.ok(c.to <= source.length, `to <= length: ${c.to} > ${source.length}`);
		if (i > 0) {
			const prev = changes[i - 1];
			assert.ok(
				c.from >= prev.to,
				`overlapping ranges: [${prev.from},${prev.to}] and [${c.from},${c.to}]`,
			);
		}
	}
	let out = "";
	let cursor = 0;
	for (const c of changes) {
		out += source.slice(cursor, c.from) + c.insert;
		cursor = c.to;
	}
	out += source.slice(cursor);
	return out;
}

console.log("Running Acode Live Share self-checks...\n");

// 1. Invite codes
test("invite: generate and derive domain-separated ids without leaking secret", () => {
	const creds = generateInviteCredentials();
	assert.equal(creds.hex.length, 32);
	assert.match(creds.code, /^AL(-[0-9A-F]{4}){8}$/);
	assert.match(creds.roomId, /^al2-[0-9a-f]{32}$/);
	assert.match(creds.password, /^sp2-[0-9a-f]{64}$/);
	assert.match(creds.dbName, /^acode-live-[0-9a-f]{24}$/);
	// Raw secret must NEVER appear inside derived values
	assert.equal(creds.roomId.includes(creds.hex), false);
	assert.equal(creds.password.includes(creds.hex), false);
	assert.equal(creds.dbName.includes(creds.hex), false);
	// All derived values are distinct
	assert.notEqual(creds.roomId, creds.password);

	const roundtrip = credentialsFromHex(creds.hex.toUpperCase());
	assert.deepEqual(roundtrip, creds);
	assert.equal(formatInviteCode(creds.hex), creds.code);
});

test("invite: normalize messy paste and reject invalid", () => {
	const hex = "0123456789abcdef0123456789abcdef";
	const messy = "  al - 0123 4567-89ab_cdef.0123-4567 89AB CDEF  ";
	assert.equal(normalizeInviteHex(messy), hex);
	assert.equal(normalizeInviteHex(hex), hex);

	const parsed = parseInviteCode(messy);
	assert.equal(parsed.ok, true);
	if (parsed.ok) {
		assert.equal(parsed.credentials.hex, hex);
	}

	assert.equal(parseInviteCode("").ok, false);
	assert.equal(parseInviteCode("AL-1234").ok, false);
	assert.equal(parseInviteCode("AL-" + "z".repeat(32)).ok, false);
	assert.equal(parseInviteCode("AL-" + "a".repeat(300)).ok, false);
	assert.equal(maskInviteCode(messy), "AL-0123-…-CDEF");
	assert.equal(maskInviteCode("invalid"), "AL-…");
});

test("invite: smart extraction pulls only valid key or reports specific error", () => {
	const hex = "0123456789abcdef0123456789abcdef";
	const expected = formatInviteCode(hex);

	// Extracts valid key from a full shared chat message (even with trailing text on the same line)
	const msg = `Join my Live Code room! 🚀\nCode: ${expected.toLowerCase()} and enjoy!\nTap Join.`;
	const ok1 = extractInviteCodeFromText(msg);
	assert.equal(ok1.ok, true);
	if (ok1.ok) assert.equal(ok1.credentials.code, expected);

	// Extracts standalone raw 32-char hex inside text
	const ok2 = extractInviteCodeFromText(`room key is ${hex} thanks`);
	assert.equal(ok2.ok, true);
	if (ok2.ok) assert.equal(ok2.credentials.code, expected);

	// Specific helpful errors for empty, incomplete, invalid chars, and junk text
	const empty = extractInviteCodeFromText("   ");
	assert.equal(empty.ok, false);
	if (!empty.ok) assert.ok(empty.error.toLowerCase().includes("empty"));

	const short = extractInviteCodeFromText("AL-0123-4567");
	assert.equal(short.ok, false);
	if (!short.ok) assert.ok(short.error.toLowerCase().includes("incomplete"));

	const badChars = extractInviteCodeFromText("AL-0123-ZZZZ-89AB-CDEF-0123-4567-89AB-CDEF");
	assert.equal(badChars.ok, false);
	if (!badChars.ok) assert.ok(badChars.error.toLowerCase().includes("invalid characters"));

	const junk = extractInviteCodeFromText("hello world https://example.com");
	assert.equal(junk.ok, false);
	if (!junk.ok) assert.ok(junk.error.toLowerCase().includes("no valid invite code"));
});

// 2. Smart file rules
test("smartFiles: path normalization and traversal rejection", () => {
	assert.equal(normalizeRelativePath("src\\app\\main.ts"), "src/app/main.ts");
	assert.equal(normalizeRelativePath("README.md"), "README.md");
	assert.equal(normalizeRelativePath("/etc/passwd"), null);
	assert.equal(normalizeRelativePath("C:\\Windows\\system32"), null);
	assert.equal(normalizeRelativePath("../secret.txt"), null);
	assert.equal(normalizeRelativePath("src/../secret.txt"), null);
	assert.equal(normalizeRelativePath("src//empty.ts"), null);
	assert.equal(normalizeRelativePath("src/bad\0name.ts"), null);
	// Unlimited path length: long valid relative path is accepted
	const deepPath = Array.from({ length: 60 }, (_, i) => `folder_${i}`).join("/") + "/index.ts";
	assert.ok(deepPath.length > 400);
	assert.equal(normalizeRelativePath(deepPath), deepPath);
});

test("smartFiles: ignored directories", () => {
	assert.equal(isIgnoredDirectoryName("node_modules"), true);
	assert.equal(isIgnoredDirectoryName(".git"), true);
	assert.equal(isIgnoredDirectoryName("dist"), true);
	assert.equal(isIgnoredDirectoryName("build"), true);
	assert.equal(isIgnoredDirectoryName(".venv"), true);
	assert.equal(isIgnoredDirectoryName("__pycache__"), true);
	assert.equal(isIgnoredDirectoryName(".hidden"), true);
	assert.equal(isIgnoredDirectoryName(".github"), false);
	assert.equal(isIgnoredDirectoryName("src"), false);
});

test("smartFiles: sensitive file names", () => {
	assert.equal(isSensitiveFileName(".env"), true);
	assert.equal(isSensitiveFileName(".env.local"), true);
	assert.equal(isSensitiveFileName(".env.production"), true);
	assert.equal(isSensitiveFileName(".env.example"), false);
	assert.equal(isSensitiveFileName(".env.template"), false);
	assert.equal(isSensitiveFileName("id_rsa"), true);
	assert.equal(isSensitiveFileName("id_ed25519.pub"), true);
	assert.equal(isSensitiveFileName("server.pem"), true);
	assert.equal(isSensitiveFileName("private.key"), true);
	assert.equal(isSensitiveFileName("release.keystore"), true);
	assert.equal(isSensitiveFileName("secrets.json"), true);
	assert.equal(isSensitiveFileName("google-services.json"), true);
	assert.equal(isSensitiveFileName(".aws/credentials"), true);
	assert.equal(isSensitiveFileName(".ssh/id_ed25519"), true);
	assert.equal(isSensitiveFileName(".docker/config.json"), true);
	assert.equal(isSensitiveFileName("config.json"), false);
	assert.equal(isSensitiveFileName("AuthKey_XYZ.p8"), true);
	assert.equal(isSensitiveFileName("terraform.tfstate"), true);
	assert.equal(isSensitiveFileName("wp-config.php"), true);
	assert.equal(isSensitiveFileName("token.json"), true);
	assert.equal(isSensitiveFileName("src/app.ts"), false);
	assert.equal(isSensitiveFileName("package.json"), false);

	const fakePem = ["-----BEGIN", "PRIVATE KEY-----\nMIIE..."].join(" ");
	assert.equal(containsPrivateKeyBlock(fakePem), true);
	assert.equal(containsPrivateKeyBlock("const x = 1; // normal code"), false);
	assert.deepEqual(validateTextContent(fakePem), { ok: false, reason: "secret" });
	assert.deepEqual(decodeShareableBytes(new TextEncoder().encode(fakePem)), {
		ok: false,
		reason: "secret",
	});
});

test("smartFiles: binary extensions and content checks", () => {
	assert.equal(isBinaryExtension("logo.png"), true);
	assert.equal(isBinaryExtension("archive.ZIP"), true);
	assert.equal(isBinaryExtension("app.apk"), true);
	assert.equal(isBinaryExtension("index.ts"), false);
	assert.equal(isBinaryExtension("Makefile"), false);

	// Valid UTF-8 with emoji
	const good = new TextEncoder().encode("hello 🌍\nline 2");
	const goodRes = decodeShareableBytes(good);
	assert.equal(goodRes.ok, true);
	if (goodRes.ok) assert.equal(goodRes.text, "hello 🌍\nline 2");

	// NUL byte rejected
	const withNul = new Uint8Array([104, 105, 0, 33]);
	assert.deepEqual(decodeShareableBytes(withNul), { ok: false, reason: "binary" });

	// Invalid UTF-8 rejected
	const badUtf8 = new Uint8Array([0xff, 0xfe, 0x80]);
	assert.deepEqual(decodeShareableBytes(badUtf8), { ok: false, reason: "binary" });

	// Too large rejected
	const big = new Uint8Array(100).fill(97);
	assert.deepEqual(decodeShareableBytes(big, 50), { ok: false, reason: "too-large" });

	assert.deepEqual(validateTextContent("ok\0no"), { ok: false, reason: "binary" });
	assert.deepEqual(validateTextContent("abcdef", 5), { ok: false, reason: "too-large" });
});

test("smartFiles: sanitization, dedup, and formatting", () => {
	assert.equal(sanitizeTabBasename("dir/file\n.ts"), "dir_file.ts");
	assert.equal(sanitizeTabBasename(".."), "untitled.txt");
	assert.equal(sanitizeDisplayName("  Alex\tDev  "), "Alex Dev");
	assert.equal(sanitizeDisplayName("x".repeat(40)).length, 24);
	assert.equal(sanitizeDisplayName(""), "Friend");

	const existing = new Set(["app.ts", "app (2).ts"]);
	assert.equal(deduplicatePath("app.ts", existing), "app (3).ts");
	assert.equal(deduplicatePath("other.ts", existing), "other.ts");

	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(1536), "1.5 KB");
	assert.equal(formatBytes(2 * 1024 * 1024), "2 MB");

	const skipped = createSkipCounts();
	recordSkip(skipped, "secret");
	recordSkip(skipped, "binary");
	recordSkip(skipped, "too-large");
	recordSkip(skipped, "too-large");
	assert.equal(
		formatShareSummary(12, 1024 * 1024, skipped),
		"Shared 12 files (1 MB) · Skipped 4: 1 secret, 1 binary, 2 too large",
	);

	// All 5 sharing limits are unlimited + smart advisory hints stay non-blocking
	assert.equal(SHARE_LIMITS.maxFileBytes, Number.POSITIVE_INFINITY);
	assert.equal(SHARE_LIMITS.maxTotalBytes, Number.POSITIVE_INFINITY);
	assert.equal(SHARE_LIMITS.maxFiles, Number.POSITIVE_INFINITY);
	assert.equal(SHARE_LIMITS.maxDepth, Number.POSITIVE_INFINITY);
	assert.equal(SHARE_LIMITS.maxPathLength, Number.POSITIVE_INFINITY);
	assert.equal(buildAdvisoryHint(1024, 512, 10), null);
	assert.ok(buildAdvisoryHint(40 * 1024 * 1024, 512, 10)?.includes("chunked E2EE"));
	assert.ok(buildAdvisoryHint(5 * 1024 * 1024, 4 * 1024 * 1024, 2)?.includes("streaming"));
	assert.ok(buildAdvisoryHint(1024 * 1024, 1024, 1200)?.includes("1200 files"));
});

// 3. Yjs delta conversion
test("ySync: yTextDeltaToChanges merges delete+insert and insert+delete", () => {
	const base = "hello world";

	// Replace 'world' with 'acode' (delete then insert)
	const c1 = yTextDeltaToChanges([
		{ retain: 6 },
		{ delete: 5 },
		{ insert: "acode" },
	]);
	assert.equal(applyChanges(base, c1), "hello acode");
	assert.equal(c1.length, 1);

	// Same position with insert before delete (must NOT overlap)
	const c2 = yTextDeltaToChanges([
		{ retain: 6 },
		{ insert: "acode" },
		{ delete: 5 },
	]);
	assert.equal(applyChanges(base, c2), "hello acode");
	assert.equal(c2.length, 1);

	// Multiple disjoint edits
	const c3 = yTextDeltaToChanges([
		{ delete: 1 },
		{ insert: "H" },
		{ retain: 4 },
		{ insert: "," },
		{ retain: 1 },
		{ delete: 5 },
		{ insert: "Acode!" },
	]);
	assert.equal(applyChanges(base, c3), "Hello, Acode!");
});

// 4. Two-doc Yjs sync convergence + offline merge + malformed payload handling
function exchange(a: Y.Doc, b: Y.Doc): void {
	const send = (from: Y.Doc, to: Y.Doc, msg: Uint8Array) => {
		const res = handleSyncMessage(to, msg, REMOTE_ORIGIN);
		assert.equal(res.ok, true);
		if (res.reply) {
			const res2 = handleSyncMessage(from, res.reply, REMOTE_ORIGIN);
			assert.equal(res2.ok, true);
			assert.equal(res2.reply, undefined);
		}
	};
	send(a, b, encodeSyncStep1(a));
	send(b, a, encodeSyncStep1(b));
}

test("ySync: late joiner, live updates, concurrent & offline edits converge", () => {
	const docA = new Y.Doc();
	const docB = new Y.Doc();

	const filesA = docA.getMap<Y.Text>("files");
	const textA = new Y.Text();
	textA.insert(0, "line 1\nline 2\nline 3");
	docA.transact(() => {
		filesA.set("src/app.ts", textA);
	}, LOCAL_ORIGIN);

	// Late joiner sync via Step 1 / Step 2
	exchange(docA, docB);
	const filesB = docB.getMap<Y.Text>("files");
	const textB = filesB.get("src/app.ts");
	assert.ok(textB);
	assert.equal(textB.toString(), "line 1\nline 2\nline 3");

	// Wire live updates (simulating Trystero action)
	let online = true;
	const onA = (u: Uint8Array, origin: unknown) => {
		if (!online || origin === REMOTE_ORIGIN) return;
		handleSyncMessage(docB, encodeUpdateMessage(u), REMOTE_ORIGIN);
	};
	const onB = (u: Uint8Array, origin: unknown) => {
		if (!online || origin === REMOTE_ORIGIN) return;
		handleSyncMessage(docA, encodeUpdateMessage(u), REMOTE_ORIGIN);
	};
	docA.on("update", onA);
	docB.on("update", onB);

	// Live edit
	docA.transact(() => {
		textA.insert(6, " (A)");
	}, LOCAL_ORIGIN);
	assert.equal(textB.toString(), "line 1 (A)\nline 2\nline 3");

	// Go offline and make concurrent edits on both docs
	online = false;
	docA.transact(() => {
		textA.insert(0, "// host header\n");
	}, LOCAL_ORIGIN);
	docB.transact(() => {
		textB.insert(textB.length, "\n// guest footer");
	}, LOCAL_ORIGIN);
	assert.notEqual(textA.toString(), textB.toString());

	// Reconnect via Step 1 / Step 2 exchange
	online = true;
	exchange(docA, docB);
	assert.equal(textA.toString(), textB.toString());
	assert.ok(textA.toString().startsWith("// host header\n"));
	assert.ok(textA.toString().endsWith("\n// guest footer"));

	docA.destroy();
	docB.destroy();
});

test("ySync: malformed and empty payloads never throw", () => {
	const doc = new Y.Doc();
	assert.equal(handleSyncMessage(doc, new Uint8Array([])).ok, false);
	assert.equal(handleSyncMessage(doc, new Uint8Array([99, 1, 2, 3])).ok, false);
	assert.equal(handleSyncMessage(doc, new Uint8Array([0, 255])).ok, false);
	assert.equal(handleSyncMessage(doc, new Uint8Array([2, 5, 1, 2])).ok, false);
	doc.destroy();
});

// 5. In-memory live telemetry & adaptive scaling
test("telemetry: adaptive scaling for small and large rooms", () => {
	assert.equal(getAdaptivePresenceThrottleMs(2), 120);
	assert.equal(getAdaptivePresenceThrottleMs(8), 120);
	assert.equal(getAdaptivePresenceThrottleMs(16), 250);
	assert.equal(getAdaptivePresenceThrottleMs(32), 500);
	assert.equal(getAdaptivePresenceThrottleMs(60), 1400);

	assert.ok(getAdaptivePingIntervalMs(4) < getAdaptivePingIntervalMs(30));
	assert.equal(getAdaptiveSyncJitterMs(3), 0);
	assert.ok(getAdaptiveSyncJitterMs(40) >= 400);

	assert.equal(classifyErrorCode("relay-failed"), "relay");
	assert.equal(classifyErrorCode("decrypt-failed"), "crypto");
	assert.equal(classifyErrorCode("peer-connect-failed"), "network");
	assert.equal(computeHealthLevel(true, 3, 20, 0), "offline");
	assert.equal(computeHealthLevel(false, 3, 45, 0), "excellent");
	assert.equal(computeHealthLevel(false, 3, 450, 0), "good");
	assert.equal(computeHealthLevel(false, 3, 1200, 0), "degraded");
	assert.equal(computeHealthLevel(false, 3, 40, 4), "degraded");
	assert.equal(formatDuration(125), "2m 5s");
});

test("logger: redacts secrets, coalesces duplicates, and caps ring buffer", () => {
	const leaked =
		"Failed joining AL-0123-4567-89AB-CDEF-0123-4567-89AB-CDEF with sp2-abcdef0123456789 token=mysecret123";
	const clean = redactSecrets(leaked);
	assert.equal(clean.includes("0123-4567"), false);
	assert.equal(clean.includes("abcdef0123456789"), false);
	assert.equal(clean.includes("mysecret123"), false);
	assert.ok(clean.includes("AL-[REDACTED]"));
	assert.ok(clean.includes("sp2-[REDACTED]"));
	assert.ok(clean.includes("token=[REDACTED]"));

	const log = new LiveCodeLogger({ maxEntries: 3, coalesceMs: 60_000, emitToConsole: false });
	log.warn("sync", "send failed", "timeout");
	log.warn("sync", "send failed", "timeout again");
	log.warn("relay", "relay dropped");
	log.warn("editor", "cursor skip");
	log.error("crypto", "decrypt rejected");

	const entries = log.getRecent();
	assert.equal(entries.length, 3);
	assert.equal(entries[0].scope, "relay");
	assert.equal(entries[2].level, "error");

	const log2 = new LiveCodeLogger({ maxEntries: 10, coalesceMs: 60_000, emitToConsole: false });
	log2.warn("sync", "retry failed", "err1");
	log2.warn("sync", "retry failed", "err2");
	assert.equal(log2.getRecent().length, 1);
	assert.equal(log2.getRecent()[0].count, 2);
	assert.ok(log2.formatForDiagnostics().includes("[warn][sync] retry failed: err2 (×2)"));
});

test("telemetry: tracks peers, RTT, edits, coalesced errors, quarantine & diagnostics", () => {
	const tracker = new LiveTracker();
	tracker.onPeerJoin("p1", "u1");
	tracker.onPeerJoin("p2", "u2");
	tracker.recordPeerRtt("p1", 40);
	tracker.recordPeerRtt("p2", 80);
	tracker.recordBytesSent(512);
	tracker.recordBytesReceived("p1", 256);
	tracker.recordUserEditing("u1", "Alex", "src/app.ts");
	tracker.updateTopology({
		directPeerIds: ["p1"],
		roomPeerIds: ["p1", "p2"],
		routes: { p1: { hops: 1 }, p2: { hops: 2 } },
		stats: {
			messagesSent: 10,
			messagesReceived: 8,
			messagesForwarded: 3,
			duplicatesDropped: 1,
			signatureFailures: 0,
		},
	});

	// Duplicate errors coalesce into a single entry with bumped count
	tracker.recordError("relay-failed", "Relay down");
	tracker.recordError("relay-failed", "Relay down");

	// Malformed packet quarantine after 8 bad packets from same peer
	let quarantinedAt = -1;
	for (let i = 1; i <= 10; i++) {
		const res = tracker.recordMalformed("p2");
		if (res.quarantinedNow) quarantinedAt = i;
	}
	assert.equal(quarantinedAt, 8);
	assert.equal(tracker.isPeerQuarantined("p2"), true);

	const snap = tracker.getSnapshot(false);
	assert.equal(snap.avgRttMs, 60);
	assert.equal(snap.minRttMs, 40);
	assert.equal(snap.maxRttMs, 80);
	assert.equal(snap.bytesSent, 512);
	assert.equal(snap.bytesReceived, 256);
	assert.equal(snap.quarantinedPeers, 1);
	assert.equal(snap.topology.directPeers, 1);
	assert.equal(snap.topology.relayedPeers, 1);
	assert.equal(snap.topology.maxHops, 2);
	assert.equal(snap.activeEditors.includes("u1"), true);
	const relayErr = snap.recentErrors.find((e) => e.code === "relay-failed");
	assert.ok(relayErr);
	assert.equal(relayErr.count, 2);

	const report = tracker.buildDiagnosticsReport({
		strategy: "nostr",
		connectionState: "connected",
		peerCount: 2,
		zeroStorage: true,
		offlineCacheEnabled: false,
	});
	assert.match(report, /RAM-only/);
	assert.doesNotMatch(report, /AL-/);

	tracker.onPeerLeave("p1");
	assert.equal(tracker.getSnapshot(false).activeEditors.includes("u1"), false);
});

test("crypto: pure-JS SHA-256 matches node:crypto across lengths & UTF-8", () => {
	const vectors = [
		"",
		"abc",
		"acode-liveshare:room-topic:v2:0123456789abcdef0123456789abcdef",
		"hello 🌍 unicode — multi-block test ".repeat(5),
	];
	for (const input of vectors) {
		const expected = createHash("sha256").update(input, "utf8").digest("hex");
		assert.equal(sha256Hex(input), expected, `SHA-256 mismatch for length ${input.length}`);
	}
});

test("crypto: PeerRateLimiter enforces burst and refills over time", () => {
	const rl = new PeerRateLimiter(10, 3);
	assert.equal(rl.allow("peer1", 1000), true);
	assert.equal(rl.allow("peer1", 1000), true);
	assert.equal(rl.allow("peer1", 1000), true);
	assert.equal(rl.allow("peer1", 1000), false);
	// Different peer has independent bucket
	assert.equal(rl.allow("peer2", 1000), true);
	// After 200ms at 10/s, 2 tokens refilled
	assert.equal(rl.allow("peer1", 1200), true);
	assert.equal(rl.allow("peer1", 1200), true);
	assert.equal(rl.allow("peer1", 1200), false);
});

async function runAsyncTests(): Promise<void> {
	const credsA = generateInviteCredentials();
	const credsB = generateInviteCredentials();
	const cipherA = new RoomCipher(credsA.hex, credsA.roomId);
	const cipherPeer = new RoomCipher(credsA.hex, credsA.roomId);
	const cipherWrongKey = new RoomCipher(credsB.hex, credsA.roomId);
	const cipherWrongRoom = new RoomCipher(credsA.hex, credsB.roomId);

	const plain = new TextEncoder().encode("secret collaborative edit 🚀");
	const sealed1 = await cipherA.seal(plain);
	const sealed2 = await cipherA.seal(plain);
	assert.ok(sealed1.byteLength >= ENVELOPE_MIN_BYTES + plain.byteLength);
	assert.notDeepEqual(sealed1, sealed2); // fresh random IV per message

	const opened = await cipherPeer.open(sealed1);
	assert.equal(opened.ok, true);
	if (opened.ok) {
		assert.deepEqual(opened.plaintext, plain);
	}

	// Wrong key, wrong room (AAD), tampered ciphertext, bad version, truncated
	assert.deepEqual(await cipherWrongKey.open(sealed1), { ok: false, reason: "decrypt-failed" });
	assert.deepEqual(await cipherWrongRoom.open(sealed1), { ok: false, reason: "decrypt-failed" });

	const tamperedCt = new Uint8Array(sealed1);
	tamperedCt[tamperedCt.length - 1] ^= 0xff;
	assert.deepEqual(await cipherPeer.open(tamperedCt), { ok: false, reason: "decrypt-failed" });

	// Chunked E2EE (0x03): out-of-order delivery, duplicate ignore, cross-version AAD check, peer cleanup
	const bigPayload = new TextEncoder().encode("unlimited-chunk-data-".repeat(250));
	const chunkSize = 1024;
	const totalChunks = Math.ceil(bigPayload.byteLength / chunkSize);
	const transferId = 0x1234abcd;
	const sealedChunks: Uint8Array[] = [];
	for (let i = 0; i < totalChunks; i++) {
		const slice = bigPayload.subarray(i * chunkSize, Math.min(bigPayload.byteLength, (i + 1) * chunkSize));
		sealedChunks.push(await cipherA.sealChunk(transferId, i, totalChunks, slice));
	}
	// Single-frame open() must reject chunk frame (0x03) — prevents cross-frame confusion
	assert.deepEqual(await cipherPeer.open(sealedChunks[0]), { ok: false, reason: "bad-version" });
	// Tampered chunk rejected
	const badChunk = new Uint8Array(sealedChunks[0]);
	badChunk[badChunk.length - 1] ^= 0xaa;
	assert.deepEqual(await cipherPeer.openAny(badChunk), { ok: false, reason: "decrypt-failed" });

	const reassembler = new ChunkReassembler();
	// Feed in reverse order + duplicate
	let assembled: Uint8Array | null = null;
	for (let i = totalChunks - 1; i >= 0; i--) {
		const dec = await cipherPeer.openAny(sealedChunks[i]);
		assert.equal(dec.ok && dec.kind === "chunk", true);
		if (dec.ok && dec.kind === "chunk") {
			if (i === totalChunks - 1) {
				const dup = reassembler.push("peerX", dec);
				assert.equal(dup.status, "pending");
				const dup2 = reassembler.push("peerX", dec);
				assert.equal(dup2.status, "pending");
				continue;
			}
			const res = reassembler.push("peerX", dec);
			if (res.status === "complete") assembled = res.payload;
		}
	}
	assert.ok(assembled);
	assert.deepEqual(assembled, bigPayload);
	assert.equal(reassembler.activeCount, 0);

	// Peer cleanup evicts incomplete transfers
	const dec0 = await cipherPeer.openAny(sealedChunks[0]);
	if (dec0.ok && dec0.kind === "chunk") {
		reassembler.push("peerDrop", { ...dec0, transferId: 999 });
		assert.equal(reassembler.activeCount, 1);
		reassembler.deletePeer("peerDrop");
		assert.equal(reassembler.activeCount, 0);
	}

	// Native gzip compression helper: skips tiny payloads, compresses large text, handles corrupt safely
	const tiny = new TextEncoder().encode("tiny-edit");
	assert.equal(await maybeGzipCompress(tiny), tiny);
	const compressible = new TextEncoder().encode("export function helloWorld() { return 42; }\n".repeat(600));
	const gz = await maybeGzipCompress(compressible);
	if (typeof CompressionStream === "function") {
		assert.equal(isGzipPayload(gz), true);
		assert.ok(gz.byteLength < compressible.byteLength * 0.25);
		const inflated = await maybeGzipDecompress(gz);
		assert.ok(inflated);
		assert.deepEqual(inflated, compressible);
		const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x01]);
		assert.equal(await maybeGzipDecompress(corrupt), null);
	}

	// Custom TURN parser
	assert.deepEqual(parseCustomTurnConfig(""), []);
	assert.deepEqual(parseCustomTurnConfig("not-a-turn-url"), []);
	const parsedTurns = parseCustomTurnConfig("turn:u1:p1@relay.example.com:3478, turns:t.example.com:5349");
	assert.equal(parsedTurns.length, 2);
	assert.equal(parsedTurns[0].urls, "turn:relay.example.com:3478");
	assert.equal(parsedTurns[0].username, "u1");
	assert.equal(parsedTurns[0].credential, "p1");
	assert.equal(parsedTurns[1].urls, "turns:t.example.com:5349");

	const tamperedIv = new Uint8Array(sealed1);
	tamperedIv[2] ^= 0x01;
	assert.deepEqual(await cipherPeer.open(tamperedIv), { ok: false, reason: "decrypt-failed" });

	const badVer = new Uint8Array(sealed1);
	badVer[0] = 0x99;
	assert.deepEqual(await cipherPeer.open(badVer), { ok: false, reason: "bad-version" });

	assert.deepEqual(await cipherPeer.open(new Uint8Array(10)), { ok: false, reason: "too-short" });

	// End-to-end encrypted Y.Doc sync convergence
	const doc1 = new Y.Doc();
	const doc2 = new Y.Doc();
	doc1.getMap<Y.Text>("files").set("a.ts", new Y.Text("const x = 1;"));
	const step1Enc = await cipherA.seal(encodeSyncStep1(doc2));
	const step1Dec = await cipherPeer.open(step1Enc);
	assert.equal(step1Dec.ok, true);
	if (step1Dec.ok) {
		const res = handleSyncMessage(doc1, step1Dec.plaintext, REMOTE_ORIGIN);
		assert.ok(res.reply);
		const step2Enc = await cipherA.seal(res.reply);
		const step2Dec = await cipherPeer.open(step2Enc);
		assert.equal(step2Dec.ok, true);
		if (step2Dec.ok) {
			handleSyncMessage(doc2, step2Dec.plaintext, REMOTE_ORIGIN);
		}
	}
	assert.equal(doc2.getMap<Y.Text>("files").get("a.ts")?.toString(), "const x = 1;");
	doc1.destroy();
	doc2.destroy();

	passed++;
	console.log("  PASS  crypto: AES-256-GCM+HKDF E2EE envelope, tamper & AAD rejection, and Yjs sync");
	test("smartFiles: GitIgnoreMatcher handles comments, globs, dirs, and negation", () => {
	const gi = new GitIgnoreMatcher();
	gi.addFile("", [
		"# comment",
		"logs/",
		"*.log",
		"/root-only.txt",
		"temp/**/*.tmp",
		"!important.log",
	].join("\n"));

	assert.equal(gi.isIgnored("logs", true), true);
	assert.equal(gi.isIgnored("logs/error.txt", false), true);
	assert.equal(gi.isIgnored("src/debug.log", false), true);
	assert.equal(gi.isIgnored("important.log", false), false);
	assert.equal(gi.isIgnored("root-only.txt", false), true);
	assert.equal(gi.isIgnored("src/root-only.txt", false), false);
	assert.equal(gi.isIgnored("temp/a/b/c.tmp", false), true);
	assert.equal(gi.isIgnored("src/app.ts", false), false);

	// Subdirectory .gitignore only scopes to that subtree
	gi.addFile("packages/web", "generated/\n");
	assert.equal(gi.isIgnored("packages/web/generated/out.js", false), true);
	assert.equal(gi.isIgnored("generated/keep.js", false), false);
});

test("treeModel: builds sorted folder-first tree with recursive counts and sizes", () => {
	const tree = buildFileTree([
		{ path: "README.md", byteLength: 100 },
		{ path: "src/ui/app.ts", byteLength: 400 },
		{ path: "src/index.ts", byteLength: 200 },
		{ path: "assets/logo.svg", byteLength: 300 },
	]);
	assert.equal(tree.length, 3);
	assert.equal(tree[0].kind, "folder");
	assert.equal(tree[0].name, "assets");
	assert.equal(tree[1].kind, "folder");
	assert.equal(tree[1].name, "src");
	if (tree[1].kind === "folder") {
		assert.equal(tree[1].fileCount, 2);
		assert.equal(tree[1].totalBytes, 600);
		assert.equal(tree[1].children[0].kind, "folder");
		assert.equal(tree[1].children[0].name, "ui");
		assert.equal(tree[1].children[1].kind, "file");
		assert.equal(tree[1].children[1].name, "index.ts");
	}
	assert.equal(tree[2].kind, "file");
	assert.equal(tree[2].name, "README.md");
	assert.equal(countAllFolders(tree), 3);
	assert.deepEqual(collectParentDirs("src/ui/app.ts"), ["src", "src/ui"]);
});

test("workspaceSync: fingerprints, diffing, same-folder matching & safe folder names", () => {
	const base = fingerprintFromContentMap([
		{ path: "src/index.ts", content: "console.log(1);" },
		{ path: "README.md", content: "# App" },
	]);
	const exactCopy = fingerprintFromContentMap([
		{ path: "README.md", content: "# App" },
		{ path: "src/index.ts", content: "console.log(1);" },
	]);
	assert.equal(base.fingerprint.structureHash, exactCopy.fingerprint.structureHash);
	assert.equal(base.fingerprint.contentHash, exactCopy.fingerprint.contentHash);
	assert.equal(
		compareWorkspaceMatch(base.fingerprint, exactCopy.fingerprint, diffWorkspaces(base.hashes, exactCopy.hashes)).status,
		"matched",
	);

	// Same structure, modified file
	const modified = fingerprintFromContentMap([
		{ path: "src/index.ts", content: "console.log(2);" },
		{ path: "README.md", content: "# App" },
	]);
	const modDiff = diffWorkspaces(base.hashes, modified.hashes);
	assert.deepEqual(modDiff.modified, ["src/index.ts"]);
	assert.deepEqual(modDiff.unchanged, ["README.md"]);
	assert.equal(hasWriteWork(modDiff), true);
	assert.equal(
		compareWorkspaceMatch(base.fingerprint, modified.fingerprint, modDiff).status,
		"same-structure",
	);

	// Different folder (<50% overlap)
	const other = fingerprintFromContentMap([
		{ path: "lib/a.py", content: "x = 1" },
		{ path: "lib/b.py", content: "y = 2" },
		{ path: "setup.py", content: "" },
	]);
	const otherDiff = diffWorkspaces(base.hashes, other.hashes);
	assert.equal(
		compareWorkspaceMatch(base.fingerprint, other.fingerprint, otherDiff).status,
		"different",
	);

	assert.equal(sanitizeFolderName("my/bad:project*name?"), "my-bad-project-name-");
	assert.equal(sanitizeFolderName(".."), "live-code-project");
});

	// Regression test: RoomSession constructor must NEVER fire onSnapshot synchronously
	// before `const session = new RoomSession(...)` finishes assigning (TDZ crash fix).
	const testCreds = generateInviteCredentials();
	let syncCallbackFired = false;
	const createdSession = new RoomSession({
		credentials: testCreds,
		isCreator: true,
		displayName: "Host",
		signalingMode: "nostr",
		zeroStorage: true,
		onSnapshot: () => {
			syncCallbackFired = true;
			// Accessing `createdSession` here would throw TDZ if called synchronously
			assert.ok(createdSession instanceof RoomSession);
		},
	});
	assert.equal(syncCallbackFired, false, "onSnapshot must not fire synchronously inside constructor");
	assert.equal(createdSession.getSnapshot().isCreator, true);

	// Verify unlimited file count via byte-aware batched uploads (>200 files) with progress & cancel
	const manyFiles = Array.from({ length: 225 }, (_, i) => ({
		path: `src/mod_${i}.ts`,
		content: `export const id = ${i};\n`,
	}));
	const progressCalls: Array<[number, number]> = [];
	const addedAll = await createdSession.addSharedFilesBatched(manyFiles, {
		maxBatchFiles: 25,
		maxBatchBytes: 256 * 1024,
		delayMs: 0,
		onProgress: (done, total) => progressCalls.push([done, total]),
	});
	assert.equal(addedAll.length, 225);
	assert.equal(createdSession.getExistingPaths().size, 225);
	assert.ok(progressCalls.length >= 9);
	assert.deepEqual(progressCalls[progressCalls.length - 1], [225, 225]);

	const cancelFiles = Array.from({ length: 60 }, (_, i) => ({
		path: `extra/file_${i}.ts`,
		content: `export const extra = ${i};\n`,
	}));
	let seenBatch = 0;
	const addedPartial = await createdSession.addSharedFilesBatched(cancelFiles, {
		maxBatchFiles: 20,
		delayMs: 0,
		onProgress: () => {
			seenBatch++;
		},
		shouldCancel: () => seenBatch >= 1,
	});
	assert.equal(addedPartial.length, 20);

	// Cached file list stays identical until files mutate; room lock toggles cleanly
	const fl1 = createdSession.getFileList();
	const fl2 = createdSession.getFileList();
	assert.equal(fl1, fl2);
	assert.equal(createdSession.isRoomLocked(), false);
	createdSession.setRoomLocked(true);
	assert.equal(createdSession.isRoomLocked(), true);
	createdSession.setRoomLocked(false);
	assert.equal(createdSession.isRoomLocked(), false);

	await createdSession.destroy();
	passed++;
	console.log("  PASS  session: instant construction, zero TDZ crash, unlimited batched upload & cancel");

	console.log(`\nAll ${passed} self-checks passed.`);
}

void runAsyncTests();
