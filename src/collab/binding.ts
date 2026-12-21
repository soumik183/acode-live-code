import type * as Y from "yjs";
import type { YTextEvent } from "yjs";
import { LOCAL_ORIGIN, yTextDeltaToChanges, type YTextDeltaOp } from "./ySync";
import { logger } from "./logger";

const CURSOR_STYLE_ID = "com-live-code-cursor-styles";

const CURSOR_CSS = `
.als-remote-caret {
	position: relative;
	display: inline-block;
	width: 0;
	height: 1.15em;
	border-left: 2px solid var(--als-rc-color, #3b82f6);
	margin-left: -1px;
	margin-right: -1px;
	vertical-align: text-bottom;
	pointer-events: none;
	z-index: 20;
	animation: als-caret-blink 1.15s ease-in-out infinite;
}
.als-remote-caret-label {
	position: absolute;
	left: -1px;
	bottom: 100%;
	padding: 1px 5px;
	border-radius: 4px 4px 4px 0;
	background: var(--als-rc-color, #3b82f6);
	color: #ffffff;
	font-family: system-ui, -apple-system, sans-serif;
	font-size: 9.5px;
	font-weight: 700;
	line-height: 1.25;
	white-space: nowrap;
	pointer-events: none;
	user-select: none;
	box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
	opacity: 0.94;
	transform: translateY(-1px);
	max-width: 110px;
	overflow: hidden;
	text-overflow: ellipsis;
}
.als-remote-selection {
	border-radius: 2px;
	pointer-events: none;
}
@keyframes als-caret-blink {
	0%, 48% { border-left-color: var(--als-rc-color, #3b82f6); }
	52%, 100% { border-left-color: transparent; }
}
`;

function injectCursorStyles(): void {
	if (typeof document === "undefined") return;
	let style = document.getElementById(CURSOR_STYLE_ID) as HTMLStyleElement | null;
	if (!style) {
		style = document.createElement("style");
		style.id = CURSOR_STYLE_ID;
		document.head.appendChild(style);
	}
	style.textContent = CURSOR_CSS;
}

export interface CursorCallback {
	(cursorHead: number, selectionAnchor: number): void;
}

export interface RemoteEditCallback {
	(): void;
}

export interface RemoteCursor {
	userId: string;
	name: string;
	color: string;
	head: number;
	anchor: number;
}

interface CmStateModule {
	Annotation: {
		define<T>(): {
			of(value: T): unknown;
		};
	};
	StateEffect: {
		define?<T>(): {
			of(value: T): unknown;
			is?(effect: unknown): boolean;
		};
		appendConfig: {
			of(ext: unknown): unknown;
		};
	};
	StateField?: {
		define<T>(spec: {
			create(state: unknown): T;
			update(value: T, tr: CmTransaction): T;
			provide?(field: unknown): unknown;
		}): unknown;
	};
	RangeSetBuilder?: new () => {
		add(from: number, to: number, value: unknown): void;
		finish(): unknown;
	};
	Transaction: {
		remote: { of(value: boolean): unknown };
		addToHistory: { of(value: boolean): unknown };
	};
}

interface CmViewModule {
	ViewPlugin: {
		fromClass<T>(cls: new (view: CmEditorView) => T): CmViewPlugin;
	};
	Decoration?: {
		none: unknown;
		mark(spec: { class?: string; attributes?: Record<string, string> }): unknown;
		widget(spec: { widget: unknown; side?: number }): unknown;
	};
	WidgetType?: new () => {
		toDOM(): HTMLElement;
		eq(other: unknown): boolean;
		ignoreEvent(): boolean;
	};
	EditorView?: {
		decorations?: {
			from(field: unknown): unknown;
		};
	};
}

interface CmViewPlugin {}

interface CmChangeSet {
	empty: boolean;
	iterChanges(
		cb: (
			fromA: number,
			toA: number,
			fromB: number,
			toB: number,
			inserted: { toString(): string },
		) => void,
	): void;
}

interface CmTransaction {
	changes: CmChangeSet;
	docChanged: boolean;
	selection?: unknown;
	effects?: Array<{ is(def: unknown): boolean; value: unknown }>;
	annotation(type: unknown): boolean | undefined;
}

