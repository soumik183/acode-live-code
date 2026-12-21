/**
 * Cryptographic primitives for Acode Live Share:
 * 1. Pure-JS SHA-256 (synchronous domain-separated credential derivation).
 * 2. RoomCipher: Application-layer E2EE envelope (HKDF-SHA256 → AES-256-GCM)
 *    with random 96-bit IVs and room-bound AAD, protecting Yjs payloads even
 *    across multi-hop overlay relay peers.
 * 3. PeerRateLimiter: Per-peer inbound flood guard.
 */

export const ENVELOPE_VERSION = 0x02;
export const ENVELOPE_CHUNK_VERSION = 0x03;
export const ENVELOPE_IV_BYTES = 12;
export const ENVELOPE_TAG_BYTES = 16;
export const ENVELOPE_HEADER_BYTES = 1 + ENVELOPE_IV_BYTES;
export const ENVELOPE_MIN_BYTES = ENVELOPE_HEADER_BYTES + ENVELOPE_TAG_BYTES;
export const CHUNK_HEADER_BYTES = 12; // transferId(u32) + index(u32) + total(u32)
export const CHUNK_PLAINTEXT_BYTES = 192 * 1024; // 192 KB per wire chunk (keeps WebRTC fast & unlimited)
export const MAX_RECEIVE_PAYLOAD_BYTES = 12 * 1024 * 1024; // Per-frame wire cap (chunks reassemble unlimited payloads)
export const CHUNK_TRANSFER_TTL_MS = 60_000;
export const MAX_CONCURRENT_TRANSFERS_PER_PEER = 16;
export const GZIP_THRESHOLD_BYTES = 16 * 1024; // Compress payloads >= 16 KB when native CompressionStream is available

const HKDF_SALT = new TextEncoder().encode("acode-liveshare:e2ee-salt:v2");
const HKDF_INFO = new TextEncoder().encode("acode-liveshare:yjs-payload:v2");
const textEncoder = new TextEncoder();

export function isGzipPayload(data: Uint8Array): boolean {
	return data.byteLength >= 10 && data[0] === 0x1f && data[1] === 0x8b;
}

function getCompressionCtor(name: "CompressionStream" | "DecompressionStream"): (new (format: "gzip") => {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}) | null {
	try {
		const ctor = (globalThis as Record<string, unknown>)[name];
		return typeof ctor === "function" ? (ctor as new (format: "gzip") => {
			readable: ReadableStream<Uint8Array>;
			writable: WritableStream<Uint8Array>;
		}) : null;
	} catch {
		return null;
	}
}

async function pipeStreamBytes(
	stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
	input: Uint8Array,
): Promise<Uint8Array> {
	const writer = stream.writable.getWriter();
	const copy = new Uint8Array(input.byteLength);
	copy.set(input);
	const writePromise = writer.write(copy).then(() => writer.close());
	// Prevent unhandled rejection if reader fails first on corrupt input
	writePromise.catch(() => {});
	const reader = stream.readable.getReader();
	const chunks: Uint8Array[] = [];
	let totalLen = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				chunks.push(value);
				totalLen += value.byteLength;
			}
		}
		await writePromise;
	} catch (err) {
		void writer.abort().catch(() => {});
		void reader.cancel().catch(() => {});
		throw err;
	}
	const out = new Uint8Array(totalLen);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

/**
 * Compresses large payloads using native gzip (zero bundle cost).
 * Returns the original bytes untouched if below threshold, unsupported, or not smaller.
 */
export async function maybeGzipCompress(data: Uint8Array): Promise<Uint8Array> {
	if (data.byteLength < GZIP_THRESHOLD_BYTES) return data;
	const Ctor = getCompressionCtor("CompressionStream");
	if (!Ctor) return data;
	try {
		const compressed = await pipeStreamBytes(new Ctor("gzip"), data);
		if (
			compressed.byteLength > 0 &&
			compressed.byteLength < data.byteLength * 0.88 &&
			isGzipPayload(compressed)
		) {
			return compressed;
		}
		return data;
	} catch {
		return data;
	}
}

/**
 * Decompresses gzip payloads (magic bytes 0x1f 0x8b).
 * Returns `null` if decompression fails or API is unavailable.
 */
export async function maybeGzipDecompress(data: Uint8Array): Promise<Uint8Array | null> {
	if (!isGzipPayload(data)) return data;
	const Ctor = getCompressionCtor("DecompressionStream");
	if (!Ctor) return null;
	try {
		return await pipeStreamBytes(new Ctor("gzip"), data);
	} catch {
		return null;
	}
}

