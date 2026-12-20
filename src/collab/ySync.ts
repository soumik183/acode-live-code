import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";

export const LOCAL_ORIGIN = Symbol("acode-live-share:local");
export const REMOTE_ORIGIN = Symbol("acode-live-share:remote");

export interface TextChangeSpec {
	from: number;
	to: number;
	insert: string;
}

export type YTextDeltaOp = {
	retain?: number;
	delete?: number;
	insert?: string | object;
};

export function encodeSyncStep1(doc: Y.Doc): Uint8Array {
	const encoder = encoding.createEncoder();
	syncProtocol.writeSyncStep1(encoder, doc);
	return encoding.toUint8Array(encoder);
}

export function encodeUpdateMessage(update: Uint8Array): Uint8Array {
	const encoder = encoding.createEncoder();
	syncProtocol.writeUpdate(encoder, update);
	return encoding.toUint8Array(encoder);
}

export interface HandleSyncResult {
	ok: boolean;
	messageType?: number;
	reply?: Uint8Array;
	error?: unknown;
}

/**
 * Applies an incoming y-protocols sync message to `doc` with REMOTE_ORIGIN.
 * Never throws on corrupt or truncated payloads.
 */
export function handleSyncMessage(
	doc: Y.Doc,
	payload: Uint8Array | ArrayBuffer | ArrayBufferView,
	origin: unknown = REMOTE_ORIGIN,
): HandleSyncResult {
	try {
		const bytes =
			payload instanceof Uint8Array
				? payload
				: payload instanceof ArrayBuffer
					? new Uint8Array(payload)
					: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);

		if (bytes.byteLength === 0) {
			return { ok: false, error: new Error("Empty sync message") };
		}

		const decoder = decoding.createDecoder(bytes);
		const encoder = encoding.createEncoder();
		let applyError: unknown = null;

		const messageType = syncProtocol.readSyncMessage(
			decoder,
			encoder,
			doc,
			origin,
			(err) => {
				applyError = err;
			},
		);

		if (applyError) {
			return { ok: false, messageType, error: applyError };
		}

		const reply =
			encoding.length(encoder) > 0
				? encoding.toUint8Array(encoder)
				: undefined;
		return { ok: true, messageType, reply };
	} catch (error) {
		return { ok: false, error };
	}
}

/**
 * Converts a Y.Text delta (Quill-style retain/delete/insert ops) into
 * non-overlapping CodeMirror 6 change specs in old-document coordinates.
 * Merges delete + insert at the same position into a single replacement spec.
 */
export function yTextDeltaToChanges(delta: readonly YTextDeltaOp[]): TextChangeSpec[] {
	const changes: TextChangeSpec[] = [];
	let pos = 0;

	for (const op of delta) {
		if (typeof op.retain === "number" && op.retain > 0) {
			pos += op.retain;
		} else if (typeof op.delete === "number" && op.delete > 0) {
			const prev = changes[changes.length - 1];
			// Merge adjacent insert + delete at the same old-doc offset so CM ranges never overlap
			if (prev && prev.from === pos && prev.to === pos) {
				prev.to = pos + op.delete;
			} else if (prev && prev.to === pos && prev.insert === "") {
				prev.to = pos + op.delete;
			} else {
				changes.push({ from: pos, to: pos + op.delete, insert: "" });
			}
			pos += op.delete;
		} else if (typeof op.insert === "string" && op.insert.length > 0) {
			const prev = changes[changes.length - 1];
			// Merge adjacent delete + insert at the exact same old-doc offset
			if (prev && prev.to === pos && prev.insert === "") {
				prev.insert = op.insert;
			} else if (prev && prev.from === pos && prev.to === pos) {
				prev.insert += op.insert;
			} else {
				changes.push({ from: pos, to: pos, insert: op.insert });
			}
		}
	}

	return changes;
}