interface CmViewUpdate {
	view: CmEditorView;
	docChanged: boolean;
	selectionSet: boolean;
	transactions: readonly CmTransaction[];
}

export interface CmEditorView {
	state: {
		doc: {
			length: number;
			toString(): string;
		};
		selection?: {
			main: {
				head: number;
				anchor: number;
			};
		};
		field?(field: unknown, require?: boolean): unknown;
	};
	dispatch(spec: {
		changes?:
			| { from: number; to: number; insert: string }
			| Array<{ from: number; to: number; insert: string }>;
		effects?: unknown | unknown[];
		annotations?: unknown[];
	}): void;
	plugin(plugin: CmViewPlugin): unknown;
}

interface BindingTarget {
	view: CmEditorView;
	doc: Y.Doc;
	yText: Y.Text;
	path: string;
	readOnly?: boolean;
	onCursor?: CursorCallback;
	onRemoteEdit?: RemoteEditCallback;
}

function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace("#", "");
	if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
		return `rgba(59, 130, 246, ${alpha})`;
	}
	const r = parseInt(clean.slice(0, 2), 16);
	const g = parseInt(clean.slice(2, 4), 16);
	const b = parseInt(clean.slice(4, 6), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function loadCodeMirrorModules(): {
	state: CmStateModule;
	view: CmViewModule;
} | null {
	try {
		const state = acode.require("@codemirror/state") as unknown as CmStateModule | undefined;
		const view = acode.require("@codemirror/view") as unknown as CmViewModule | undefined;
		if (
			!state ||
			!view ||
			!state.Annotation ||
			!state.StateEffect ||
			!state.Transaction ||
			!view.ViewPlugin
		) {
			return null;
		}
		return { state, view };
	} catch {
		return null;
	}
}

export class CodeMirrorYBinding {
	private readonly stateMod: CmStateModule;
	private readonly viewMod: CmViewModule;
	private readonly remoteAnnotation: { of(value: boolean): unknown };
	private readonly plugin: CmViewPlugin;

	// Live remote cursor decoration extension (gracefully optional if CM6 misses APIs)
	private readonly cursorEffect: { of(value: RemoteCursor[]): unknown } | null = null;
	private readonly cursorField: unknown = null;
	private readonly cursorExtension: unknown = null;
	private readonly createCaretWidget: ((name: string, color: string) => unknown) | null = null;
	private readonly supportsCursors: boolean = false;

	private target: BindingTarget | null = null;
	private yObserver: ((event: YTextEvent) => void) | null = null;
	private applyingRemote = false;
	private lastYLength = 0;
	private lastCursorKey = "";

	constructor(stateMod: CmStateModule, viewMod: CmViewModule) {
		this.stateMod = stateMod;
		this.viewMod = viewMod;
		this.remoteAnnotation = stateMod.Annotation.define<boolean>();

		const self = this;
		this.plugin = viewMod.ViewPlugin.fromClass(
			class LiveCodeObserver {
				update(update: CmViewUpdate): void {
					self.handleViewUpdate(update);
				}
			},
		);

		// Build live remote cursor/selection StateField using Acode's runtime CM6 classes
		if (
			stateMod.StateEffect.define &&
			stateMod.StateField &&
			stateMod.RangeSetBuilder &&
			viewMod.Decoration &&
			viewMod.WidgetType &&
			viewMod.EditorView?.decorations
		) {
			try {
				injectCursorStyles();
				const BaseWidget = viewMod.WidgetType;
				const Decoration = viewMod.Decoration;
				const RangeSetBuilder = stateMod.RangeSetBuilder;

				class RemoteCaretWidget extends BaseWidget {
					readonly name: string;
					readonly color: string;
					constructor(name: string, color: string) {
						super();
						this.name = name;
						this.color = color;
					}
					toDOM(): HTMLElement {
						const wrap = document.createElement("span");
						wrap.className = "als-remote-caret";
						wrap.style.setProperty("--als-rc-color", this.color);
						wrap.setAttribute("aria-hidden", "true");
						const label = document.createElement("span");
						label.className = "als-remote-caret-label";
						label.textContent = this.name;
						wrap.appendChild(label);
						return wrap;
					}
					eq(other: unknown): boolean {
						return (
							other instanceof RemoteCaretWidget &&
							other.name === this.name &&
							other.color === this.color
						);
					}
					ignoreEvent(): boolean {
						return true;
					}
				}

				const effectDef = stateMod.StateEffect.define<RemoteCursor[]>();
				const fieldDef = stateMod.StateField.define<unknown>({
					create() {
						return Decoration.none;
					},
					update(deco, tr) {
						let mapped = deco as { map?(changes: unknown): unknown };
						if (tr.docChanged && typeof mapped.map === "function") {
							mapped = mapped.map(tr.changes) as { map?(changes: unknown): unknown };
						}
						if (tr.effects) {
							for (const eff of tr.effects) {
								if (eff.is(effectDef)) {
									const cursors = eff.value as RemoteCursor[];
									return self.buildCursorDecorations(
										cursors,
										Decoration,
										RangeSetBuilder,
										(n, c) => new RemoteCaretWidget(n, c),
										tr,
									);
								}
							}
						}
						return mapped;
					},
					provide(field) {
						return viewMod.EditorView!.decorations!.from(field);
					},
				});

				this.createCaretWidget = (name, color) => new RemoteCaretWidget(name, color);
				this.cursorEffect = effectDef;
				this.cursorField = fieldDef;
				this.cursorExtension = fieldDef;
				this.supportsCursors = true;
			} catch (err) {
				logger.warn("editor", "Remote cursor decorations disabled", err);
				this.supportsCursors = false;
			}
		}
	}

	private buildCursorDecorations(
		cursors: RemoteCursor[],
		Decoration: NonNullable<CmViewModule["Decoration"]>,
		RangeSetBuilder: NonNullable<CmStateModule["RangeSetBuilder"]>,
		makeWidget: (name: string, color: string) => unknown,
		_tr: CmTransaction,
	): unknown {
		const docLen = this.target?.view.state.doc.length ?? 0;
		if (cursors.length === 0 || docLen < 0) return Decoration.none;

		type DecoEntry = { from: number; to: number; side: number; deco: unknown };
		const items: DecoEntry[] = [];

		for (const c of cursors) {
			const safeColor = /^#[0-9a-fA-F]{6}$/.test(c.color) ? c.color : "#3b82f6";
			const safeName = (c.name || "Friend").slice(0, 18);
			const head = Math.max(0, Math.min(docLen, Math.floor(c.head)));
			const anchor = Math.max(0, Math.min(docLen, Math.floor(c.anchor)));

			if (anchor !== head) {
				const from = Math.min(anchor, head);
				const to = Math.max(anchor, head);
				items.push({
					from,
					to,
					side: 0,
					deco: Decoration.mark({
						class: "als-remote-selection",
						attributes: {
							style: `background-color: ${hexToRgba(safeColor, 0.25)};`,
						},
					}),
				});
			}

			items.push({
				from: head,
				to: head,
				side: 1,
				deco: Decoration.widget({
					widget: makeWidget(safeName, safeColor),
					side: 1,
				}),
			});
		}

		// RangeSetBuilder requires strictly sorted (from, side, to)
		items.sort((a, b) => a.from - b.from || a.side - b.side || a.to - b.to);

		const builder = new RangeSetBuilder();
		for (const item of items) {
			builder.add(item.from, item.to, item.deco);
		}
		return builder.finish();
	}

	get activePath(): string | null {
		return this.target?.path ?? null;
	}

	get activeView(): CmEditorView | null {
		return this.target?.view ?? null;
	}

	get remoteCursorsSupported(): boolean {
		return this.supportsCursors;
	}

	isAttachedTo(path: string, view: CmEditorView): boolean {
		return (
			this.target !== null &&
			this.target.path === path &&
			this.target.view === view &&
			Boolean(view.plugin(this.plugin))
		);
	}

	setReadOnly(readOnly: boolean): void {
		if (this.target) {
			this.target.readOnly = readOnly;
		}
	}

	attach(target: BindingTarget): void {
		if (
			this.target &&
			this.target.view === target.view &&
			this.target.yText === target.yText &&
			this.target.path === target.path
		) {
			this.target.onCursor = target.onCursor;
			this.target.onRemoteEdit = target.onRemoteEdit;
			this.target.readOnly = target.readOnly;
			this.ensureExtensions(target.view);
			this.syncInitialContent(target);
			return;
		}

		this.detach();
		this.target = target;
		this.lastYLength = target.yText.length;
		this.lastCursorKey = "";

		this.ensureExtensions(target.view);
		this.syncInitialContent(target);

		const observer = (event: YTextEvent) => {
			this.handleYTextEvent(event);
		};
		this.yObserver = observer;
		target.yText.observe(observer);

		const main = target.view.state.selection?.main;
		if (main) {
			target.onCursor?.(main.head, main.anchor);
		}
	}

	setRemoteCursors(cursors: RemoteCursor[]): void {
		if (!this.supportsCursors || !this.cursorEffect || !this.target) return;
		const view = this.target.view;
		const docLen = view.state.doc.length;
		const clamped = cursors.map((c) => ({
			...c,
			head: Math.max(0, Math.min(docLen, Math.floor(c.head))),
			anchor: Math.max(0, Math.min(docLen, Math.floor(c.anchor))),
		}));
		const key = clamped
			.map((c) => `${c.userId}|${c.name}|${c.color}|${c.head}|${c.anchor}`)
			.join(";;");
		if (key === this.lastCursorKey) return;
		this.lastCursorKey = key;

		this.ensureExtensions(view);
		try {
			view.dispatch({
				effects: this.cursorEffect.of(clamped),
			});
		} catch (err) {
			logger.warn("editor", "Could not render remote cursors", err);
		}
	}

	/**
	 * Smoothly scrolls the CodeMirror viewport to a character offset (used by Follow Host Live).
	 */
	revealOffset(offset: number): void {
		const target = this.target;
		if (!target) return;
		const view = target.view;
		const len = view.state.doc.length;
		const clamped = Math.max(0, Math.min(len, Math.floor(offset)));
		try {
			const scrollIntoView = (
				this.viewMod as unknown as {
					EditorView?: { scrollIntoView?: (pos: number, spec?: { y?: string }) => unknown };
				}
			).EditorView?.scrollIntoView;
			if (typeof scrollIntoView === "function") {
				view.dispatch({ effects: scrollIntoView(clamped, { y: "center" }) });
			}
		} catch {
			// Ignore if older CM6 build lacks scrollIntoView effect
		}
	}

	detach(): void {
		if (this.target && this.supportsCursors && this.cursorEffect) {
			try {
				this.target.view.dispatch({
					effects: this.cursorEffect.of([]),
				});
			} catch {
				// ignore if view was destroyed
			}
		}
		if (this.target && this.yObserver) {
			try {
				this.target.yText.unobserve(this.yObserver);
			} catch {
				// ignore
			}
		}
		this.yObserver = null;
		this.target = null;
		this.lastYLength = 0;
		this.lastCursorKey = "";
	}

	destroy(): void {
		this.detach();
	}

	private ensureExtensions(view: CmEditorView): void {
		try {
			const missingPlugin = !view.plugin(this.plugin);
			const missingCursorField =
				this.supportsCursors &&
				this.cursorField !== null &&
				typeof view.state.field === "function" &&
				view.state.field(this.cursorField, false) === undefined;

			const toAppend: unknown[] = [];
			if (missingPlugin) toAppend.push(this.plugin);
			if (missingCursorField && this.cursorExtension) toAppend.push(this.cursorExtension);
			if (toAppend.length > 0) {
				view.dispatch({
					effects: this.stateMod.StateEffect.appendConfig.of(toAppend),
				});
			}
		} catch (err) {
			logger.warn("editor", "Could not append CM6 extensions", err);
		}
	}

	private syncInitialContent(target: BindingTarget): void {
		const yContent = target.yText.toString();
		const cmContent = target.view.state.doc.toString();
		this.lastYLength = yContent.length;
		if (cmContent === yContent) return;

		this.dispatchRemote(target.view, {
			from: 0,
			to: cmContent.length,
			insert: yContent,
		});
	}

	private handleViewUpdate(update: CmViewUpdate): void {
		const target = this.target;
		if (!target || update.view !== target.view) return;
		if (this.applyingRemote) return;

		if (update.docChanged && !target.readOnly) {
			const collected: Array<{ from: number; to: number; insert: string }> = [];
			let localTxCount = 0;

			for (const tr of update.transactions) {
				if (tr.annotation(this.remoteAnnotation)) continue;
				if (!tr.docChanged || tr.changes.empty) continue;
				localTxCount++;
				tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
					collected.push({
						from: fromA,
						to: toA,
						insert: inserted.toString(),
					});
				});
			}

			if (localTxCount > 0 && collected.length > 0) {
				try {
					if (localTxCount > 1) {
						const nextText = update.view.state.doc.toString();
						target.doc.transact(() => {
							const currentLen = target.yText.length;
							if (currentLen > 0) {
								target.yText.delete(0, currentLen);
							}
							if (nextText.length > 0) {
								target.yText.insert(0, nextText);
							}
						}, LOCAL_ORIGIN);
					} else {
						target.doc.transact(() => {
							for (let i = collected.length - 1; i >= 0; i--) {
								const c = collected[i];
								const delLen = c.to - c.from;
								if (delLen > 0) {
									target.yText.delete(c.from, delLen);
								}
								if (c.insert.length > 0) {
									target.yText.insert(c.from, c.insert);
								}
							}
						}, LOCAL_ORIGIN);
					}

					const expected = target.yText.toString();
					const actual = update.view.state.doc.toString();
					if (expected !== actual) {
						target.doc.transact(() => {
							if (target.yText.length > 0) {
								target.yText.delete(0, target.yText.length);
							}
							if (actual.length > 0) {
								target.yText.insert(0, actual);
							}
						}, LOCAL_ORIGIN);
					}
					this.lastYLength = target.yText.length;
				} catch (err) {
					logger.warn("editor", "Failed applying local edit to Y.Text", err);
				}
			}
		}

		if (update.selectionSet || update.docChanged) {
			const main = update.view.state.selection?.main;
			if (main && typeof main.head === "number") {
				target.onCursor?.(
					main.head,
					typeof main.anchor === "number" ? main.anchor : main.head,
				);
			}
		}
	}

	private handleYTextEvent(event: YTextEvent): void {
		const target = this.target;
		if (!target) return;
		if (event.transaction.origin === LOCAL_ORIGIN) {
			this.lastYLength = target.yText.length;
			return;
		}

		const prevExpectedLen = this.lastYLength;
		const viewLen = target.view.state.doc.length;
		const nextLen = target.yText.length;
		this.lastYLength = nextLen;

		if (viewLen !== prevExpectedLen) {
			this.fullReplaceFromY(target);
			target.onRemoteEdit?.();
			return;
		}

		try {
			const changes = yTextDeltaToChanges(event.changes.delta as YTextDeltaOp[]);
			if (changes.length === 0) return;

			const outOfRange = changes.some((c) => c.from < 0 || c.to > viewLen);
			if (outOfRange) {
				this.fullReplaceFromY(target);
			} else {
				this.dispatchRemote(target.view, changes);
				if (target.view.state.doc.length !== nextLen) {
					this.fullReplaceFromY(target);
				}
			}
			target.onRemoteEdit?.();
		} catch (err) {
			logger.warn("editor", "Delta dispatch failed, falling back to full replace", err);
			this.fullReplaceFromY(target);
			target.onRemoteEdit?.();
		}
	}

	private fullReplaceFromY(target: BindingTarget): void {
		const yContent = target.yText.toString();
		const cmContent = target.view.state.doc.toString();
		this.lastYLength = yContent.length;
		if (yContent === cmContent) return;
		this.dispatchRemote(target.view, {
			from: 0,
			to: cmContent.length,
			insert: yContent,
		});
	}

	private dispatchRemote(
		view: CmEditorView,
		changes:
			| { from: number; to: number; insert: string }
			| Array<{ from: number; to: number; insert: string }>,
	): void {
		this.applyingRemote = true;
		try {
			view.dispatch({
				changes,
				annotations: [
					this.remoteAnnotation.of(true),
					this.stateMod.Transaction.remote.of(true),
					this.stateMod.Transaction.addToHistory.of(false),
				],
			});
		} finally {
			this.applyingRemote = false;
		}
	}
}