export function createTransferId(): number {
	const buf = new Uint32Array(1);
	if (globalThis.crypto?.getRandomValues) {
		globalThis.crypto.getRandomValues(buf);
		return buf[0] >>> 0;
	}
	return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

// --- Compact FIPS 180-4 SHA-256 (for synchronous domain separation) ---

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
	return (x >>> n) | (x << (32 - n));
}

export function sha256Hex(input: string): string {
	const msg = textEncoder.encode(input);
	const len = msg.length;
	const bitLen = len * 8;
	// Pad to 56 mod 64 bytes, plus 8-byte big-endian bit length
	const paddedLen = Math.ceil((len + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(msg);
	padded[len] = 0x80;

	const view = new DataView(padded.buffer);
	const highBits = Math.floor(bitLen / 0x100000000);
	const lowBits = bitLen >>> 0;
	view.setUint32(paddedLen - 8, highBits, false);
	view.setUint32(paddedLen - 4, lowBits, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i++) {
			const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i++) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7]
		.map((v) => v.toString(16).padStart(8, "0"))
		.join("");
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
	const clean = hex.trim().toLowerCase();
	if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
		throw new Error("Invalid hex secret");
	}
	const buf = new ArrayBuffer(clean.length / 2);
	const out = new Uint8Array(buf);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export type OpenEnvelopeResult =
	| { ok: true; plaintext: Uint8Array }
	| { ok: false; reason: "too-short" | "too-large" | "bad-version" | "decrypt-failed" };

export type OpenAnyEnvelopeResult =
	| { ok: true; kind: "single"; plaintext: Uint8Array }
	| {
			ok: true;
			kind: "chunk";
			transferId: number;
			index: number;
			total: number;
			data: Uint8Array;
	  }
	| { ok: false; reason: "too-short" | "too-large" | "bad-version" | "decrypt-failed" };

/**
 * Application-layer AES-256-GCM envelope bound to a single room via HKDF-SHA256
 * and room-specific AAD. All keys are marked non-extractable.
 * Supports both single frames (0x02) and unlimited-size chunked frames (0x03).
 */
export class RoomCipher {
	private readonly keyPromise: Promise<CryptoKey>;
	private readonly aad: Uint8Array<ArrayBuffer>;
	private readonly chunkAad: Uint8Array<ArrayBuffer>;

	constructor(secretHex: string, roomId: string) {
		const rawAad = textEncoder.encode(`acode-liveshare:aad:v2:${roomId}`);
		const aadBuf = new ArrayBuffer(rawAad.byteLength);
		const aad = new Uint8Array(aadBuf);
		aad.set(rawAad);
		this.aad = aad;

		const rawChunkAad = textEncoder.encode(`acode-liveshare:aad:v3-chunk:${roomId}`);
		const chunkAadBuf = new ArrayBuffer(rawChunkAad.byteLength);
		const chunkAad = new Uint8Array(chunkAadBuf);
		chunkAad.set(rawChunkAad);
		this.chunkAad = chunkAad;

		this.keyPromise = RoomCipher.deriveKey(secretHex);
		// Prevent unhandled rejection if caller checks later
		this.keyPromise.catch(() => {});
	}

	private static async deriveKey(secretHex: string): Promise<CryptoKey> {
		const subtle = globalThis.crypto?.subtle;
		if (!subtle) {
			throw new Error("WebCrypto SubtleCrypto is unavailable");
		}
		const ikm = hexToBytes(secretHex);
		const baseKey = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
		// Best-effort zeroing of raw secret buffer
		ikm.fill(0);

		const saltBuf = new ArrayBuffer(HKDF_SALT.byteLength);
		const salt = new Uint8Array(saltBuf);
		salt.set(HKDF_SALT);

		const infoBuf = new ArrayBuffer(HKDF_INFO.byteLength);
		const info = new Uint8Array(infoBuf);
		info.set(HKDF_INFO);

		return subtle.deriveKey(
			{
				name: "HKDF",
				hash: "SHA-256",
				salt,
				info,
			},
			baseKey,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	}

	async ready(): Promise<void> {
		await this.keyPromise;
	}

	async seal(plaintext: Uint8Array): Promise<Uint8Array> {
		return this.sealWithVersion(ENVELOPE_VERSION, this.aad, plaintext);
	}

	async sealChunk(
		transferId: number,
		index: number,
		total: number,
		chunk: Uint8Array,
	): Promise<Uint8Array> {
		const framed = new Uint8Array(CHUNK_HEADER_BYTES + chunk.byteLength);
		const view = new DataView(framed.buffer, framed.byteOffset, framed.byteLength);
		view.setUint32(0, transferId >>> 0, false);
		view.setUint32(4, index >>> 0, false);
		view.setUint32(8, total >>> 0, false);
		framed.set(chunk, CHUNK_HEADER_BYTES);
		return this.sealWithVersion(ENVELOPE_CHUNK_VERSION, this.chunkAad, framed);
	}

	private async sealWithVersion(
		version: number,
		aad: Uint8Array<ArrayBuffer>,
		plaintext: Uint8Array,
	): Promise<Uint8Array> {
		const key = await this.keyPromise;
		const ivBuf = new ArrayBuffer(ENVELOPE_IV_BYTES);
		const iv = new Uint8Array(ivBuf);
		globalThis.crypto.getRandomValues(iv);

		const ptBuf = new ArrayBuffer(plaintext.byteLength);
		const pt = new Uint8Array(ptBuf);
		pt.set(plaintext);

		const ciphertext = new Uint8Array(
			await globalThis.crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
				key,
				pt,
			),
		);

		const frame = new Uint8Array(1 + ENVELOPE_IV_BYTES + ciphertext.byteLength);
		frame[0] = version;
		frame.set(iv, 1);
		frame.set(ciphertext, ENVELOPE_HEADER_BYTES);
		return frame;
	}

	async open(
		payload: Uint8Array | ArrayBuffer | ArrayBufferView,
	): Promise<OpenEnvelopeResult> {
		const res = await this.openAny(payload);
		if (!res.ok) return res;
		if (res.kind !== "single") return { ok: false, reason: "bad-version" };
		return { ok: true, plaintext: res.plaintext };
	}

	async openAny(
		payload: Uint8Array | ArrayBuffer | ArrayBufferView,
	): Promise<OpenAnyEnvelopeResult> {
		const bytes =
			payload instanceof Uint8Array
				? payload
				: payload instanceof ArrayBuffer
					? new Uint8Array(payload)
					: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);

		if (bytes.byteLength < ENVELOPE_MIN_BYTES) {
			return { ok: false, reason: "too-short" };
		}
		if (bytes.byteLength > MAX_RECEIVE_PAYLOAD_BYTES) {
			return { ok: false, reason: "too-large" };
		}
		const version = bytes[0];
		if (version !== ENVELOPE_VERSION && version !== ENVELOPE_CHUNK_VERSION) {
			return { ok: false, reason: "bad-version" };
		}

		try {
			const key = await this.keyPromise;
			const ivBuf = new ArrayBuffer(ENVELOPE_IV_BYTES);
			const iv = new Uint8Array(ivBuf);
			iv.set(bytes.subarray(1, ENVELOPE_HEADER_BYTES));

			const ctLen = bytes.byteLength - ENVELOPE_HEADER_BYTES;
			const ctBuf = new ArrayBuffer(ctLen);
			const ct = new Uint8Array(ctBuf);
			ct.set(bytes.subarray(ENVELOPE_HEADER_BYTES));

			const aad = version === ENVELOPE_CHUNK_VERSION ? this.chunkAad : this.aad;
			const plain = new Uint8Array(
				await globalThis.crypto.subtle.decrypt(
					{ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
					key,
					ct,
				),
			);

			if (version === ENVELOPE_VERSION) {
				return { ok: true, kind: "single", plaintext: plain };
			}

			if (plain.byteLength < CHUNK_HEADER_BYTES) {
				return { ok: false, reason: "too-short" };
			}
			const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
			const transferId = view.getUint32(0, false);
			const index = view.getUint32(4, false);
			const total = view.getUint32(8, false);
			if (total < 1 || index >= total) {
				return { ok: false, reason: "decrypt-failed" };
			}
			return {
				ok: true,
				kind: "chunk",
				transferId,
				index,
				total,
				data: plain.subarray(CHUNK_HEADER_BYTES),
			};
		} catch {
			return { ok: false, reason: "decrypt-failed" };
		}
	}
}

interface PendingChunkTransfer {
	total: number;
	chunks: Map<number, Uint8Array>;
	totalBytes: number;
	updatedAt: number;
}

export type ReassembleResult =
	| { status: "pending"; received: number; total: number }
	| { status: "complete"; payload: Uint8Array; total: number }
	| { status: "invalid" };

/**
 * Reassembles authenticated E2EE chunk frames (0x03) of arbitrary total size.
 * Safe against duplicates, out-of-order delivery, stale leaks, and per-peer spam.
 */
export class ChunkReassembler {
	private transfers = new Map<string, PendingChunkTransfer>();
	private readonly ttlMs: number;
	private readonly maxPerPeer: number;

	constructor(
		ttlMs = CHUNK_TRANSFER_TTL_MS,
		maxPerPeer = MAX_CONCURRENT_TRANSFERS_PER_PEER,
	) {
		this.ttlMs = ttlMs;
		this.maxPerPeer = maxPerPeer;
	}

	push(
		peerId: string,
		frame: { transferId: number; index: number; total: number; data: Uint8Array },
		now: number = Date.now(),
	): ReassembleResult {
		if (
			!Number.isInteger(frame.total) ||
			!Number.isInteger(frame.index) ||
			frame.total < 1 ||
			frame.index < 0 ||
			frame.index >= frame.total
		) {
			return { status: "invalid" };
		}

		this.pruneExpired(now);
		const key = `${peerId}:${frame.transferId >>> 0}`;
		let entry = this.transfers.get(key);
		if (entry) {
			if (entry.total !== frame.total) {
				this.transfers.delete(key);
				return { status: "invalid" };
			}
		} else {
			this.evictPeerOverflow(peerId);
			entry = {
				total: frame.total,
				chunks: new Map(),
				totalBytes: 0,
				updatedAt: now,
			};
			this.transfers.set(key, entry);
		}

		entry.updatedAt = now;
		if (!entry.chunks.has(frame.index)) {
			entry.chunks.set(frame.index, frame.data);
			entry.totalBytes += frame.data.byteLength;
		}

		if (entry.chunks.size < entry.total) {
			return { status: "pending", received: entry.chunks.size, total: entry.total };
		}

		const out = new Uint8Array(entry.totalBytes);
		let offset = 0;
		for (let i = 0; i < entry.total; i++) {
			const part = entry.chunks.get(i);
			if (!part) {
				this.transfers.delete(key);
				return { status: "invalid" };
			}
			out.set(part, offset);
			offset += part.byteLength;
		}
		this.transfers.delete(key);
		return { status: "complete", payload: out, total: entry.total };
	}

	private pruneExpired(now: number): void {
		for (const [key, entry] of this.transfers) {
			if (now - entry.updatedAt > this.ttlMs) {
				this.transfers.delete(key);
			}
		}
	}

	private evictPeerOverflow(peerId: string): void {
		const prefix = `${peerId}:`;
		let count = 0;
		let oldestKey: string | null = null;
		let oldestTs = Infinity;
		for (const [key, entry] of this.transfers) {
			if (!key.startsWith(prefix)) continue;
			count++;
			if (entry.updatedAt < oldestTs) {
				oldestTs = entry.updatedAt;
				oldestKey = key;
			}
		}
		if (count >= this.maxPerPeer && oldestKey) {
			this.transfers.delete(oldestKey);
		}
	}

	deletePeer(peerId: string): void {
		const prefix = `${peerId}:`;
		for (const key of this.transfers.keys()) {
			if (key.startsWith(prefix)) {
				this.transfers.delete(key);
			}
		}
	}

	clear(): void {
		this.transfers.clear();
	}

	get activeCount(): number {
		return this.transfers.size;
	}
}

/**
 * Simple per-peer token-bucket rate limiter to prevent inbound sync floods.
 */
export class PeerRateLimiter {
	private readonly refillPerSec: number;
	private readonly burst: number;
	private buckets = new Map<string, { tokens: number; lastTs: number }>();

	constructor(refillPerSec = 240, burst = 512) {
		this.refillPerSec = refillPerSec;
		this.burst = burst;
	}

	allow(peerId: string, now: number = Date.now()): boolean {
		let bucket = this.buckets.get(peerId);
		if (!bucket) {
			bucket = { tokens: this.burst - 1, lastTs: now };
			this.buckets.set(peerId, bucket);
			return true;
		}
		const elapsedSec = Math.max(0, (now - bucket.lastTs) / 1000);
		bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.refillPerSec);
		bucket.lastTs = now;
		if (bucket.tokens < 1) {
			return false;
		}
		bucket.tokens -= 1;
		return true;
	}

	delete(peerId: string): void {
		this.buckets.delete(peerId);
	}

	clear(): void {
		this.buckets.clear();
	}
}
