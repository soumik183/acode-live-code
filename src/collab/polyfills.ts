/**
 * Minimal runtime shims for ES2022–ES2024 APIs used by Trystero 0.27 on older
 * Android WebViews (build target is chrome90). No-ops on modern engines.
 */

export function installWebViewPolyfills(): void {
	// Object.hasOwn (Chrome 93+)
	if (typeof (Object as unknown as { hasOwn?: unknown }).hasOwn !== "function") {
		Object.defineProperty(Object, "hasOwn", {
			value: (target: object, key: PropertyKey): boolean =>
				Object.prototype.hasOwnProperty.call(target, key),
			configurable: true,
			writable: true,
		});
	}

	// Promise.withResolvers (Chrome 119+)
	const promiseCtor = Promise as typeof Promise & {
		withResolvers?: <T>() => {
			promise: Promise<T>;
			resolve: (value: T | PromiseLike<T>) => void;
			reject: (reason?: unknown) => void;
		};
	};
	if (typeof promiseCtor.withResolvers !== "function") {
		promiseCtor.withResolvers = function <T>() {
			let resolve!: (value: T | PromiseLike<T>) => void;
			let reject!: (reason?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
	}

	// AbortSignal.any (Chrome 116+)
	if (
		typeof AbortSignal !== "undefined" &&
		typeof AbortController !== "undefined" &&
		typeof (AbortSignal as unknown as { any?: unknown }).any !== "function"
	) {
		Object.defineProperty(AbortSignal, "any", {
			value: (signals: Iterable<AbortSignal>): AbortSignal => {
				const controller = new AbortController();
				const list = Array.from(signals);
				const cleanupFns: Array<() => void> = [];
				const cleanup = () => {
					for (const fn of cleanupFns) fn();
					cleanupFns.length = 0;
				};
				for (const sig of list) {
					if (sig.aborted) {
						controller.abort(sig.reason);
						return controller.signal;
					}
					const onAbort = () => {
						cleanup();
						controller.abort(sig.reason);
					};
					sig.addEventListener("abort", onAbort, { once: true });
					cleanupFns.push(() => sig.removeEventListener("abort", onAbort));
				}
				return controller.signal;
			},
			configurable: true,
			writable: true,
		});
	}

	// crypto.randomUUID (Chrome 92+)
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.getRandomValues === "function" &&
		typeof crypto.randomUUID !== "function"
	) {
		Object.defineProperty(crypto, "randomUUID", {
			value: (): `${string}-${string}-${string}-${string}-${string}` => {
				const bytes = new Uint8Array(16);
				crypto.getRandomValues(bytes);
				bytes[6] = (bytes[6] & 0x0f) | 0x40;
				bytes[8] = (bytes[8] & 0x3f) | 0x80;
				const hex = Array.from(bytes, (b) =>
					b.toString(16).padStart(2, "0"),
				).join("");
				return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
			},
			configurable: true,
			writable: true,
		});
	}
}

installWebViewPolyfills();
