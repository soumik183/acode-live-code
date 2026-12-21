import {
	extractInviteCodeFromText,
	maskInviteCode,
	parseInviteCode,
} from "../collab/invite";
import {
	formatBytes,
	totalSkipped,
	type ShareReport,
} from "../collab/smartFiles";
import {
	buildFileTree,
	collectParentDirs,
	countAllFolders,
	type FileTreeNode,
} from "../collab/treeModel";
import type { FolderMatchResult } from "../collab/workspaceSync";
import {
	formatDuration,
	formatRelativeTime,
	type ActivityEvent,
	type TrackedError,
} from "../collab/telemetry";
import {
	CURSOR_COLORS,
	strategyLabel,
	type ParticipantInfo,
	type SessionNotice,
	type SessionSnapshot,
	type SharedFileSummary,
	type SignalingMode,
} from "../collab/session";

const STYLE_ID = "acode-live-share-styles";
const SVG_NS = "http://www.w3.org/2000/svg";

type RoomTab = "files" | "people" | "live";

const CSS = `
/* Acode official sidebarApps scrolling contract:
   - Keep .scroll class on .als-root so Acode's swipe handler allows vertical touch scroll.
   - Pair .scroll with explicit height / max-height + overflow-y: auto.
   - Use ONE unified scroll region (no competing nested scroll boxes); thin translucent handle on the root scroller only. */
[data-als-host="true"] {
	display: block !important;
	width: 100% !important;
	height: 100% !important;
	max-height: 100vh !important;
	min-height: 0 !important;
	overflow: hidden !important;
	scrollbar-width: none !important;
	-ms-overflow-style: none !important;
}
[data-als-host="true"]::-webkit-scrollbar,
[data-als-host="true"] *::-webkit-scrollbar {
	display: none !important;
	width: 0 !important;
	height: 0 !important;
	background: transparent !important;
}
/* Slim scroll handle on the one true scroller (.als-root.scroll) */
.als-root.scroll::-webkit-scrollbar {
	display: block !important;
	width: 4px;
}
.als-root.scroll::-webkit-scrollbar-thumb {
	background: color-mix(in srgb, currentColor 28%, transparent);
	border-radius: 999px;
}
.als-root.scroll::-webkit-scrollbar-thumb:hover {
	background: color-mix(in srgb, currentColor 45%, transparent);
}
.als-root.scroll::-webkit-scrollbar-track {
	background: transparent;
}

.als-root {
	--als-accent: #3b82f6;
	--als-accent-strong: #2563eb;
	--als-ok: #10b981;
	--als-warn: #f59e0b;
	--als-err: #ef4444;
	--als-surface-1: color-mix(in srgb, currentColor 3.5%, transparent);
	--als-surface-2: color-mix(in srgb, currentColor 7%, transparent);
	--als-surface-3: color-mix(in srgb, currentColor 11.5%, transparent);
	--als-border: color-mix(in srgb, currentColor 10%, transparent);
	--als-border-strong: color-mix(in srgb, currentColor 17%, transparent);
	--als-muted: color-mix(in srgb, currentColor 62%, transparent);
	--als-radius: 14px;
	--als-radius-sm: 9px;

	box-sizing: border-box;
	display: block;
	width: 100%;
	height: 100%;
	max-height: calc(100vh - 56px);
	overflow-y: auto !important;
	overflow-x: hidden !important;
	-webkit-overflow-scrolling: touch !important;
	touch-action: pan-y !important;
	overscroll-behavior: contain;
	scrollbar-width: thin !important;
	scrollbar-color: color-mix(in srgb, currentColor 28%, transparent) transparent;
	-ms-overflow-style: none !important;
	padding: 8px 8px 26px;
	color: inherit;
	font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
	font-size: 12px;
	line-height: 1.32;
	letter-spacing: -0.005em;
	-webkit-font-smoothing: antialiased;
	-webkit-tap-highlight-color: transparent;
}
.als-root > .als-header {
	margin-bottom: 6px;
}
.als-root *, .als-root *::before, .als-root *::after {
	box-sizing: border-box;
}
.als-root svg {
	display: block;
	flex: 0 0 auto;
}
.als-sr-only {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0, 0, 0, 0);
	white-space: nowrap;
	border: 0;
}

/* Header */
.als-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 1px 1px 3px;
}
.als-brand {
	display: flex;
	align-items: center;
	gap: 7px;
	min-width: 0;
}
.als-logo {
	width: 26px;
	height: 26px;
	border-radius: 8px;
	background: linear-gradient(145deg, color-mix(in srgb, var(--als-accent-strong) 55%, #0f172a), #0f172a);
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	border: 1px solid color-mix(in srgb, #3b82f6 35%, transparent);
}
.als-brand-text {
	min-width: 0;
	display: flex;
	flex-direction: column;
}
.als-title {
	margin: 0;
	font-size: 13px;
	font-weight: 700;
	letter-spacing: -0.01em;
	line-height: 1.15;
	text-wrap: balance;
}
.als-header-badges {
	display: flex;
	align-items: center;
	gap: 4px;
	flex-shrink: 0;
}
.als-chip {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 3px;
	height: 17px;
	line-height: 1;
	padding: 0 6px;
	border-radius: 999px;
	font-size: 9px;
	font-weight: 700;
	letter-spacing: 0.04em;
	text-transform: uppercase;
	background: var(--als-surface-2);
	border: 1px solid transparent;
	white-space: nowrap;
	font-variant-numeric: tabular-nums;
	transition: background 0.14s ease, border-color 0.14s ease;
}
/* Semantic tint system (shared by chips, notices, bars): 12-14% fill, no/35% ring, full-hue text. */
.als-chip-blue {
	background: color-mix(in srgb, var(--als-accent) 14%, transparent);
	color: var(--als-accent);
}
.als-chip-ok {
	background: color-mix(in srgb, var(--als-ok) 14%, transparent);
	color: var(--als-ok);
}
.als-chip-warn {
	background: color-mix(in srgb, var(--als-warn) 14%, transparent);
	color: var(--als-warn);
}
.als-chip-err {
	background: color-mix(in srgb, var(--als-err) 14%, transparent);
	color: var(--als-err);
}

/* Containers */
.als-stack {
	display: flex;
	flex-direction: column;
	gap: 7px;
	width: 100%;
}
.als-card {
	border: 1px solid var(--als-border);
	border-radius: var(--als-radius);
	padding: 10px;
	background: linear-gradient(180deg, color-mix(in srgb, currentColor 5%, transparent), var(--als-surface-1));
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
	flex-shrink: 0;
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 4%, transparent), 0 1px 3px rgb(0 0 0 / 0.08);
	transition: border-color 0.15s ease;
}
.als-card-tight {
	padding: 8px;
	gap: 6px;
}
/* Typing inside a card lights its border with the accent (name / invite code / filters). */
.als-card:focus-within {
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
}
.als-label {
	display: block;
	font-size: 9.5px;
	font-weight: 700;
	text-transform: uppercase;
	letter-spacing: 0.06em;
	color: var(--als-muted);
}

/* Inputs & Custom Select */
.als-input {
	width: 100%;
	min-width: 0;
	height: 33px;
	padding: 0 8px;
	border-radius: var(--als-radius-sm);
	border: 1px solid var(--als-border-strong);
	background: var(--als-surface-2);
	color: inherit;
	font: inherit;
	font-size: 12px;
	outline: none;
	transition: border-color 0.14s ease, background 0.14s ease;
}
.als-input:focus {
	border-color: var(--als-accent);
	box-shadow: 0 0 0 3px color-mix(in srgb, var(--als-accent) 18%, transparent);
}
.als-input-code {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 11px;
	letter-spacing: 0.01em;
}
.als-input-sm {
	height: 28px;
	font-size: 11.5px;
	padding: 0 8px;
}
.als-inline-error {
	font-size: 11px;
	color: var(--als-err);
	line-height: 1.3;
	overflow-wrap: anywhere;
}

/* Custom Responsive Select */
.als-cs {
	position: relative;
	width: 100%;
	display: flex;
	flex-direction: column;
	gap: 4px;
}
.als-cs-trigger {
	appearance: none;
	width: 100%;
	min-height: 33px;
	padding: 5px 8px;
	border-radius: var(--als-radius-sm);
	border: 1px solid var(--als-border-strong);
	background: var(--als-surface-2);
	color: inherit;
	font: inherit;
	text-align: left;
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	transition: border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
}
.als-cs-trigger:hover {
	background: var(--als-surface-3);
}
.als-cs-trigger[aria-expanded="true"] {
	border-color: var(--als-accent);
	background: var(--als-surface-3);
	box-shadow: 0 0 0 3px color-mix(in srgb, var(--als-accent) 18%, transparent);
}
.als-cs-trigger:disabled {
	opacity: 0.45;
	cursor: not-allowed;
}
.als-cs-trigger-copy {
	flex: 1 1 auto;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-cs-trigger-label {
	font-size: 11.5px;
	font-weight: 600;
	line-height: 1.25;
	white-space: normal;
	overflow-wrap: anywhere;
}
.als-cs-trigger-sub {
	font-size: 9.5px;
	color: var(--als-muted);
	line-height: 1.2;
	white-space: normal;
	overflow-wrap: anywhere;
}
.als-cs-chev {
	flex-shrink: 0;
	opacity: 0.7;
	transition: transform 0.16s ease;
}
.als-cs-trigger[aria-expanded="true"] .als-cs-chev {
	transform: rotate(180deg);
	opacity: 1;
	color: var(--als-accent);
}
.als-cs-menu {
	width: 100%;
	display: flex;
	flex-direction: column;
	gap: 2px;
	padding: 4px;
	border-radius: var(--als-radius-sm);
	border: 1px solid var(--als-border-strong);
	background: var(--als-surface-2);
	overflow: visible;
	animation: als-drop 0.12s ease-out;
}
@keyframes als-drop {
	from { opacity: 0; transform: translateY(-3px); }
	to { opacity: 1; transform: translateY(0); }
}
.als-cs-option {
	appearance: none;
	width: 100%;
	border: 1px solid transparent;
	background: transparent;
	color: inherit;
	font: inherit;
	text-align: left;
	border-radius: 6px;
	padding: 6px 8px;
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	transition: background 0.1s ease, border-color 0.1s ease;
}
.als-cs-option:hover, .als-cs-option:focus-visible {
	background: var(--als-surface-3);
	outline: none;
}
.als-cs-option[aria-selected="true"] {
	background: color-mix(in srgb, var(--als-accent) 14%, transparent);
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
}
.als-cs-opt-copy {
	flex: 1 1 auto;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-cs-opt-label {
	font-size: 11.5px;
	font-weight: 600;
	line-height: 1.25;
	white-space: normal;
	overflow-wrap: anywhere;
}
.als-cs-opt-sub {
	font-size: 9.5px;
	color: var(--als-muted);
	line-height: 1.25;
	white-space: normal;
	overflow-wrap: anywhere;
}
.als-cs-check {
	flex-shrink: 0;
	color: var(--als-accent);
	opacity: 0;
}
.als-cs-option[aria-selected="true"] .als-cs-check {
	opacity: 1;
}

/* Buttons */
.als-btn {
	position: relative;
	overflow: hidden;
	appearance: none;
	border: 1px solid var(--als-border-strong);
	background: var(--als-surface-2);
	color: inherit;
	border-radius: var(--als-radius-sm);
	height: 31px;
	padding: 0 10px;
	font: inherit;
	font-size: 11.5px;
	font-weight: 600;
	cursor: pointer;
	user-select: none;
	-webkit-user-select: none;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 6px;
	white-space: nowrap;
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 4%, transparent), 0 1px 2px rgb(0 0 0 / 0.06);
	transition: transform 0.16s cubic-bezier(0.34, 1.4, 0.64, 1), opacity 0.12s ease, background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, filter 0.15s ease;
}
.als-btn-loading {
	pointer-events: none;
	cursor: progress;
	opacity: 0.96 !important;
}
.als-btn-loading::after {
	content: "";
	position: absolute;
	inset: 0;
	background: linear-gradient(
		90deg,
		transparent 0%,
		color-mix(in srgb, currentColor 18%, transparent) 50%,
		transparent 100%
	);
	transform: translateX(-100%);
	animation: als-shimmer 1.1s ease-in-out infinite;
	pointer-events: none;
}
@keyframes als-shimmer {
	to { transform: translateX(100%); }
}
.als-btn:hover {
	background: var(--als-surface-3);
	transform: translateY(-1px);
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 4%, transparent), 0 2px 6px rgb(0 0 0 / 0.1);
}
.als-btn:active {
	transform: scale(0.97);
	opacity: 0.92;
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 4%, transparent), 0 1px 2px rgb(0 0 0 / 0.08);
}
.als-btn svg {
	transition: transform 0.15s ease;
}
.als-btn:active svg {
	transform: scale(0.92);
}
.als-btn:focus-visible, .als-row:focus-visible, .als-tab:focus-visible, .als-cs-trigger:focus-visible, .als-sr-only:focus-visible + .als-toggle-control .als-toggle-track {
	outline: 2px solid var(--als-accent);
	outline-offset: 2px;
}
.als-btn:disabled {
	opacity: 0.42;
	filter: saturate(0.4);
	cursor: not-allowed;
	transform: none;
}
.als-btn-lg {
	height: 36px;
	font-size: 12.5px;
	font-weight: 700;
}
.als-btn-sm {
	height: 26px;
	padding: 0 8px;
	font-size: 11px;
	gap: 5px;
}
.als-btn-icon {
	width: 28px;
	height: 28px;
	padding: 0;
	flex-shrink: 0;
}
.als-btn-primary {
	background: linear-gradient(180deg, var(--als-accent) 0%, var(--als-accent-strong) 100%);
	border-color: transparent;
	box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.25), 0 1px 3px color-mix(in srgb, var(--als-accent) 40%, transparent);
	color: #ffffff;
}
.als-btn-primary:hover {
	background: linear-gradient(180deg, var(--als-accent) 0%, var(--als-accent-strong) 100%);
	filter: brightness(1.07);
	box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.25), 0 2px 8px color-mix(in srgb, var(--als-accent) 45%, transparent);
}
.als-btn-primary:active {
	filter: brightness(0.94);
}
/* Quiet destructive: neutral at rest, red only on intent (hover). */
.als-btn-danger-ghost {
	background: transparent;
	border-color: var(--als-border-strong);
	color: var(--als-muted);
}
.als-btn-danger-ghost:hover {
	background: color-mix(in srgb, var(--als-err) 12%, transparent);
	border-color: color-mix(in srgb, var(--als-err) 35%, transparent);
	color: var(--als-err);
}
.als-btn-danger-ghost:active {
	background: color-mix(in srgb, var(--als-err) 20%, transparent);
}
.als-btn-row {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(76px, 1fr));
	gap: 5px;
}
.als-btn-pair {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 5px;
}
.als-btn-trio {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 5px;
}

/* Custom compact ON/OFF toggle (pure span track/thumb — zero Android checkbox quirks) */
.als-setting-group {
	display: flex;
	flex-direction: column;
	gap: 4px;
	width: 100%;
}
.als-setting-row {
	position: relative;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	width: 100%;
	padding: 6px;
	border-radius: var(--als-radius-sm);
	background: transparent;
	border: 1px solid transparent;
	cursor: pointer;
	user-select: none;
	-webkit-user-select: none;
	transition: background 0.12s ease;
}
.als-setting-row:hover, .als-setting-row:active {
	background: var(--als-surface-2);
}
.als-setting-row[data-disabled="true"] {
	opacity: 0.45;
	cursor: not-allowed;
}
.als-setting-copy {
	flex: 1 1 auto;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-setting-title {
	font-size: 11px;
	font-weight: 700;
	line-height: 1.25;
	white-space: normal;
	overflow-wrap: break-word;
}
.als-setting-sub {
	font-size: 9.5px;
	color: var(--als-muted);
	line-height: 1.25;
	white-space: normal;
	overflow-wrap: break-word;
}
.als-toggle-control {
	flex: 0 0 auto;
	display: inline-flex;
	align-items: center;
	gap: 5px;
}
/* ON/OFF text hidden: track color + thumb position already state it, and the
   real checkbox still carries checked state for assistive tech. */
.als-toggle-state {
	display: none;
}
.als-toggle-track {
	display: block;
	position: relative;
	width: 34px;
	height: 20px;
	border-radius: 999px;
	background: var(--als-surface-3);
	border: 1px solid var(--als-border-strong);
	transition: background 0.16s ease, border-color 0.16s ease;
}
.als-toggle-thumb {
	display: block;
	position: absolute;
	top: 2px;
	left: 2px;
	width: 14px;
	height: 14px;
	border-radius: 50%;
	background: currentColor;
	opacity: 0.78;
	transition: transform 0.16s ease, background 0.16s ease, opacity 0.16s ease;
}
.als-sr-only:checked + .als-toggle-control .als-toggle-state {
	color: var(--als-ok);
}
.als-sr-only:checked + .als-toggle-control .als-toggle-track {
	background: var(--als-ok);
	border-color: var(--als-ok);
}
.als-sr-only:checked + .als-toggle-control .als-toggle-thumb {
	transform: translateX(14px);
	background: #ffffff;
	opacity: 1;
}

/* Collapsible */
.als-details {
	overflow: visible;
}
.als-details summary {
	cursor: pointer;
	min-height: 28px;
	padding: 1px;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	font-size: 11.5px;
	font-weight: 700;
	line-height: 1.25;
	list-style: none;
	user-select: none;
	white-space: normal;
	overflow-wrap: anywhere;
}
.als-details summary > span {
	flex: 1 1 auto;
	min-width: 0;
}
.als-details summary::-webkit-details-marker {
	display: none;
}
.als-details summary .als-chev {
	flex-shrink: 0;
	opacity: 0.65;
	transition: transform 0.15s ease;
}
.als-details[open] summary .als-chev {
	transform: rotate(180deg);
}
.als-details-body {
	padding-top: 7px;
	margin-top: 1px;
	border-top: 1px solid var(--als-border);
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
}

/* Status & Invite bar */
.als-status-line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
}
.als-status-pill {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	padding: 3px 7px;
	border-radius: 999px;
	font-size: 10.5px;
	font-weight: 700;
	background: var(--als-surface-2);
	min-width: 0;
	font-variant-numeric: tabular-nums;
}
.als-status-pill-ok {
	background: color-mix(in srgb, var(--als-ok) 16%, transparent);
	color: var(--als-ok);
}
.als-status-pill-warn {
	background: color-mix(in srgb, var(--als-warn) 16%, transparent);
	color: var(--als-warn);
}
.als-status-pill-err {
	background: color-mix(in srgb, var(--als-err) 16%, transparent);
	color: var(--als-err);
}
.als-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: currentColor;
	flex-shrink: 0;
}
.als-spinner {
	width: 12px;
	height: 12px;
	border: 2px solid color-mix(in srgb, currentColor 22%, transparent);
	border-top-color: currentColor;
	border-radius: 50%;
	animation: als-spin 0.7s linear infinite, als-fade-in 0.18s ease-out;
	flex-shrink: 0;
}
@keyframes als-spin {
	to { transform: rotate(360deg); }
}
@keyframes als-fade-in {
	from { opacity: 0; }
	to { opacity: 1; }
}
@keyframes als-pulse {
	0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--als-ok) 55%, transparent); }
	50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--als-ok) 0%, transparent); }
}

.als-code-bar {
	display: flex;
	align-items: center;
	gap: 5px;
	padding: 4px 5px 4px 8px;
	border-radius: var(--als-radius-sm);
	background: var(--als-surface-2);
	border: 1px solid var(--als-border-strong);
}
.als-code-text {
	flex: 1 1 auto;
	min-width: 0;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 11px;
	font-weight: 700;
	letter-spacing: 0.015em;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	cursor: pointer;
	user-select: all;
}
.als-code-text-expanded {
	white-space: normal;
	overflow-wrap: anywhere;
	word-break: break-all;
	line-height: 1.35;
}

.als-hint {
	font-size: 10.5px;
	color: var(--als-muted);
	margin: 0;
	line-height: 1.3;
}

/* Segmented Pill Tabs */
.als-tabs {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 3px;
	padding: 3px;
	border-radius: 12px;
	background: var(--als-surface-2);
	border: 1px solid var(--als-border);
	position: sticky;
	top: 0;
	z-index: 4;
	backdrop-filter: blur(12px);
	-webkit-backdrop-filter: blur(12px);
	box-shadow: 0 1px 6px rgba(0, 0, 0, 0.1);
}
.als-tab {
	appearance: none;
	border: 1px solid transparent;
	background: transparent;
	color: var(--als-muted);
	border-radius: 8px;
	height: 30px;
	padding: 0 5px;
	font: inherit;
	font-size: 11px;
	font-weight: 600;
	cursor: pointer;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 5px;
	white-space: nowrap;
	transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.08s ease, box-shadow 0.16s ease;
}
.als-tab:hover {
	color: inherit;
}
.als-tab:active {
	transform: scale(0.97);
}
.als-tab-active {
	opacity: 1;
	background: linear-gradient(180deg, color-mix(in srgb, currentColor 15%, transparent), var(--als-surface-3));
	border-color: var(--als-border-strong);
	color: inherit;
	font-weight: 700;
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 6%, transparent), 0 1px 3px rgb(0 0 0 / 0.12);
}
.als-tab-active svg {
	color: var(--als-accent);
}
.als-tab-icon {
	display: inline-flex;
	align-items: center;
	flex: 0 0 auto;
}
.als-tab-count {
	font-size: 8.5px;
	font-weight: 700;
	padding: 0 4px;
	min-width: 14px;
	height: 14px;
	line-height: 14px;
	border-radius: 999px;
	background: var(--als-surface-3);
	font-variant-numeric: tabular-nums;
	text-align: center;
}
.als-tab-active .als-tab-count {
	background: color-mix(in srgb, var(--als-accent) 24%, transparent);
	color: var(--als-accent);
}
.als-tab-alert {
	background: color-mix(in srgb, var(--als-err) 22%, transparent) !important;
	color: var(--als-err) !important;
}
@media (max-width: 260px) {
	.als-tab-icon {
		display: none;
	}
}

/* Notices */
.als-notice {
	border-radius: var(--als-radius-sm);
	padding: 7px 8px;
	font-size: 11px;
	display: flex;
	flex-direction: column;
	gap: 5px;
	border: 1px solid var(--als-border-strong);
	border-left-width: 3px;
	background: var(--als-surface-2);
}
.als-notice-warn {
	border-color: color-mix(in srgb, var(--als-warn) 35%, transparent);
	background: color-mix(in srgb, var(--als-warn) 12%, transparent);
}
.als-notice-error {
	border-color: color-mix(in srgb, var(--als-err) 35%, transparent);
	background: color-mix(in srgb, var(--als-err) 12%, transparent);
}
.als-notice-success {
	border-color: color-mix(in srgb, var(--als-ok) 35%, transparent);
	background: color-mix(in srgb, var(--als-ok) 12%, transparent);
}
.als-notice-actions {
	display: flex;
	gap: 5px;
	flex-wrap: wrap;
}

/* Lists (no nested scroll trap on mobile — flows inside [data-als-host]) */
.als-list {
	display: flex;
	flex-direction: column;
	gap: 2px;
	width: 100%;
	overflow: visible;
}
.als-row {
	width: 100%;
	min-height: 34px;
	padding: 4px 6px;
	border-radius: var(--als-radius-sm);
	border: 1px solid transparent;
	background: transparent;
	color: inherit;
	font: inherit;
	text-align: left;
	display: flex;
	align-items: center;
	gap: 7px;
	cursor: pointer;
	flex-shrink: 0;
	transition: background 0.1s ease, border-color 0.1s ease;
}
.als-row:hover {
	background: var(--als-surface-2);
}
.als-row:active {
	background: var(--als-surface-3);
}
.als-row-active {
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
}
.als-row-static {
	cursor: default;
}
.als-row-static:hover {
	background: var(--als-surface-1);
}

/* Redesigned People tab & live cursor color picker */
.als-people-stats {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 0;
	background: var(--als-surface-2);
	border: 1px solid var(--als-border);
	border-radius: var(--als-radius-sm);
	overflow: hidden;
}
.als-pstat {
	border: 0;
	padding: 4px 3px;
	text-align: center;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-pstat-val {
	font-size: 12px;
	font-weight: 800;
	line-height: 1.1;
	font-variant-numeric: tabular-nums;
}
.als-pstat-lbl {
	font-size: 9px;
	color: var(--als-muted);
	text-transform: uppercase;
	letter-spacing: 0.03em;
}
.als-pstat + .als-pstat {
	border-left: 1px solid var(--als-border);
}
.als-color-picker {
	display: flex;
	flex-direction: column;
	gap: 4px;
	padding: 4px 2px;
	border-radius: var(--als-radius-sm);
	background: transparent;
	border: 0;
}
.als-color-swatches {
	display: flex;
	flex-wrap: wrap;
	gap: 5px;
}
.als-swatch {
	appearance: none;
	width: 19px;
	height: 19px;
	border-radius: 50%;
	border: 2px solid transparent;
	padding: 0;
	cursor: pointer;
	flex: 0 0 19px;
	transition: transform 0.1s ease, border-color 0.1s ease;
}
.als-swatch:active {
	transform: scale(0.9);
}
.als-swatch-active {
	border-color: transparent;
	box-shadow: 0 0 0 2px var(--als-surface-1), 0 0 0 4px currentColor;
	transform: scale(1.1);
}
.als-pcard {
	width: 100%;
	padding: 6px 7px;
	border-radius: var(--als-radius-sm);
	border: 1px solid transparent;
	background: transparent;
	color: inherit;
	font: inherit;
	text-align: left;
	display: flex;
	align-items: center;
	gap: 7px;
	cursor: default;
	transition: background 0.12s ease, border-color 0.12s ease;
}
.als-pcard-clickable {
	cursor: pointer;
}
.als-pcard-clickable:hover {
	background: var(--als-surface-2);
}
.als-pcard-clickable:active {
	background: var(--als-surface-3);
}
.als-pcard-samefile {
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
	background: color-mix(in srgb, var(--als-accent) 10%, transparent);
}
.als-caret-tag {
	display: inline-block;
	width: 3px;
	height: 12px;
	border-radius: 2px;
	flex: 0 0 3px;
}
.als-pbadges {
	display: flex;
	flex-wrap: wrap;
	gap: 3px;
	margin-top: 2px;
}
.als-announce {
	border-radius: var(--als-radius-sm);
	border: 1px solid color-mix(in srgb, var(--als-warn) 35%, transparent);
	background: color-mix(in srgb, var(--als-warn) 12%, transparent);
	padding: 6px 8px;
	font-size: 11px;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
}
.als-announce-text {
	flex: 1 1 auto;
	min-width: 0;
	overflow-wrap: anywhere;
	line-height: 1.3;
}
.als-beacon {
	border-radius: var(--als-radius-sm);
	border: 1px solid color-mix(in srgb, var(--als-accent) 35%, transparent);
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	padding: 6px 8px;
	font-size: 11px;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
}
.als-host-panel {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 7px;
	border-radius: var(--als-radius-sm);
	border: 1px solid color-mix(in srgb, var(--als-accent) 35%, transparent);
	background: color-mix(in srgb, var(--als-accent) 8%, transparent);
}
/* Avatar */
.als-avatar {
	width: 23px;
	height: 23px;
	border-radius: 50%;
	color: #ffffff;
	font-size: 9.5px;
	font-weight: 700;
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	letter-spacing: 0.02em;
}
.als-avatar-editing {
	animation: als-pulse 1.2s ease-in-out infinite;
	outline: 2px solid var(--als-ok);
	outline-offset: 1px;
}

/* File extension badge */
.als-ext-dot {
	width: 20px;
	height: 20px;
	border-radius: 5px;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 8px;
	font-weight: 700;
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	background: var(--als-surface-2);
	border: 1px solid var(--als-border);
	text-transform: uppercase;
}

.als-row-main {
	min-width: 0;
	flex: 1 1 auto;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-row-title {
	font-size: 11.5px;
	font-weight: 600;
	line-height: 1.25;
	display: flex;
	align-items: center;
	gap: 4px;
	min-width: 0;
}
.als-row-title-text {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-row-meta {
	font-size: 10px;
	color: var(--als-muted);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-row-right {
	display: flex;
	flex-direction: column;
	align-items: flex-end;
	gap: 2px;
	flex-shrink: 0;
	font-variant-numeric: tabular-nums;
}
.als-size {
	font-size: 10px;
	color: var(--als-muted);
	white-space: nowrap;
}

/* Metrics */
.als-metrics-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 4px;
}
.als-metric {
	padding: 5px 7px;
	border-radius: var(--als-radius-sm);
	background: var(--als-surface-2);
	border: 1px solid transparent;
	display: flex;
	flex-direction: column;
	gap: 1px;
	min-width: 0;
}
.als-metric-label {
	font-size: 9.5px;
	text-transform: uppercase;
	letter-spacing: 0.04em;
	color: var(--als-muted);
}
.als-metric-val {
	font-size: 11.5px;
	font-weight: 700;
	font-variant-numeric: tabular-nums;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-e2ee-bar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	padding: 5px 7px;
	border-radius: var(--als-radius-sm);
	background: color-mix(in srgb, var(--als-ok) 12%, transparent);
	border: 1px solid color-mix(in srgb, var(--als-ok) 35%, transparent);
	font-size: 10px;
}
.als-e2ee-left {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	font-weight: 700;
	color: var(--als-ok);
}
.als-e2ee-stats {
	color: var(--als-muted);
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}

/* Activity & Error feed (flows smoothly inside [data-als-host]) */
.als-feed {
	display: flex;
	flex-direction: column;
	gap: 2px;
	width: 100%;
	overflow: visible;
}
.als-feed-item {
	font-size: 10.5px;
	padding: 5px 2px;
	display: flex;
	flex-direction: column;
	gap: 1px;
}
.als-feed-item + .als-feed-item {
	border-top: 1px solid var(--als-border);
}
.als-feed-err {
	background: color-mix(in srgb, var(--als-err) 11%, transparent);
	border-left: 2px solid var(--als-err);
	border-radius: var(--als-radius-sm);
	padding-left: 8px;
	padding-right: 6px;
}
.als-feed-top {
	display: flex;
	justify-content: space-between;
	gap: 6px;
	align-items: baseline;
}
.als-feed-time {
	font-size: 9.5px;
	color: var(--als-muted);
	flex-shrink: 0;
	font-variant-numeric: tabular-nums;
}

/* Empty state */
.als-empty {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	text-align: center;
	gap: 3px;
	padding: 12px 8px 10px;
	font-size: 10.5px;
	color: var(--als-muted);
}

.als-recent-row {
	display: flex;
	align-items: center;
	gap: 5px;
}
.als-recent-btn {
	flex: 1 1 auto;
	min-width: 0;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 10.5px;
	justify-content: flex-start;
	overflow: hidden;
}
/* Folder match & install prompt */
.als-folder-bar {
	border: 1px solid transparent;
	border-radius: var(--als-radius-sm);
	background: var(--als-surface-2);
	padding: 8px;
	display: flex;
	flex-direction: column;
	gap: 5px;
}
.als-folder-bar-top {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
}
.als-folder-bar-name {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	min-width: 0;
	flex: 1 1 auto;
	font-size: 11px;
	font-weight: 700;
}
.als-folder-bar-name > span {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-folder-bar-sub {
	font-size: 10px;
	color: var(--als-muted);
	line-height: 1.25;
}
.als-install-card {
	border: 1px solid color-mix(in srgb, var(--als-accent) 35%, transparent);
	border-radius: var(--als-radius-sm);
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	padding: 7px;
	display: flex;
	flex-direction: column;
	gap: 5px;
}
.als-install-title {
	font-size: 11.5px;
	font-weight: 700;
	line-height: 1.25;
	text-wrap: balance;
}
.als-install-sub {
	font-size: 10px;
	color: var(--als-muted);
	line-height: 1.3;
}
/* Folder tree & share report */
.als-tree-toolbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	padding: 3px 2px 6px;
	border-bottom: 1px solid var(--als-border);
	margin-bottom: 2px;
}
.als-tree-project {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	min-width: 0;
	flex: 1 1 auto;
	font-size: 11px;
	font-weight: 700;
}
.als-tree-project-name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-tree-tools {
	display: inline-flex;
	align-items: center;
	gap: 3px;
	flex: 0 0 auto;
}
.als-tree-node {
	display: flex;
	flex-direction: column;
	gap: 1px;
	width: 100%;
	min-width: 0;
}
.als-tree-children {
	margin-left: 8px;
	padding-left: 5px;
	border-left: 1px solid color-mix(in srgb, var(--als-border) 90%, transparent);
	display: flex;
	flex-direction: column;
	gap: 1px;
	min-width: 0;
}
.als-tree-children-active {
	border-left-color: color-mix(in srgb, var(--als-accent) 48%, transparent);
}
.als-tree-children-deep {
	margin-left: 2px;
	padding-left: 3px;
	border-left-style: dashed;
	border-left-color: color-mix(in srgb, var(--als-accent) 32%, var(--als-border));
}
.als-tree-children-cap {
	margin-left: 0;
	padding-left: 3px;
	border-left: 1px dashed color-mix(in srgb, var(--als-accent) 26%, var(--als-border));
}
.als-tree-row {
	display: flex;
	align-items: center;
	gap: 3px;
	width: 100%;
	min-width: 0;
}
.als-tree-row > .als-row {
	flex: 1 1 auto;
	min-width: 0;
	min-height: 31px;
	padding: 3px 6px;
	gap: 6px;
	border-radius: 7px;
	user-select: none;
	-webkit-user-select: none;
}
.als-tree-row > .als-row:focus-visible {
	outline: 1.5px solid var(--als-accent);
	outline-offset: -1px;
}
.als-tree-row-folder {
	background: transparent;
}
.als-tree-row-folder-open {
	background: color-mix(in srgb, var(--als-surface-2) 55%, transparent);
}
.als-tree-row-ancestor .als-row-name-folder {
	color: var(--als-accent);
}
.als-row-scroll {
	position: relative;
	flex: 1 1 auto;
	min-width: 0;
	display: flex;
	flex-direction: column;
	justify-content: center;
	gap: 1px;
	overflow-x: auto;
	overflow-y: hidden;
	-webkit-overflow-scrolling: touch;
	overscroll-behavior-x: contain;
	touch-action: pan-x pan-y;
	scrollbar-width: none !important;
	-ms-overflow-style: none !important;
	padding: 1px 0;
}
.als-row-scroll::-webkit-scrollbar {
	display: none !important;
	width: 0 !important;
	height: 0 !important;
}
.als-row-scroll[data-fade="right"] {
	-webkit-mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent 100%);
	mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent 100%);
}
.als-row-scroll[data-fade="left"] {
	-webkit-mask-image: linear-gradient(to left, #000 calc(100% - 18px), transparent 100%);
	mask-image: linear-gradient(to left, #000 calc(100% - 18px), transparent 100%);
}
.als-row-scroll[data-fade="both"] {
	-webkit-mask-image: linear-gradient(to right, transparent 0%, #000 14px, #000 calc(100% - 18px), transparent 100%);
	mask-image: linear-gradient(to right, transparent 0%, #000 14px, #000 calc(100% - 18px), transparent 100%);
}
.als-row-scroll-inner {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	width: max-content;
	min-width: 100%;
	white-space: nowrap;
}
.als-row-scroll-meta {
	display: inline-block;
	width: max-content;
	min-width: 100%;
	white-space: nowrap;
	font-size: 9.5px;
	line-height: 1.25;
	color: var(--als-muted);
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.als-row-name-full {
	font-size: 11.5px;
	font-weight: 600;
	line-height: 1.3;
	white-space: nowrap;
}
.als-row-name-folder {
	font-size: 11.5px;
	font-weight: 600;
	line-height: 1.3;
	white-space: nowrap;
	color: var(--als-text);
}
.als-depth-chip {
	display: inline-flex;
	align-items: center;
	padding: 0 4px;
	height: 14px;
	border-radius: 999px;
	font-size: 8.5px;
	font-weight: 700;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	letter-spacing: 0.02em;
	color: var(--als-accent);
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	border: 1px solid color-mix(in srgb, var(--als-accent) 28%, transparent);
	flex-shrink: 0;
}
.als-tree-row .als-row-right {
	flex: 0 0 auto;
	padding-left: 2px;
}
.als-folder-chev {
	flex: 0 0 auto;
	opacity: 0.72;
	transition: transform 0.14s ease, opacity 0.14s ease;
}
.als-folder-chev-open {
	transform: rotate(90deg);
	opacity: 1;
}
.als-row-del {
	appearance: none;
	border: 1px solid transparent;
	background: transparent;
	color: var(--als-muted);
	width: 24px;
	height: 24px;
	border-radius: 6px;
	padding: 0;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	cursor: pointer;
	flex: 0 0 24px;
	opacity: 0.72;
}
.als-row-del:hover, .als-row-del:active {
	background: color-mix(in srgb, var(--als-err) 15%, transparent);
	color: var(--als-err);
	opacity: 1;
}
.als-report {
	border: 1px solid var(--als-border);
	border-radius: var(--als-radius-sm);
	background: var(--als-surface-2);
	padding: 6px 7px;
	display: flex;
	flex-direction: column;
	gap: 4px;
	font-size: 10.5px;
}
.als-report-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
}
.als-report-title {
	font-weight: 700;
	flex: 1 1 auto;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-report-list {
	display: flex;
	flex-direction: column;
	gap: 2px;
	padding-top: 4px;
	border-top: 1px solid var(--als-border);
}
.als-report-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	font-size: 10px;
}
.als-report-path {
	flex: 1 1 auto;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.als-busy-bar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	font-size: 10.5px;
	color: var(--als-accent);
	padding: 5px 7px;
	border-radius: var(--als-radius-sm);
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	border: 1px solid color-mix(in srgb, var(--als-accent) 35%, transparent);
}
.als-busy-left {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
	flex: 1 1 auto;
}
.als-busy-left > span:last-child {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.als-hidden {
	display: none !important;
}

/* Super-narrow phone split-screen adaptation */
@media (max-width: 280px) {
	.als-root {
		padding: 6px 6px 20px;
		gap: 6px;
	}
	.als-card {
		padding: 7px;
		border-radius: 11px;
	}
	.als-card-tight {
		padding: 7px;
	}
	.als-btn {
		padding: 0 7px;
		font-size: 11px;
	}
	.als-tab {
		font-size: 10px;
		gap: 2px;
	}
	.als-btn-trio {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
	.als-btn-trio > :last-child {
		grid-column: span 2;
	}
	.als-metrics-grid {
		grid-template-columns: minmax(0, 1fr);
	}
	.als-setting-row {
		padding: 6px;
		gap: 7px;
	}
}
@media (max-width: 220px) {
	.als-header-badges {
		display: none;
	}
	.als-btn-pair, .als-btn-trio {
		grid-template-columns: minmax(0, 1fr);
	}
	.als-btn-trio > :last-child {
		grid-column: auto;
	}
	.als-status-line {
		flex-wrap: wrap;
	}
	.als-card {
		padding: 6px;
		border-radius: 10px;
	}
	.als-card-tight {
		padding: 6px;
	}
}
/* Small-narrow: tighten one step before the super-narrow rules above take over */
@media (max-width: 340px) {
	.als-root {
		padding-left: 7px;
		padding-right: 7px;
	}
	.als-card {
		padding: 8px;
	}
}
/* Comfortable density when the sidebar has room (wide drawer / tablet / landscape) */
@media (min-width: 380px) {
	.als-root {
		padding: 12px 12px 32px;
		font-size: 12.5px;
		line-height: 1.36;
	}
	.als-card {
		padding: 14px;
		gap: 9px;
	}
	.als-card-tight {
		padding: 12px;
	}
	.als-btn-pair, .als-btn-trio, .als-btn-row {
		gap: 6px;
	}
	.als-row {
		min-height: 38px;
		padding: 6px 8px;
	}
	.als-tab {
		height: 33px;
		font-size: 11.5px;
	}
	.als-btn {
		height: 34px;
	}
	.als-btn-lg {
		height: 39px;
	}
	.als-input {
		height: 35px;
	}
}
@media (min-width: 460px) {
	.als-metrics-grid {
		grid-template-columns: repeat(4, minmax(0, 1fr));
	}
}
/* Short viewports (landscape phones): reclaim vertical space */
@media (max-height: 520px) {
	.als-root {
		padding-bottom: 16px;
	}
	.als-empty {
		padding: 8px 8px 6px;
	}
	.als-card {
		gap: 6px;
		padding-top: 8px;
		padding-bottom: 8px;
	}
}
/* Inner fields inside cards read as one sunken field, not buttons in a box */
.als-code-bar {
	box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.06);
}
.als-code-bar .als-btn-icon {
	background: transparent;
	border-color: transparent;
}
.als-code-bar .als-btn-icon:hover {
	background: var(--als-surface-3);
	border-color: transparent;
}
.als-details summary {
	border-radius: 7px;
}
.als-details summary:hover {
	background: var(--als-surface-2);
}
.als-announce, .als-beacon {
	padding: 6px 7px;
}
/* Buttons: keyboard focus gets the accent border; touch gets no sticky hover lift */
.als-btn:focus-visible {
	border-color: var(--als-accent);
}
@media (hover: none) {
	.als-btn:hover {
		transform: none;
	}
}
.als-code-bar .als-btn-icon:hover {
	transform: none;
}
/* Loading label fades in with the spinner instead of swapping abruptly */
.als-btn-loading > span:not(.als-spinner) {
	animation: als-fade-in 0.18s ease-out;
}
/* People: presence rows — bigger avatar ring, left-bar for "in my file", solid Jump affordance */
.als-pcard {
	min-height: 42px;
	padding: 7px 8px;
}
.als-avatar {
	width: 26px;
	height: 26px;
	font-size: 10px;
	box-shadow: 0 0 0 2px var(--als-surface-1);
}
.als-pcard-samefile {
	box-shadow: inset 3px 0 0 var(--als-accent);
}
.als-pcard-clickable .als-row-right .als-chip {
	background: var(--als-accent);
	color: #ffffff;
}
.als-caret-tag {
	height: 14px;
	border-radius: 999px;
}
.als-color-picker {
	border-bottom: 1px solid var(--als-border);
	padding-bottom: 9px;
}
.als-swatch {
	width: 20px;
	height: 20px;
	flex-basis: 20px;
}
.als-host-panel {
	padding: 8px;
	gap: 7px;
}
/* Files/Live: same left-bar active language as People same-file */
.als-row-active {
	box-shadow: inset 3px 0 0 var(--als-accent);
}
/* Join room card: compact aligned row; Join is the accent-outline CTA */
.als-card:has(.als-input-code) {
	gap: 8px;
}
.als-card:has(.als-input-code) > .als-btn {
	height: 34px;
	font-size: 12px;
	border-color: color-mix(in srgb, var(--als-accent) 45%, transparent);
	color: var(--als-accent);
}
.als-card:has(.als-input-code) > .als-btn:hover {
	border-color: var(--als-accent);
}
.als-input-code {
	letter-spacing: 0.02em;
}
/* Compact sections + People redesign: tonal mini-cards, presence dots, palette-grid cursor picker */
.als-tab {
	height: 29px;
}
.als-btn-pair, .als-btn-trio, .als-btn-row {
	gap: 4px;
}
@media (min-width: 380px) {
	.als-btn-pair, .als-btn-trio, .als-btn-row {
		gap: 6px;
	}
}
.als-folder-bar {
	padding: 7px;
	gap: 4px;
}
.als-metric {
	padding: 5px 6px;
}
.als-metric-val {
	font-size: 11px;
}
.als-e2ee-bar {
	padding: 5px 6px;
}
.als-feed-item {
	padding: 4px 2px;
}
.als-pstat {
	padding: 5px 4px;
}
.als-pstat:first-child .als-pstat-val {
	color: var(--als-accent);
}
.als-card-tight:has(.als-pcard) .als-list {
	gap: 4px;
}
.als-pcard {
	background: var(--als-surface-2);
	border: 1px solid transparent;
	border-radius: 11px;
	min-height: 44px;
	padding: 7px 8px;
}
.als-pcard-clickable:hover {
	background: var(--als-surface-3);
}
.als-pcard-clickable:focus-visible {
	outline: 2px solid var(--als-accent);
	outline-offset: 2px;
}
.als-pcard-samefile {
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
	box-shadow: inset 3px 0 0 var(--als-accent);
}
.als-avatar {
	position: relative;
	width: 28px;
	height: 28px;
	font-size: 10.5px;
	box-shadow: 0 0 0 2px var(--als-surface-2);
}
.als-avatar::after {
	content: "";
	position: absolute;
	right: -1px;
	bottom: -1px;
	width: 9px;
	height: 9px;
	border-radius: 50%;
	background: var(--als-ok);
	border: 2px solid var(--als-surface-2);
}
.als-color-picker {
	background: var(--als-surface-2);
	border: 1px solid transparent;
	border-radius: var(--als-radius-sm);
	padding: 8px;
	gap: 6px;
}
.als-color-swatches {
	display: grid;
	grid-template-columns: repeat(8, minmax(0, 1fr));
	gap: 6px 2px;
	justify-items: center;
}
.als-swatch {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 22px;
	height: 22px;
	flex-basis: auto;
	background-image: radial-gradient(circle at 35% 30%, rgb(255 255 255 / 0.38), transparent 62%);
	box-shadow: inset 0 -2px 4px rgb(0 0 0 / 0.18), inset 0 1px 1px rgb(255 255 255 / 0.35);
	transition: transform 0.12s ease, box-shadow 0.12s ease;
}
.als-swatch:hover {
	transform: scale(1.12);
}
.als-swatch-active {
	border-color: transparent;
	box-shadow: 0 0 0 2px var(--als-surface-2), 0 0 0 4px currentColor;
}
.als-swatch-active::after {
	content: "✓";
	color: #ffffff;
	font-size: 10px;
	font-weight: 800;
	line-height: 1;
	text-shadow: 0 1px 2px rgb(0 0 0 / 0.4);
}
@media (max-width: 280px) {
	.als-swatch {
		width: 19px;
		height: 19px;
	}
	.als-color-swatches {
		gap: 5px 2px;
	}
}
@media (min-width: 380px) {
	.als-swatch {
		width: 24px;
		height: 24px;
	}
}
/* User cards: compact pass (same-file accents redeclared after .als-pcard so they win) */
.als-pcard {
	gap: 6px;
	padding: 6px 7px;
	min-height: 40px;
	border-radius: 10px;
	box-shadow: inset 0 1px 0 color-mix(in srgb, currentColor 4%, transparent);
}
.als-pcard-samefile {
	background: color-mix(in srgb, var(--als-accent) 12%, transparent);
	border-color: color-mix(in srgb, var(--als-accent) 35%, transparent);
	box-shadow: inset 3px 0 0 var(--als-accent), inset 0 1px 0 color-mix(in srgb, currentColor 5%, transparent);
}
.als-avatar {
	width: 26px;
	height: 26px;
	font-size: 10px;
}
.als-card-tight:has(.als-pcard) .als-list {
	gap: 3px;
}
.als-pcard .als-row-title {
	font-size: 11px;
	line-height: 1.2;
}
.als-pcard .als-row-meta {
	font-size: 9.5px;
}
.als-pcard .als-chip {
	height: 16px;
	font-size: 8.5px;
	padding: 0 5px;
}
.als-pcard .als-caret-tag {
	height: 12px;
}
.als-pbadges {
	margin-top: 2px;
}
@media (max-width: 280px) {
	.als-pcard {
		padding: 6px;
		gap: 5px;
		min-height: 38px;
	}
	.als-avatar {
		width: 24px;
		height: 24px;
		font-size: 9.5px;
	}
	.als-avatar::after {
		width: 8px;
		height: 8px;
	}
}
@media (max-width: 220px) {
	.als-pbadges {
		display: none;
	}
	.als-pcard .als-size {
		display: none;
	}
}
@media (min-width: 380px) {
	.als-pcard {
		padding: 8px 9px;
		min-height: 46px;
		gap: 8px;
	}
	.als-avatar {
		width: 28px;
		height: 28px;
		font-size: 10.5px;
	}
	.als-card-tight:has(.als-pcard) .als-list {
		gap: 5px;
	}
}
/* Cursor picker: springy pick (press wins over hover), check fades/scales in, ring pulse on select */
.als-swatch {
	position: relative;
	transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
}
.als-swatch:hover {
	transform: scale(1.12);
}
.als-swatch:active {
	transform: scale(0.88);
}
@media (hover: none) {
	.als-swatch:hover:not(:active) {
		transform: none;
	}
}
.als-swatch:focus-visible {
	outline: 2px solid var(--als-accent);
	outline-offset: 2px;
}
.als-swatch::before {
	content: "";
	position: absolute;
	inset: -2px;
	border-radius: 50%;
	border: 2px solid currentColor;
	opacity: 0;
	pointer-events: none;
}
.als-swatch-active::before {
	animation: als-pick-ring 0.45s ease-out;
}
@keyframes als-pick-ring {
	from { opacity: 0.75; transform: scale(0.75); }
	to { opacity: 0; transform: scale(1.55); }
}
.als-swatch::after {
	content: "✓";
	display: block;
	color: #ffffff;
	font-size: 10px;
	font-weight: 800;
	line-height: 1;
	text-shadow: 0 1px 1px rgb(0 0 0 / 0.45), 0 0 2px rgb(0 0 0 / 0.3);
	opacity: 0;
	transform: scale(0.4);
	transition: opacity 0.18s ease, transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
}
.als-swatch-active::after {
	opacity: 1;
	transform: scale(1);
}
@media (max-width: 220px) {
	.als-swatch {
		width: 17px;
		height: 17px;
	}
	.als-color-swatches {
		gap: 5px 1px;
	}
}
@media (min-width: 380px) {
	.als-color-swatches {
		gap: 8px 2px;
	}
}
/* Tab numbers removed: Files/People/Live pills are icon + label only (error badge lives in the Live panel head). */
.als-tab-count {
	display: none;
}
/* Users: single compact row — avatar bg already is the profile/cursor color, so name-side color bar and meta row go */
.als-caret-tag {
	display: none;
}
.als-pcard .als-row-meta {
	display: none;
}
.als-pcard {
	min-height: 36px;
}
.als-avatar {
	width: 24px;
	height: 24px;
	font-size: 9.5px;
}
@media (min-width: 380px) {
	.als-pcard {
		min-height: 40px;
		padding: 7px 8px;
	}
	.als-avatar {
		width: 26px;
		height: 26px;
		font-size: 10px;
	}
}
/* Authoritative, high-specificity CSS Grid layout for inline input+button rows
   (Join+Paste, Note+Set). Immune to Acode #sidebar global input/button styles. */
[data-als-host="true"] .als-root .als-input-row {
	display: grid !important;
	grid-template-columns: minmax(0, 1fr) auto !important;
	align-items: center !important;
	align-content: center !important;
	gap: 6px !important;
	width: 100% !important;
	min-width: 0 !important;
	margin: 0 !important;
	padding: 0 !important;
	box-sizing: border-box !important;
}
[data-als-host="true"] .als-root .als-input-row-join {
	grid-template-columns: minmax(0, 1fr) 32px !important;
}
[data-als-host="true"] .als-root .als-input-row-note {
	grid-template-columns: minmax(0, 1fr) auto !important;
}
[data-als-host="true"] .als-root .als-input-row > input.als-input {
	display: block !important;
	width: 100% !important;
	min-width: 0 !important;
	max-width: 100% !important;
	height: 32px !important;
	min-height: 32px !important;
	max-height: 32px !important;
	margin: 0 !important;
	padding: 0 9px !important;
	line-height: normal !important;
	border-radius: var(--als-radius-sm) !important;
	box-sizing: border-box !important;
	vertical-align: middle !important;
	align-self: center !important;
}
[data-als-host="true"] .als-root .als-input-row-note > input.als-input {
	height: 30px !important;
	min-height: 30px !important;
	max-height: 30px !important;
	padding: 0 8px !important;
	font-size: 11.5px !important;
}
[data-als-host="true"] .als-root .als-input-row > button.als-btn-icon {
	display: inline-flex !important;
	align-items: center !important;
	justify-content: center !important;
	width: 32px !important;
	min-width: 32px !important;
	max-width: 32px !important;
	height: 32px !important;
	min-height: 32px !important;
	max-height: 32px !important;
	margin: 0 !important;
	padding: 0 !important;
	line-height: 1 !important;
	border-radius: var(--als-radius-sm) !important;
	box-sizing: border-box !important;
	vertical-align: middle !important;
	align-self: center !important;
	justify-self: end !important;
	box-shadow: none !important;
	transform: none !important;
}
[data-als-host="true"] .als-root .als-input-row > button.als-btn-sm {
	display: inline-flex !important;
	align-items: center !important;
	justify-content: center !important;
	gap: 4px !important;
	width: auto !important;
	min-width: 48px !important;
	max-width: 84px !important;
	height: 30px !important;
	min-height: 30px !important;
	max-height: 30px !important;
	margin: 0 !important;
	padding: 0 11px !important;
	font-size: 11px !important;
	font-weight: 600 !important;
	line-height: 1 !important;
	border-radius: var(--als-radius-sm) !important;
	box-sizing: border-box !important;
	vertical-align: middle !important;
	align-self: center !important;
	justify-self: end !important;
	white-space: nowrap !important;
	box-shadow: none !important;
	transform: none !important;
}
[data-als-host="true"] .als-root .als-input-row > button.als-btn-icon > svg {
	display: block !important;
	margin: 0 !important;
	flex-shrink: 0 !important;
}
[data-als-host="true"] .als-root .als-input-row > button.als-btn-icon:active,
[data-als-host="true"] .als-root .als-input-row > button.als-btn-sm:active {
	transform: scale(0.96) !important;
}
@media (max-width: 260px) {
	[data-als-host="true"] .als-root .als-input-row {
		gap: 4px !important;
	}
	[data-als-host="true"] .als-root .als-input-row > button.als-btn-sm {
		min-width: 40px !important;
		padding: 0 8px !important;
		font-size: 10.5px !important;
	}
}
.als-root ::selection {
	background: color-mix(in srgb, var(--als-accent) 35%, transparent);
}
@media (prefers-reduced-motion: reduce) {
	.als-root *, .als-root *::before, .als-root *::after {
		animation: none !important;
		transition: none !important;
	}
}
/* Modified/new file dot vs linked local folder */
.als-mod-dot {
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: #f59e0b;
	flex-shrink: 0;
	box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.22);
}
/* Fallback colors for older Android WebViews (Chrome 90-110) lacking color-mix() */
@supports not (background: color-mix(in srgb, red 50%, blue)) {
	.als-row-active {
		background: rgba(59, 130, 246, 0.16);
		border-color: rgba(59, 130, 246, 0.42);
	}
	.als-tree-row-folder-open {
		background: rgba(148, 163, 184, 0.12);
	}
	.als-tree-children-active {
		border-left-color: rgba(59, 130, 246, 0.55);
	}
	.als-depth-chip {
		background: rgba(59, 130, 246, 0.16);
		border-color: rgba(59, 130, 246, 0.35);
	}
	.als-notice-warn {
		background: rgba(245, 158, 11, 0.14);
		border-color: rgba(245, 158, 11, 0.38);
	}
	.als-notice-error {
		background: rgba(239, 68, 68, 0.14);
		border-color: rgba(239, 68, 68, 0.38);
	}
	.als-notice-success {
		background: rgba(16, 185, 129, 0.14);
		border-color: rgba(16, 185, 129, 0.38);
	}
	.als-busy-bar {
		background: rgba(59, 130, 246, 0.14);
		border-color: rgba(59, 130, 246, 0.38);
	}
	.als-chip-ok {
		background: rgba(16, 185, 129, 0.16);
		border-color: rgba(16, 185, 129, 0.35);
	}
	.als-chip-warn {
		background: rgba(245, 158, 11, 0.16);
		border-color: rgba(245, 158, 11, 0.35);
	}
	.als-chip-err {
		background: rgba(239, 68, 68, 0.16);
		border-color: rgba(239, 68, 68, 0.35);
	}
	.als-chip-blue {
		background: rgba(59, 130, 246, 0.16);
		border-color: rgba(59, 130, 246, 0.35);
	}
}
`;

export interface SidebarViewModel {
	unsupportedReason: string | null;
	displayName: string;
	signalingMode: SignalingMode;
	zeroStorage: boolean;
	rememberLastRoom: boolean;
	maxDirectPeers: number;
	customTurnUrl: string;
	lastCode: string | null;
	busy: boolean;
	busyMessage: string | null;
	hasProjectFolder: boolean;
	lastShareReport: ShareReport | null;
	activeFilePath: string | null;
	modifiedPaths: Set<string>;
	canSaveToDevice: boolean;
	linkedFolderName: string | null;
	folderMatch: FolderMatchResult;
	showInstallPrompt: boolean;
	followHost: boolean;
	cursorColor: string;
	idleNotice: SessionNotice | null;
	session: SessionSnapshot | null;
}

export interface SidebarCallbacks {
	onDisplayNameChange: (name: string) => void;
	onSignalingModeChange: (mode: SignalingMode) => void;
	onZeroStorageChange: (enabled: boolean) => void;
	onRememberLastRoomChange: (enabled: boolean) => void;
	onMaxDirectPeersChange: (count: number) => void;
	onCustomTurnUrlChange: (url: string) => void;
	onCursorColorChange: (color: string) => void;
	onFollowHostChange: (enabled: boolean) => void;
	onReadOnlyChange: (readOnly: boolean) => void;
	onRoomLockedChange: (locked: boolean) => void;
	onAnnouncementChange: (text: string) => void;
	onBringAllHere: () => void;
	onJumpToBeacon: () => void;
	onCreateRoom: () => void;
	onJoinRoom: (code: string) => void;
	onRejoinLast: () => void;
	onForgetLast: () => void;
	onRetry: () => void;
	onSwitchRelay: () => void;
	onForceResync: () => void;
	onCopyDiagnostics: () => Promise<string>;
	onClearLogs: () => void;
	onDismissNotice: () => void;
	onShareOpenFiles: () => void;
	onShareProject: () => void;
	onShareFolder: () => void;
	onShareFile: () => void;
	onCancelShare: () => void;
	onDismissShareReport: () => void;
	onRemoveFile: (path: string) => void;
	onRemoveFolder: (folderPath: string) => void;
	onInstallProject: () => void;
	onLinkFolder: () => void;
	onDismissInstallPrompt: () => void;
	onSaveToDevice: () => void;
	onOpenFile: (path: string) => void;
	onFollowParticipant: (participant: ParticipantInfo) => void;
	onLeaveRoom: () => void;
}

function injectStyles(): void {
	let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
	if (!style) {
		style = document.createElement("style");
		style.id = STYLE_ID;
		document.head.appendChild(style);
	}
	style.textContent = CSS;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

// Safe DOM SVG builder (zero innerHTML)
function createIcon(paths: string[], size = 14, strokeWidth = 2): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", String(size));
	svg.setAttribute("height", String(size));
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", String(strokeWidth));
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	for (const d of paths) {
		const p = document.createElementNS(SVG_NS, "path");
		p.setAttribute("d", d);
		svg.appendChild(p);
	}
	return svg;
}

function createBrandLogo(): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "18");
	svg.setAttribute("height", "18");
	svg.setAttribute("fill", "none");
	svg.setAttribute("aria-hidden", "true");

	const leftBracket = document.createElementNS(SVG_NS, "path");
	leftBracket.setAttribute("d", "M9.5 6.5L4 12l5.5 5.5");
	leftBracket.setAttribute("stroke", "#ffffff");
	leftBracket.setAttribute("stroke-width", "2.2");
	leftBracket.setAttribute("stroke-linecap", "round");
	leftBracket.setAttribute("stroke-linejoin", "round");

	const rightBracket = document.createElementNS(SVG_NS, "path");
	rightBracket.setAttribute("d", "M14.5 6.5L20 12l-5.5 5.5");
	rightBracket.setAttribute("stroke", "#ffffff");
	rightBracket.setAttribute("stroke-width", "2.2");
	rightBracket.setAttribute("stroke-linecap", "round");
	rightBracket.setAttribute("stroke-linejoin", "round");

	const line = document.createElementNS(SVG_NS, "line");
	line.setAttribute("x1", "8.5");
	line.setAttribute("y1", "12");
	line.setAttribute("x2", "15.5");
	line.setAttribute("y2", "12");
	line.setAttribute("stroke", "#3b82f6");
	line.setAttribute("stroke-width", "2");

	const dotL = document.createElementNS(SVG_NS, "circle");
	dotL.setAttribute("cx", "8.5");
	dotL.setAttribute("cy", "12");
	dotL.setAttribute("r", "1.7");
	dotL.setAttribute("fill", "#ffffff");

	const dotR = document.createElementNS(SVG_NS, "circle");
	dotR.setAttribute("cx", "15.5");
	dotR.setAttribute("cy", "12");
	dotR.setAttribute("r", "1.7");
	dotR.setAttribute("fill", "#3b82f6");

	svg.append(leftBracket, rightBracket, line, dotL, dotR);
	return svg;
}

const ICONS = {
	plus: ["M12 5v14", "M5 12h14"],
	login: ["M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4", "M10 17l5-5-5-5", "M15 12H3"],
	paste: ["M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1z", "M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"],
	copy: ["M9 9h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2z", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
	check: ["M20 6L9 17l-5-5"],
	share: ["M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8", "M16 6l-4-4-4 4", "M12 2v13"],
	refresh: ["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"],
	radio: ["M5 12.55a11 11 0 0 1 14 0", "M8.5 16.05a6 6 0 0 1 7 0", "M12 20h.01"],
	logout: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "M16 17l5-5-5-5", "M21 12H9"],
	file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"],
	folder: ["M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"],
	save: ["M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z", "M17 21v-8H7v8", "M7 3v5h8"],
	lock: ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z"],
	chev: ["M6 9l6 6 6-6"],
	x: ["M18 6L6 18", "M6 6l12 12"],
	trash: ["M3 6h18", "M8 6V4h8v2", "M19 6l-1 14H6L5 6"],
	clock: ["M12 6v6l4 2", "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z"],
	users: ["M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M23 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
	activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
};

function getInitials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return "?";
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
	return (parts[0][0] + parts[1][0]).toUpperCase();
}

function getFileExtStyle(path: string): { label: string; color: string } {
	const dot = path.lastIndexOf(".");
	const ext = dot >= 0 && dot < path.length - 1 ? path.slice(dot + 1).toLowerCase() : "";
	const short = ext ? ext.slice(0, 3) : "txt";
	switch (ext) {
		case "ts":
		case "tsx":
			return { label: short, color: "#3b82f6" };
		case "js":
		case "jsx":
		case "mjs":
		case "cjs":
			return { label: short, color: "#eab308" };
		case "py":
			return { label: "py", color: "#22c55e" };
		case "html":
		case "htm":
			return { label: "htm", color: "#f97316" };
		case "css":
		case "scss":
		case "less":
			return { label: short, color: "#a855f7" };
		case "json":
		case "yaml":
		case "yml":
		case "toml":
			return { label: short, color: "#06b6d4" };
		case "md":
		case "txt":
			return { label: short, color: "#94a3b8" };
		case "rs":
		case "go":
		case "kt":
		case "java":
		case "c":
		case "cpp":
			return { label: short, color: "#f43f5e" };
		default:
			return { label: short, color: "#64748b" };
	}
}

function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace("#", "");
	if (clean.length !== 6) return `rgba(100, 116, 139, ${alpha})`;
	const r = parseInt(clean.slice(0, 2), 16);
	const g = parseInt(clean.slice(2, 4), 16);
	const b = parseInt(clean.slice(4, 6), 16);
	if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
		return `rgba(100, 116, 139, ${alpha})`;
	}
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

interface CordovaClipboard {
	copy?: (text: string, onSuccess?: () => void, onError?: (err: unknown) => void) => void;
	paste?: (onSuccess: (text: string) => void, onError?: (err: unknown) => void) => void;
}

function getCordovaClipboard(): CordovaClipboard | null {
	try {
		const win = window as unknown as {
			cordova?: { plugins?: { clipboard?: CordovaClipboard } };
		};
		return win.cordova?.plugins?.clipboard ?? null;
	} catch {
		return null;
	}
}

async function copyTextWithFallback(text: string): Promise<boolean> {
	// 1. Native Android Cordova clipboard (most reliable in Acode WebView)
	const native = getCordovaClipboard();
	if (typeof native?.copy === "function") {
		const ok = await new Promise<boolean>((resolve) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					resolve(false);
				}
			}, 1200);
			try {
				native.copy!(
					text,
					() => {
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve(true);
						}
					},
					() => {
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve(false);
						}
					},
				);
			} catch {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					resolve(false);
				}
			}
		});
		if (ok) return true;
	}
	// 2. Standard browser Clipboard API
	if (navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// fall through
		}
	}
	// 3. Legacy execCommand fallback
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "true");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(ta);
		return ok;
	} catch {
		return false;
	}
}

type ReadClipboardResult =
	| { ok: true; text: string }
	| { ok: false; reason: "unavailable" | "denied" };

async function readClipboardWithFallback(): Promise<ReadClipboardResult> {
	// 1. Native Android Cordova clipboard (works reliably in Acode mobile app)
	const native = getCordovaClipboard();
	if (typeof native?.paste === "function") {
		const res = await new Promise<ReadClipboardResult | null>((resolve) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					resolve(null);
				}
			}, 1500);
			try {
				native.paste!(
					(text) => {
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve({ ok: true, text: typeof text === "string" ? text : "" });
						}
					},
					() => {
						if (!settled) {
							settled = true;
							clearTimeout(timer);
							resolve(null);
						}
					},
				);
			} catch {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					resolve(null);
				}
			}
		});
		if (res) return res;
	}

	// 2. Standard browser Clipboard API
	if (typeof navigator.clipboard?.readText === "function") {
		try {
			const text = await navigator.clipboard.readText();
			return { ok: true, text: typeof text === "string" ? text : "" };
		} catch (err) {
			const name = err instanceof Error ? err.name : "";
			if (name === "NotAllowedError" || name === "SecurityError") {
				return { ok: false, reason: "denied" };
			}
		}
	}

	// 3. Legacy execCommand("paste") fallback (supported in some older WebViews)
	try {
		const ta = document.createElement("textarea");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		ta.style.left = "-9999px";
		ta.setAttribute("aria-hidden", "true");
		document.body.appendChild(ta);
		ta.focus();
		const ok = document.execCommand("paste");
		const val = ta.value;
		document.body.removeChild(ta);
		if (ok && typeof val === "string") {
			return { ok: true, text: val };
		}
	} catch {
		// fall through
	}

	return { ok: false, reason: "unavailable" };
}

interface CustomSelectOption<T extends string> {
	value: T;
	label: string;
	sub?: string;
}

class CustomSelect<T extends string> {
	readonly root: HTMLElement;
	private readonly trigger: HTMLButtonElement;
	private readonly triggerLabel: HTMLElement;
	private readonly triggerSub: HTMLElement;
	private readonly menu: HTMLElement;
	private readonly optionButtons: Array<{
		value: T;
		btn: HTMLButtonElement;
	}> = [];
	private readonly options: CustomSelectOption<T>[];
	private readonly onChange: (value: T) => void;
	private readonly onOpenRequest?: () => void;

	private currentValue: T;
	private isOpen = false;

	constructor(
		ariaLabel: string,
		options: CustomSelectOption<T>[],
		initialValue: T,
		onChange: (value: T) => void,
		onOpenRequest?: () => void,
	) {
		this.options = options;
		this.currentValue = initialValue;
		this.onChange = onChange;
		this.onOpenRequest = onOpenRequest;

		this.root = el("div", "als-cs");

		this.trigger = el("button", "als-cs-trigger");
		this.trigger.type = "button";
		this.trigger.setAttribute("aria-haspopup", "listbox");
		this.trigger.setAttribute("aria-expanded", "false");
		this.trigger.setAttribute("aria-label", ariaLabel);

		const copy = el("div", "als-cs-trigger-copy");
		this.triggerLabel = el("span", "als-cs-trigger-label");
		this.triggerSub = el("span", "als-cs-trigger-sub");
		copy.append(this.triggerLabel, this.triggerSub);

		const chev = createIcon(ICONS.chev, 14);
		chev.classList.add("als-cs-chev");
		this.trigger.append(copy, chev);

		this.trigger.addEventListener("click", (ev) => {
			ev.stopPropagation();
			this.toggle();
		});
		this.trigger.addEventListener("keydown", (ev) => {
			if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				if (!this.isOpen) this.open();
				const idx = this.optionButtons.findIndex((o) => o.value === this.currentValue);
				const step = ev.key === "ArrowDown" ? 1 : -1;
				const next =
					(idx + step + this.optionButtons.length) % this.optionButtons.length;
				this.optionButtons[next]?.btn.focus();
			} else if (ev.key === "Escape" && this.isOpen) {
				ev.preventDefault();
				this.close();
			}
		});

		this.menu = el("div", "als-cs-menu als-hidden");
		this.menu.setAttribute("role", "listbox");
		this.menu.setAttribute("aria-label", ariaLabel);

		for (let i = 0; i < options.length; i++) {
			const opt = options[i];
			const btn = el("button", "als-cs-option");
			btn.type = "button";
			btn.setAttribute("role", "option");
			btn.setAttribute("aria-selected", opt.value === initialValue ? "true" : "false");

			const optCopy = el("div", "als-cs-opt-copy");
			optCopy.appendChild(el("span", "als-cs-opt-label", opt.label));
			if (opt.sub) {
				optCopy.appendChild(el("span", "als-cs-opt-sub", opt.sub));
			}

			const check = createIcon(ICONS.check, 13, 2.4);
			check.classList.add("als-cs-check");
			btn.append(optCopy, check);

			btn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.select(opt.value);
			});
			btn.addEventListener("keydown", (ev) => {
				if (ev.key === "ArrowDown") {
					ev.preventDefault();
					this.optionButtons[(i + 1) % this.optionButtons.length]?.btn.focus();
				} else if (ev.key === "ArrowUp") {
					ev.preventDefault();
					this.optionButtons[
						(i - 1 + this.optionButtons.length) % this.optionButtons.length
					]?.btn.focus();
				} else if (ev.key === "Escape") {
					ev.preventDefault();
					this.close();
					this.trigger.focus();
				}
			});

			this.optionButtons.push({ value: opt.value, btn });
			this.menu.appendChild(btn);
		}

		this.root.append(this.trigger, this.menu);
		this.syncDisplay();
	}

	private select(value: T): void {
		const changed = value !== this.currentValue;
		this.currentValue = value;
		this.syncDisplay();
		this.close();
		this.trigger.focus();
		if (changed) {
			this.onChange(value);
		}
	}

	private syncDisplay(): void {
		const active =
			this.options.find((o) => o.value === this.currentValue) ?? this.options[0];
		if (!active) return;
		this.triggerLabel.textContent = active.label;
		this.triggerSub.textContent = active.sub ?? "";
		this.triggerSub.classList.toggle("als-hidden", !active.sub);
		for (const item of this.optionButtons) {
			item.btn.setAttribute(
				"aria-selected",
				item.value === this.currentValue ? "true" : "false",
			);
		}
	}

	setValue(value: T): void {
		if (value === this.currentValue) return;
		this.currentValue = value;
		this.syncDisplay();
	}

	setDisabled(disabled: boolean): void {
		this.trigger.disabled = disabled;
		if (disabled && this.isOpen) {
			this.close();
		}
	}

	open(): void {
		if (this.isOpen || this.trigger.disabled) return;
		this.onOpenRequest?.();
		this.isOpen = true;
		this.trigger.setAttribute("aria-expanded", "true");
		this.menu.classList.remove("als-hidden");
	}

	close(): void {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.trigger.setAttribute("aria-expanded", "false");
		this.menu.classList.add("als-hidden");
	}

	toggle(): void {
		if (this.isOpen) this.close();
		else this.open();
	}

	contains(target: Node | null): boolean {
		return Boolean(target && this.root.contains(target));
	}
}

export class LiveShareSidebar {
	private readonly container: HTMLElement;
	private readonly callbacks: SidebarCallbacks;
	private readonly root: HTMLElement;
	private readonly ramBadge: HTMLElement;

	// Idle view
	private readonly idleView: HTMLElement;
	private readonly unsupportedBanner: HTMLElement;
	private readonly unsupportedText: HTMLElement;
	private readonly idleNoticeWrap: HTMLElement;
	private readonly nameInput: HTMLInputElement;
	private readonly createBtn: HTMLButtonElement;
	private readonly codeInput: HTMLInputElement;
	private readonly pasteBtn: HTMLButtonElement;
	private readonly joinBtn: HTMLButtonElement;
	private readonly codeError: HTMLElement;
	private readonly recentWrap: HTMLElement;
	private readonly rejoinBtn: HTMLButtonElement;
	private readonly forgetBtn: HTMLButtonElement;
	private readonly modeSelect: CustomSelect<SignalingMode>;
	private readonly maxDirectSelect: CustomSelect<string>;
	private readonly customTurnInput: HTMLInputElement;
	private readonly zeroStorageCheck: HTMLInputElement;
	private readonly zeroStorageRow: HTMLLabelElement;
	private readonly zeroStorageState: HTMLElement;
	private readonly rememberCodeCheck: HTMLInputElement;
	private readonly rememberCodeRow: HTMLLabelElement;
	private readonly rememberCodeState: HTMLElement;
	private readonly settingsDetails: HTMLDetailsElement;
	private readonly onDocumentClick: (ev: MouseEvent) => void;
	private readonly onDocumentKeydown: (ev: KeyboardEvent) => void;
	private readonly onWindowResize: () => void;
	private resizeObserver: ResizeObserver | null = null;

	// Room view
	private readonly roomView: HTMLElement;
	private readonly statusPill: HTMLElement;
	private readonly statusIndicator: HTMLElement;
	private readonly statusText: HTMLElement;
	private readonly strategyChip: HTMLElement;
	private readonly codeText: HTMLElement;
	private readonly copyBtn: HTMLButtonElement;
	private readonly shareBtn: HTMLButtonElement;
	private readonly resyncBtn: HTMLButtonElement;
	private readonly switchRelayBtn: HTMLButtonElement;
	private readonly leaveBtn: HTMLButtonElement;
	private readonly roomNoticeWrap: HTMLElement;
	private readonly roomHint: HTMLElement;

	// Segmented Tabs
	private readonly tabFilesBtn: HTMLButtonElement;
	private readonly tabFilesCount: HTMLElement;
	private readonly tabPeopleBtn: HTMLButtonElement;
	private readonly tabPeopleCount: HTMLElement;
	private readonly tabLiveBtn: HTMLButtonElement;
	private readonly tabLiveAlert: HTMLElement;

	private readonly panelFiles: HTMLElement;
	private readonly panelPeople: HTMLElement;
	private readonly panelLive: HTMLElement;

	// Files panel
	private readonly installPromptWrap: HTMLElement;
	private readonly installPromptTitle: HTMLElement;
	private readonly installPromptSub: HTMLElement;
	private readonly installNowBtn: HTMLButtonElement;
	private readonly installSkipBtn: HTMLButtonElement;
	private readonly folderBar: HTMLElement;
	private readonly folderBarName: HTMLElement;
	private readonly folderBarChip: HTMLElement;
	private readonly folderBarSub: HTMLElement;
	private readonly folderInstallBtn: HTMLButtonElement;
	private readonly folderLinkBtn: HTMLButtonElement;
	private readonly hostActions: HTMLElement;
	private readonly shareProjectBtn: HTMLButtonElement;
	private readonly shareFolderBtn: HTMLButtonElement;
	private readonly shareFileBtn: HTMLButtonElement;
	private readonly shareTabsBtn: HTMLButtonElement;
	private readonly saveDeviceBtn: HTMLButtonElement;
	private readonly busyRow: HTMLElement;
	private readonly busyText: HTMLElement;
	private readonly stopShareBtn: HTMLButtonElement;
	private readonly shareReportWrap: HTMLElement;
	private readonly treeToolbar: HTMLElement;
	private readonly treeProjectName: HTMLElement;
	private readonly treeModeBtn: HTMLButtonElement;
	private readonly treeToggleAllBtn: HTMLButtonElement;
	private readonly fileFilter: HTMLInputElement;
	private readonly filesList: HTMLElement;

	// People panel
	private readonly announcementBar: HTMLElement;
	private readonly announcementText: HTMLElement;
	private readonly beaconBar: HTMLElement;
	private readonly beaconText: HTMLElement;
	private readonly beaconJumpBtn: HTMLButtonElement;
	private readonly statOnlineVal: HTMLElement;
	private readonly statInFileVal: HTMLElement;
	private readonly statSyncedVal: HTMLElement;
	private readonly colorSwatches: Array<{ color: string; btn: HTMLButtonElement }> = [];
	private readonly hostControlBox: HTMLElement;
	private readonly bringAllBtn: HTMLButtonElement;
	private readonly readOnlyCheck: HTMLInputElement;
	private readonly readOnlyRow: HTMLLabelElement;
	private readonly readOnlyState: HTMLElement;
	private readonly lockRoomCheck: HTMLInputElement;
	private readonly lockRoomRow: HTMLLabelElement;
	private readonly lockRoomState: HTMLElement;
	private readonly announceInput: HTMLInputElement;
	private readonly announceSendBtn: HTMLButtonElement;
	private readonly guestFollowRow: HTMLLabelElement;
	private readonly guestFollowCheck: HTMLInputElement;
	private readonly guestFollowState: HTMLElement;
	private readonly participantFilter: HTMLInputElement;
	private readonly participantsList: HTMLElement;
	private lastBeaconTs = 0;

	// Live panel
	private readonly e2eeStats: HTMLElement;
	private readonly metricTopology: HTMLElement;
	private readonly metricLatency: HTMLElement;
	private readonly metricTraffic: HTMLElement;
	private readonly metricUptime: HTMLElement;
	private readonly metricOverlay: HTMLElement;
	private readonly copyDiagBtn: HTMLButtonElement;
	private readonly clearLogsBtn: HTMLButtonElement;
	private readonly errorSection: HTMLElement;
	private readonly errorBadge: HTMLElement;
	private readonly errorFeed: HTMLElement;
	private readonly activityFeed: HTMLElement;

	private currentCode = "";
	private codeExpanded = false;
	private activeTab: RoomTab = "files";
	private lastVm: SidebarViewModel | null = null;
	private participantQuery = "";
	private fileQuery = "";
	private fileViewMode: "tree" | "flat" = "tree";
	private expandedFolders = new Set<string>();
	private initializedTreeExpand = false;
	private reportExpanded = false;
	private flatRenderLimit = 200;
	private expandedFolderLimits = new Map<string, number>();

	private copyResetTimer: ReturnType<typeof setTimeout> | null = null;
	private diagResetTimer: ReturnType<typeof setTimeout> | null = null;
	private nameInputTimer: ReturnType<typeof setTimeout> | null = null;
	private buttonLoadTimers = new Set<ReturnType<typeof setTimeout>>();
	private lastParticipantsKey = "";
	private lastFilesKey = "";
	private lastActivityKey = "";
	private lastErrorsKey = "";

	constructor(container: HTMLElement, callbacks: SidebarCallbacks) {
		injectStyles();
		this.container = container;
		this.container.setAttribute("data-als-host", "true");
		this.callbacks = callbacks;

		// Keep Acode's `.scroll` class on the root scroller per official Acode docs
		// so sidebar touch-swipe handlers never hijack vertical scrolling.
		this.root = el("div", "als-root scroll");

		// ---------- HEADER ----------
		const header = el("div", "als-header");
		const brand = el("div", "als-brand");
		const logo = el("div", "als-logo");
		logo.appendChild(createBrandLogo());
		const brandText = el("div", "als-brand-text");
		brandText.appendChild(el("h2", "als-title", "Live Code"));
		brand.append(logo, brandText);

		const badges = el("div", "als-header-badges");
		this.ramBadge = el("span", "als-chip als-chip-blue als-hidden", "RAM");
		const e2eeChip = el("span", "als-chip als-chip-ok");
		e2eeChip.append(createIcon(ICONS.lock, 9, 2.4), el("span", undefined, "E2EE"));
		badges.append(this.ramBadge, e2eeChip);

		header.append(brand, badges);
		this.root.appendChild(header);

		// ---------- IDLE VIEW ----------
		this.idleView = el("div", "als-stack");

		this.unsupportedBanner = el("div", "als-notice als-notice-error als-hidden");
		this.unsupportedText = el("div");
		this.unsupportedBanner.appendChild(this.unsupportedText);
		this.idleView.appendChild(this.unsupportedBanner);

		this.idleNoticeWrap = el("div", "als-hidden");
		this.idleView.appendChild(this.idleNoticeWrap);

		// Profile + Create Room card
		const createCard = el("div", "als-card");
		createCard.appendChild(el("label", "als-label", "Display name"));
		this.nameInput = el("input", "als-input");
		this.nameInput.type = "text";
		this.nameInput.maxLength = 24;
		this.nameInput.placeholder = "Your name (e.g. Alex)";
		this.nameInput.autocomplete = "off";
		this.nameInput.addEventListener("input", () => {
			if (this.nameInputTimer !== null) clearTimeout(this.nameInputTimer);
			this.nameInputTimer = setTimeout(() => {
				this.nameInputTimer = null;
				this.callbacks.onDisplayNameChange(this.nameInput.value);
			}, 200);
		});
		createCard.appendChild(this.nameInput);

		this.createBtn = el("button", "als-btn als-btn-primary als-btn-lg");
		this.createBtn.type = "button";
		this.createBtn.append(createIcon(ICONS.plus, 15, 2.4), el("span", undefined, "Create Room"));
		this.createBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.createBtn, "Creating…", 420);
			this.callbacks.onDisplayNameChange(this.nameInput.value);
			this.callbacks.onCreateRoom();
		});
		createCard.appendChild(this.createBtn);
		this.idleView.appendChild(createCard);

		// Join card
		const joinCard = el("div", "als-card");
		joinCard.appendChild(el("label", "als-label", "Join room"));
		const joinRow = el("div", "als-input-row als-input-row-join");
		this.codeInput = el("input", "als-input als-input-code");
		this.codeInput.type = "text";
		this.codeInput.placeholder = "AL-XXXX-XXXX-…";
		this.codeInput.setAttribute("autocapitalize", "characters");
		this.codeInput.setAttribute("spellcheck", "false");
		this.codeInput.autocomplete = "off";
		this.codeInput.addEventListener("input", () => {
			this.validateJoinInput(false);
		});
		this.codeInput.addEventListener("paste", (ev) => {
			const pasted = ev.clipboardData?.getData("text");
			if (typeof pasted !== "string") return;
			ev.preventDefault();
			this.applySmartInviteText(pasted);
		});
		this.codeInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				this.attemptJoin();
			}
		});
		this.pasteBtn = el("button", "als-btn als-btn-icon");
		this.pasteBtn.type = "button";
		this.pasteBtn.title = "Paste invite code";
		this.pasteBtn.setAttribute("aria-label", "Paste invite code");
		this.pasteBtn.appendChild(createIcon(ICONS.paste, 14));
		this.pasteBtn.addEventListener("click", () => void this.pasteIntoJoinInput());
		joinRow.append(this.codeInput, this.pasteBtn);
		joinCard.appendChild(joinRow);

		this.codeError = el("div", "als-inline-error als-hidden");
		joinCard.appendChild(this.codeError);

		this.joinBtn = el("button", "als-btn");
		this.joinBtn.type = "button";
		this.joinBtn.append(createIcon(ICONS.login, 14), el("span", undefined, "Join with code"));
		this.joinBtn.addEventListener("click", () => this.attemptJoin());
		joinCard.appendChild(this.joinBtn);
		this.idleView.appendChild(joinCard);

		// Recent room pill
		this.recentWrap = el("div", "als-card als-card-tight als-hidden");
		const recentRow = el("div", "als-recent-row");
		this.rejoinBtn = el("button", "als-btn als-btn-sm als-recent-btn");
		this.rejoinBtn.type = "button";
		this.rejoinBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.rejoinBtn, "Rejoining…", 420);
			this.callbacks.onDisplayNameChange(this.nameInput.value);
			this.callbacks.onRejoinLast();
		});
		this.forgetBtn = el("button", "als-btn als-btn-sm als-btn-icon");
		this.forgetBtn.type = "button";
		this.forgetBtn.title = "Forget recent room";
		this.forgetBtn.setAttribute("aria-label", "Forget recent room");
		this.forgetBtn.appendChild(createIcon(ICONS.x, 13));
		this.forgetBtn.addEventListener("click", () => this.callbacks.onForgetLast());
		recentRow.append(this.rejoinBtn, this.forgetBtn);
		this.recentWrap.appendChild(recentRow);
		this.idleView.appendChild(this.recentWrap);

		// Settings accordion
		this.settingsDetails = el("details", "als-card als-card-tight als-details");
		const settingsSum = el("summary");
		settingsSum.append(el("span", undefined, "Settings · Network & Privacy"));
		const sChev = createIcon(ICONS.chev, 14);
		sChev.classList.add("als-chev");
		settingsSum.appendChild(sChev);
		this.settingsDetails.appendChild(settingsSum);

		const settingsBody = el("div", "als-details-body");

		const modeWrap = el("div", "als-setting-group");
		modeWrap.appendChild(el("span", "als-label", "Signaling network"));
		this.modeSelect = new CustomSelect<SignalingMode>(
			"Signaling network",
			[
				{ value: "auto", label: "Auto fallback", sub: "Tries Nostr → Torrent → MQTT" },
				{ value: "nostr", label: "Nostr relays", sub: "Fast default public pool" },
				{ value: "torrent", label: "BitTorrent trackers", sub: "WebTorrent signaling fallback" },
				{ value: "mqtt", label: "MQTT brokers", sub: "WebSocket broker fallback" },
			],
			"auto",
			(val) => this.callbacks.onSignalingModeChange(val),
			() => this.maxDirectSelect.close(),
		);
		modeWrap.appendChild(this.modeSelect.root);
		settingsBody.appendChild(modeWrap);

		const directWrap = el("div", "als-setting-group");
		directWrap.appendChild(el("span", "als-label", "Max direct links (up to 64 users)"));
		this.maxDirectSelect = new CustomSelect<string>(
			"Max direct WebRTC links per device",
			[
				{ value: "4", label: "4 direct links", sub: "Best battery for large rooms" },
				{ value: "6", label: "6 direct links (default)", sub: "Balanced speed & battery" },
				{ value: "8", label: "8 direct links", sub: "Lower latency on mid/high phones" },
				{ value: "12", label: "12 direct links", sub: "Fast Wi-Fi / tablet / desktop" },
			],
			"6",
			(val) => this.callbacks.onMaxDirectPeersChange(Number(val) || 6),
			() => this.modeSelect.close(),
		);
		directWrap.appendChild(this.maxDirectSelect.root);
		settingsBody.appendChild(directWrap);

		this.settingsDetails.addEventListener("toggle", () => {
			if (!this.settingsDetails.open) {
				this.modeSelect.close();
				this.maxDirectSelect.close();
			}
		});

		this.onDocumentClick = (ev: MouseEvent) => {
			const target = ev.target as Node | null;
			if (!this.modeSelect.contains(target)) this.modeSelect.close();
			if (!this.maxDirectSelect.contains(target)) this.maxDirectSelect.close();
		};
		this.onDocumentKeydown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") {
				this.modeSelect.close();
				this.maxDirectSelect.close();
			}
		};
		document.addEventListener("click", this.onDocumentClick);
		document.addEventListener("keydown", this.onDocumentKeydown);

		const zeroToggle = this.createToggleRow(
			"Zero-storage mode",
			"RAM only — no cache or IDs saved",
			(checked) => this.callbacks.onZeroStorageChange(checked),
		);
		this.zeroStorageRow = zeroToggle.row;
		this.zeroStorageCheck = zeroToggle.input;
		this.zeroStorageState = zeroToggle.state;
		settingsBody.appendChild(zeroToggle.row);

		const remToggle = this.createToggleRow(
			"Remember invite code",
			"Off by default for privacy",
			(checked) => this.callbacks.onRememberLastRoomChange(checked),
		);
		this.rememberCodeRow = remToggle.row;
		this.rememberCodeCheck = remToggle.input;
		this.rememberCodeState = remToggle.state;
		settingsBody.appendChild(remToggle.row);

		const turnWrap = el("div", "als-setting-group");
		turnWrap.appendChild(el("span", "als-label", "Custom TURN server (optional)"));
		this.customTurnInput = el("input", "als-input als-input-sm");
		this.customTurnInput.type = "text";
		this.customTurnInput.placeholder = "turn:user:pass@host:3478";
		this.customTurnInput.autocomplete = "off";
		this.customTurnInput.setAttribute("spellcheck", "false");
		this.customTurnInput.addEventListener("change", () => {
			this.callbacks.onCustomTurnUrlChange(this.customTurnInput.value);
		});
		this.customTurnInput.addEventListener("blur", () => {
			this.callbacks.onCustomTurnUrlChange(this.customTurnInput.value);
		});
		turnWrap.appendChild(this.customTurnInput);
		settingsBody.appendChild(turnWrap);

		this.settingsDetails.appendChild(settingsBody);
		this.idleView.appendChild(this.settingsDetails);
		this.root.appendChild(this.idleView);

		// ---------- ROOM VIEW ----------
		this.roomView = el("div", "als-stack als-hidden");

		// Compact Top Control Card
		const topCard = el("div", "als-card als-card-tight");
		const statusLine = el("div", "als-status-line");
		this.statusPill = el("span", "als-status-pill");
		this.statusIndicator = el("span", "als-spinner");
		this.statusText = el("span", undefined, "Connecting…");
		this.statusPill.append(this.statusIndicator, this.statusText);
		this.strategyChip = el("span", "als-chip");
		statusLine.append(this.statusPill, this.strategyChip);
		topCard.appendChild(statusLine);

		// Invite code compact bar
		const codeBar = el("div", "als-code-bar");
		this.codeText = el("div", "als-code-text");
		this.codeText.title = "Tap to expand or collapse full invite code";
		this.codeText.addEventListener("click", () => {
			this.codeExpanded = !this.codeExpanded;
			this.updateCodeDisplay();
		});
		this.copyBtn = el("button", "als-btn als-btn-sm als-btn-icon");
		this.copyBtn.type = "button";
		this.copyBtn.title = "Copy invite code";
		this.copyBtn.setAttribute("aria-label", "Copy invite code");
		this.copyBtn.appendChild(createIcon(ICONS.copy, 13));
		this.copyBtn.addEventListener("click", () => void this.copyCode());

		this.shareBtn = el("button", "als-btn als-btn-sm als-btn-icon");
		this.shareBtn.type = "button";
		this.shareBtn.title = "Share invite code";
		this.shareBtn.setAttribute("aria-label", "Share invite code");
		this.shareBtn.appendChild(createIcon(ICONS.share, 13));
		this.shareBtn.addEventListener("click", () => void this.shareCode());
		codeBar.append(this.codeText, this.copyBtn, this.shareBtn);
		topCard.appendChild(codeBar);

		// Compact quick-action trio
		const trio = el("div", "als-btn-trio");
		this.resyncBtn = el("button", "als-btn als-btn-sm");
		this.resyncBtn.type = "button";
		this.resyncBtn.append(createIcon(ICONS.refresh, 12), el("span", undefined, "Sync"));
		this.resyncBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.resyncBtn, "Syncing", 650);
			this.callbacks.onForceResync();
		});

		this.switchRelayBtn = el("button", "als-btn als-btn-sm");
		this.switchRelayBtn.type = "button";
		this.switchRelayBtn.append(createIcon(ICONS.radio, 12), el("span", undefined, "Relay"));
		this.switchRelayBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.switchRelayBtn, "Switching", 700);
			this.callbacks.onSwitchRelay();
		});

		this.leaveBtn = el("button", "als-btn als-btn-sm als-btn-danger-ghost");
		this.leaveBtn.type = "button";
		this.leaveBtn.append(createIcon(ICONS.logout, 12), el("span", undefined, "Leave"));
		this.leaveBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.leaveBtn, "Leaving", 450);
			this.callbacks.onLeaveRoom();
		});
		trio.append(this.resyncBtn, this.switchRelayBtn, this.leaveBtn);
		topCard.appendChild(trio);

		this.roomView.appendChild(topCard);

		this.roomNoticeWrap = el("div", "als-hidden");
		this.roomView.appendChild(this.roomNoticeWrap);

		this.announcementBar = el("div", "als-announce als-hidden");
		this.announcementText = el("span", "als-announce-text");
		this.announcementBar.append(createIcon(ICONS.radio, 12), this.announcementText);
		this.roomView.appendChild(this.announcementBar);

		this.beaconBar = el("div", "als-beacon als-hidden");
		this.beaconText = el("span", "als-announce-text");
		this.beaconJumpBtn = el("button", "als-btn als-btn-sm als-btn-primary", "Jump");
		this.beaconJumpBtn.type = "button";
		this.beaconJumpBtn.style.height = "24px";
		this.beaconJumpBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.beaconJumpBtn, "Going…", 350);
			this.callbacks.onJumpToBeacon();
		});
		this.beaconBar.append(this.beaconText, this.beaconJumpBtn);
		this.roomView.appendChild(this.beaconBar);

		this.roomHint = el("p", "als-hint als-hidden");
		this.roomView.appendChild(this.roomHint);

		// Segmented Pill Tab Bar
		const tabs = el("div", "als-tabs");
		this.tabFilesBtn = el("button", "als-tab als-tab-active");
		this.tabFilesBtn.type = "button";
		this.tabFilesCount = el("span", "als-tab-count", "0");
		const fIcon = el("span", "als-tab-icon");
		fIcon.appendChild(createIcon(ICONS.folder, 12));
		this.tabFilesBtn.append(fIcon, el("span", undefined, "Files"), this.tabFilesCount);
		this.tabFilesBtn.addEventListener("click", () => this.setActiveTab("files"));

		this.tabPeopleBtn = el("button", "als-tab");
		this.tabPeopleBtn.type = "button";
		this.tabPeopleCount = el("span", "als-tab-count", "1");
		const pIcon = el("span", "als-tab-icon");
		pIcon.appendChild(createIcon(ICONS.users, 12));
		this.tabPeopleBtn.append(pIcon, el("span", undefined, "People"), this.tabPeopleCount);
		this.tabPeopleBtn.addEventListener("click", () => this.setActiveTab("people"));

		this.tabLiveBtn = el("button", "als-tab");
		this.tabLiveBtn.type = "button";
		this.tabLiveAlert = el("span", "als-tab-count als-tab-alert als-hidden", "0");
		const lIcon = el("span", "als-tab-icon");
		lIcon.appendChild(createIcon(ICONS.activity, 12));
		this.tabLiveBtn.append(lIcon, el("span", undefined, "Live"), this.tabLiveAlert);
		this.tabLiveBtn.addEventListener("click", () => this.setActiveTab("live"));

		tabs.append(this.tabFilesBtn, this.tabPeopleBtn, this.tabLiveBtn);
		this.roomView.appendChild(tabs);

		// ----- PANEL: FILES -----
		this.panelFiles = el("div", "als-card als-card-tight");

		// First-time install project prompt (dismissible)
		this.installPromptWrap = el("div", "als-install-card als-hidden");
		this.installPromptTitle = el("div", "als-install-title", "Install project folder?");
		this.installPromptSub = el("div", "als-install-sub", "Download a local copy to edit offline & stay synced.");
		const instBtns = el("div", "als-btn-pair");
		this.installNowBtn = el("button", "als-btn als-btn-sm als-btn-primary");
		this.installNowBtn.type = "button";
		this.installNowBtn.append(createIcon(ICONS.save, 12), el("span", undefined, "Install"));
		this.installNowBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.installNowBtn, "Preparing…", 400);
			this.callbacks.onInstallProject();
		});
		this.installSkipBtn = el("button", "als-btn als-btn-sm", "Not now");
		this.installSkipBtn.type = "button";
		this.installSkipBtn.addEventListener("click", () => this.callbacks.onDismissInstallPrompt());
		instBtns.append(this.installNowBtn, this.installSkipBtn);
		this.installPromptWrap.append(this.installPromptTitle, this.installPromptSub, instBtns);
		this.panelFiles.appendChild(this.installPromptWrap);

		// Local folder sync & same-folder verification bar
		this.folderBar = el("div", "als-folder-bar als-hidden");
		const fTop = el("div", "als-folder-bar-top");
		const fNameWrap = el("div", "als-folder-bar-name");
		fNameWrap.appendChild(createIcon(ICONS.folder, 12));
		this.folderBarName = el("span", undefined, "No folder");
		fNameWrap.appendChild(this.folderBarName);
		this.folderBarChip = el("span", "als-chip", "virtual");
		fTop.append(fNameWrap, this.folderBarChip);
		this.folderBarSub = el("div", "als-folder-bar-sub");
		const fBtns = el("div", "als-btn-pair");
		this.folderInstallBtn = el("button", "als-btn als-btn-sm");
		this.folderInstallBtn.type = "button";
		this.folderInstallBtn.append(createIcon(ICONS.save, 12), el("span", undefined, "Download"));
		this.folderInstallBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.folderInstallBtn, "Opening…", 400);
			this.callbacks.onInstallProject();
		});
		this.folderLinkBtn = el("button", "als-btn als-btn-sm");
		this.folderLinkBtn.type = "button";
		this.folderLinkBtn.append(createIcon(ICONS.folder, 12), el("span", undefined, "Link folder"));
		this.folderLinkBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.folderLinkBtn, "Opening…", 400);
			this.callbacks.onLinkFolder();
		});
		fBtns.append(this.folderInstallBtn, this.folderLinkBtn);
		this.folderBar.append(fTop, this.folderBarSub, fBtns);
		this.panelFiles.appendChild(this.folderBar);

		this.hostActions = el("div", "als-stack als-hidden");
		this.hostActions.style.gap = "5px";

		const shareGrid1 = el("div", "als-btn-pair");
		this.shareProjectBtn = el("button", "als-btn als-btn-sm als-btn-primary");
		this.shareProjectBtn.type = "button";
		this.shareProjectBtn.append(createIcon(ICONS.folder, 12), el("span", undefined, "Project"));
		this.shareProjectBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.shareProjectBtn, "Opening…", 380);
			this.callbacks.onShareProject();
		});

		this.shareFolderBtn = el("button", "als-btn als-btn-sm");
		this.shareFolderBtn.type = "button";
		this.shareFolderBtn.append(createIcon(ICONS.folder, 12), el("span", undefined, "Folder"));
		this.shareFolderBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.shareFolderBtn, "Opening…", 380);
			this.callbacks.onShareFolder();
		});
		shareGrid1.append(this.shareProjectBtn, this.shareFolderBtn);

		const shareGrid2 = el("div", "als-btn-pair");
		this.shareFileBtn = el("button", "als-btn als-btn-sm");
		this.shareFileBtn.type = "button";
		this.shareFileBtn.append(createIcon(ICONS.plus, 12), el("span", undefined, "Add file"));
		this.shareFileBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.shareFileBtn, "Opening…", 380);
			this.callbacks.onShareFile();
		});

		this.shareTabsBtn = el("button", "als-btn als-btn-sm");
		this.shareTabsBtn.type = "button";
		this.shareTabsBtn.append(createIcon(ICONS.file, 12), el("span", undefined, "Open tabs"));
		this.shareTabsBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.shareTabsBtn, "Sharing…", 380);
			this.callbacks.onShareOpenFiles();
		});
		shareGrid2.append(this.shareFileBtn, this.shareTabsBtn);

		this.hostActions.append(shareGrid1, shareGrid2);

		this.saveDeviceBtn = el("button", "als-btn als-btn-sm als-hidden");
		this.saveDeviceBtn.type = "button";
		this.saveDeviceBtn.append(createIcon(ICONS.save, 12), el("span", undefined, "Sync folder"));
		this.saveDeviceBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.saveDeviceBtn, "Syncing…", 420);
			this.callbacks.onSaveToDevice();
		});
		this.panelFiles.appendChild(this.saveDeviceBtn);
		this.panelFiles.appendChild(this.hostActions);

		this.busyRow = el("div", "als-busy-bar als-hidden");
		const busyLeft = el("div", "als-busy-left");
		this.busyText = el("span");
		busyLeft.append(el("span", "als-spinner"), this.busyText);
		this.stopShareBtn = el("button", "als-btn als-btn-sm als-btn-danger-ghost", "Stop");
		this.stopShareBtn.type = "button";
		this.stopShareBtn.style.height = "24px";
		this.stopShareBtn.addEventListener("click", () => this.callbacks.onCancelShare());
		this.busyRow.append(busyLeft, this.stopShareBtn);
		this.panelFiles.appendChild(this.busyRow);

		this.shareReportWrap = el("div", "als-hidden");
		this.panelFiles.appendChild(this.shareReportWrap);

		this.treeToolbar = el("div", "als-tree-toolbar als-hidden");
		const projWrap = el("div", "als-tree-project");
		projWrap.appendChild(createIcon(ICONS.folder, 12));
		this.treeProjectName = el("span", "als-tree-project-name", "Workspace");
		projWrap.appendChild(this.treeProjectName);

		const tools = el("div", "als-tree-tools");
		this.treeToggleAllBtn = el("button", "als-btn als-btn-sm", "Expand");
		this.treeToggleAllBtn.type = "button";
		this.treeToggleAllBtn.style.height = "24px";
		this.treeToggleAllBtn.style.fontSize = "10px";
		this.treeToggleAllBtn.addEventListener("click", () => this.toggleExpandAllFolders());

		this.treeModeBtn = el("button", "als-btn als-btn-sm", "Flat");
		this.treeModeBtn.type = "button";
		this.treeModeBtn.style.height = "24px";
		this.treeModeBtn.style.fontSize = "10px";
		this.treeModeBtn.addEventListener("click", () => {
			this.fileViewMode = this.fileViewMode === "tree" ? "flat" : "tree";
			this.treeModeBtn.textContent = this.fileViewMode === "tree" ? "Flat" : "Tree";
			this.treeToggleAllBtn.classList.toggle("als-hidden", this.fileViewMode !== "tree");
			this.lastFilesKey = "";
			if (this.lastVm?.session) {
				this.renderFiles(
					this.lastVm.session.files,
					this.lastVm.activeFilePath,
					this.lastVm.session.isCreator,
					this.lastVm.session.projectName,
				);
			}
		});
		tools.append(this.treeToggleAllBtn, this.treeModeBtn);
		this.treeToolbar.append(projWrap, tools);
		this.panelFiles.appendChild(this.treeToolbar);

		this.fileFilter = el("input", "als-input als-input-sm als-hidden");
		this.fileFilter.type = "search";
		this.fileFilter.placeholder = "Filter files or folders…";
		this.fileFilter.addEventListener("input", () => {
			this.fileQuery = this.fileFilter.value.trim().toLowerCase();
			this.flatRenderLimit = 200;
			this.lastFilesKey = "";
			if (this.lastVm?.session) {
				this.renderFiles(
					this.lastVm.session.files,
					this.lastVm.activeFilePath,
					this.lastVm.session.isCreator,
					this.lastVm.session.projectName,
				);
			}
		});
		this.panelFiles.appendChild(this.fileFilter);

		this.filesList = el("div", "als-list");
		this.panelFiles.appendChild(this.filesList);
		this.roomView.appendChild(this.panelFiles);

		// ----- PANEL: PEOPLE -----
		this.panelPeople = el("div", "als-card als-card-tight als-hidden");

		// Summary stats strip
		const pStats = el("div", "als-people-stats");
		const ps1 = el("div", "als-pstat");
		this.statOnlineVal = el("span", "als-pstat-val", "1");
		ps1.append(this.statOnlineVal, el("span", "als-pstat-lbl", "Online"));
		const ps2 = el("div", "als-pstat");
		this.statInFileVal = el("span", "als-pstat-val", "0");
		ps2.append(this.statInFileVal, el("span", "als-pstat-lbl", "In file"));
		const ps3 = el("div", "als-pstat");
		this.statSyncedVal = el("span", "als-pstat-val", "0");
		ps3.append(this.statSyncedVal, el("span", "als-pstat-lbl", "Synced"));
		pStats.append(ps1, ps2, ps3);
		this.panelPeople.appendChild(pStats);

		// Cursor color picker strip
		const colorBox = el("div", "als-color-picker");
		colorBox.appendChild(el("span", "als-label", "My live cursor color"));
		const swatchWrap = el("div", "als-color-swatches");
		for (const color of CURSOR_COLORS) {
			const sw = el("button", "als-swatch");
			sw.type = "button";
			sw.style.backgroundColor = color;
			sw.style.color = color;
			sw.title = `Set cursor color ${color}`;
			sw.setAttribute("aria-label", `Cursor color ${color}`);
			sw.addEventListener("click", () => this.callbacks.onCursorColorChange(color));
			this.colorSwatches.push({ color, btn: sw });
			swatchWrap.appendChild(sw);
		}
		colorBox.appendChild(swatchWrap);
		this.panelPeople.appendChild(colorBox);

		// Host Power Controls
		this.hostControlBox = el("div", "als-host-panel als-hidden");
		this.hostControlBox.appendChild(el("span", "als-label", "Host controls"));

		this.bringAllBtn = el("button", "als-btn als-btn-sm als-btn-primary");
		this.bringAllBtn.type = "button";
		this.bringAllBtn.append(createIcon(ICONS.radio, 12), el("span", undefined, "Bring everyone to my file"));
		this.bringAllBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.bringAllBtn, "Pinged!", 500);
			this.callbacks.onBringAllHere();
		});
		this.hostControlBox.appendChild(this.bringAllBtn);

		const roToggle = this.createToggleRow(
			"View-only lock",
			"Advisory read-only mode for guests",
			(checked) => this.callbacks.onReadOnlyChange(checked),
		);
		this.readOnlyRow = roToggle.row;
		this.readOnlyCheck = roToggle.input;
		this.readOnlyState = roToggle.state;
		this.hostControlBox.appendChild(roToggle.row);

		const lockToggle = this.createToggleRow(
			"Lock room",
			"Block new joiners (advisory)",
			(checked) => this.callbacks.onRoomLockedChange(checked),
		);
		this.lockRoomRow = lockToggle.row;
		this.lockRoomCheck = lockToggle.input;
		this.lockRoomState = lockToggle.state;
		this.hostControlBox.appendChild(lockToggle.row);

		const annRow = el("div", "als-input-row als-input-row-note");
		this.announceInput = el("input", "als-input als-input-sm");
		this.announceInput.type = "text";
		this.announceInput.maxLength = 120;
		this.announceInput.placeholder = "Pin room note (empty clears)…";
		this.announceInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				this.pulseButtonLoading(this.announceSendBtn, undefined, 320);
				this.callbacks.onAnnouncementChange(this.announceInput.value);
			}
		});
		this.announceSendBtn = el("button", "als-btn als-btn-sm", "Set");
		this.announceSendBtn.type = "button";
		this.announceSendBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.announceSendBtn, undefined, 320);
			this.callbacks.onAnnouncementChange(this.announceInput.value);
		});
		annRow.append(this.announceInput, this.announceSendBtn);
		this.hostControlBox.appendChild(annRow);
		this.panelPeople.appendChild(this.hostControlBox);

		// Guest Auto-Follow Toggle
		const gfToggle = this.createToggleRow(
			"Follow host live",
			"Auto-open host's file & track cursor",
			(checked) => this.callbacks.onFollowHostChange(checked),
		);
		this.guestFollowRow = gfToggle.row;
		this.guestFollowCheck = gfToggle.input;
		this.guestFollowState = gfToggle.state;
		this.guestFollowRow.classList.add("als-hidden");
		this.panelPeople.appendChild(gfToggle.row);

		this.participantFilter = el("input", "als-input als-input-sm als-hidden");
		this.participantFilter.type = "search";
		this.participantFilter.placeholder = "Filter participants…";
		this.participantFilter.addEventListener("input", () => {
			this.participantQuery = this.participantFilter.value.trim().toLowerCase();
			this.lastParticipantsKey = "";
			if (this.lastVm?.session) {
				this.renderParticipants(
					this.lastVm.session.participants,
					this.lastVm.session.workspaceFingerprint.shortHash,
					this.lastVm.activeFilePath,
				);
			}
		});
		this.panelPeople.appendChild(this.participantFilter);
		this.participantsList = el("div", "als-list");
		this.panelPeople.appendChild(this.participantsList);
		this.roomView.appendChild(this.panelPeople);

		// ----- PANEL: LIVE MONITOR -----
		this.panelLive = el("div", "als-card als-card-tight als-hidden");

		const e2eeBar = el("div", "als-e2ee-bar");
		const e2eeLeft = el("span", "als-e2ee-left");
		e2eeLeft.append(createIcon(ICONS.lock, 12, 2.3), el("span", undefined, "AES-256-GCM"));
		this.e2eeStats = el("span", "als-e2ee-stats", "0 verified");
		e2eeBar.append(e2eeLeft, this.e2eeStats);
		this.panelLive.appendChild(e2eeBar);

		const grid = el("div", "als-metrics-grid");
		const m1 = this.createMetric("Topology");
		this.metricTopology = m1.value;
		const m2 = this.createMetric("Latency");
		this.metricLatency = m2.value;
		const m3 = this.createMetric("Traffic ↑ / ↓");
		this.metricTraffic = m3.value;
		const m4 = this.createMetric("Uptime · Rate");
		this.metricUptime = m4.value;
		grid.append(m1.card, m2.card, m3.card, m4.card);
		this.panelLive.appendChild(grid);

		this.metricOverlay = el("div", "als-hint");
		this.metricOverlay.style.fontSize = "10px";
		this.metricOverlay.style.fontVariantNumeric = "tabular-nums";
		this.panelLive.appendChild(this.metricOverlay);

		const diagPair = el("div", "als-btn-pair");
		this.copyDiagBtn = el("button", "als-btn als-btn-sm");
		this.copyDiagBtn.type = "button";
		this.copyDiagBtn.append(createIcon(ICONS.copy, 12), el("span", undefined, "Diagnostics"));
		this.copyDiagBtn.addEventListener("click", () => void this.copyDiagnostics());

		this.clearLogsBtn = el("button", "als-btn als-btn-sm");
		this.clearLogsBtn.type = "button";
		this.clearLogsBtn.append(createIcon(ICONS.trash, 12), el("span", undefined, "Clear"));
		this.clearLogsBtn.addEventListener("click", () => {
			this.pulseButtonLoading(this.clearLogsBtn, "Cleared", 500);
			this.callbacks.onClearLogs();
		});
		diagPair.append(this.copyDiagBtn, this.clearLogsBtn);
		this.panelLive.appendChild(diagPair);

		this.errorSection = el("div", "als-stack als-hidden");
		this.errorSection.style.gap = "4px";
		const errHead = el("div", "als-status-line");
		errHead.appendChild(el("span", "als-label", "Errors & warnings"));
		this.errorBadge = el("span", "als-chip als-chip-err", "0");
		errHead.appendChild(this.errorBadge);
		this.errorSection.appendChild(errHead);
		this.errorFeed = el("div", "als-feed");
		this.errorSection.appendChild(this.errorFeed);
		this.panelLive.appendChild(this.errorSection);

		this.panelLive.appendChild(el("span", "als-label", "Activity (RAM only)"));
		this.activityFeed = el("div", "als-feed");
		this.panelLive.appendChild(this.activityFeed);

		this.roomView.appendChild(this.panelLive);
		this.root.appendChild(this.roomView);

		this.container.replaceChildren(this.root);

		// Dynamically measure parent sidebar viewport so `.als-root.scroll` always has
		// an exact pixel max-height even on older Acode builds with auto-sized containers.
		this.onWindowResize = () => this.syncScrollHeight();
		window.addEventListener("resize", this.onWindowResize);
		if (typeof ResizeObserver === "function") {
			this.resizeObserver = new ResizeObserver(() => this.syncScrollHeight());
			this.resizeObserver.observe(this.container);
			if (this.container.parentElement) {
				this.resizeObserver.observe(this.container.parentElement);
			}
		}
		queueMicrotask(() => this.syncScrollHeight());
	}

	private syncScrollHeight(): void {
		try {
			const containerRect = this.container.getBoundingClientRect();
			const vh = typeof window !== "undefined" ? window.innerHeight : 0;
			let targetHeight = 0;

			if (containerRect.height > 120) {
				targetHeight = Math.floor(containerRect.height);
			} else if (vh > 120) {
				const top = Math.max(0, containerRect.top);
				targetHeight = Math.max(200, Math.floor(vh - top));
			}

			if (targetHeight > 0) {
				const px = `${targetHeight}px`;
				this.root.style.height = px;
				this.root.style.maxHeight = px;
			}
		} catch {
			// Fallback to CSS calc(100vh - 56px)
		}
		this.syncTreeRowFades();
	}

	private updateScrollFade(scroller: HTMLElement): void {
		const maxScroll = scroller.scrollWidth - scroller.clientWidth;
		if (maxScroll <= 1) {
			if (scroller.hasAttribute("data-fade")) scroller.removeAttribute("data-fade");
			return;
		}
		const left = scroller.scrollLeft;
		const atStart = left <= 2;
		const atEnd = left >= maxScroll - 2;
		const mode = atStart ? "right" : atEnd ? "left" : "both";
		if (scroller.getAttribute("data-fade") !== mode) {
			scroller.setAttribute("data-fade", mode);
		}
	}

	private syncTreeRowFades(): void {
		if (typeof requestAnimationFrame === "function") {
			requestAnimationFrame(() => {
				const scrollers = this.filesList.querySelectorAll<HTMLElement>(".als-row-scroll");
				for (const scroller of scrollers) {
					this.updateScrollFade(scroller);
				}
			});
		}
	}

	private wireScrollableRow(
		row: HTMLElement,
		scroller: HTMLElement,
		onActivate: () => void,
	): void {
		let startX = 0;
		let startY = 0;
		let startScrollLeft = 0;
		let dragged = false;

		const markStart = (x: number, y: number) => {
			startX = x;
			startY = y;
			startScrollLeft = scroller.scrollLeft;
			dragged = false;
		};
		const markMove = (x: number, y: number) => {
			if (Math.abs(x - startX) > 7 || Math.abs(y - startY) > 10) {
				dragged = true;
			}
		};

		scroller.addEventListener(
			"touchstart",
			(ev) => {
				const t = ev.touches[0];
				if (t) markStart(t.clientX, t.clientY);
			},
			{ passive: true },
		);
		scroller.addEventListener(
			"touchmove",
			(ev) => {
				const t = ev.touches[0];
				if (t) markMove(t.clientX, t.clientY);
			},
			{ passive: true },
		);
		scroller.addEventListener(
			"pointerdown",
			(ev) => markStart(ev.clientX, ev.clientY),
			{ passive: true },
		);
		scroller.addEventListener(
			"pointermove",
			(ev) => {
				if (ev.buttons > 0) markMove(ev.clientX, ev.clientY);
			},
			{ passive: true },
		);
		scroller.addEventListener(
			"scroll",
			() => {
				if (Math.abs(scroller.scrollLeft - startScrollLeft) > 3) {
					dragged = true;
				}
				this.updateScrollFade(scroller);
			},
			{ passive: true },
		);

		row.addEventListener("click", () => {
			if (dragged || Math.abs(scroller.scrollLeft - startScrollLeft) > 3) {
				dragged = false;
				return;
			}
			onActivate();
		});
		row.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === " ") {
				ev.preventDefault();
				onActivate();
			}
		});
	}

	private createToggleRow(
		title: string,
		subtitle: string,
		onChange: (checked: boolean) => void,
	): {
		row: HTMLLabelElement;
		input: HTMLInputElement;
		state: HTMLElement;
	} {
		const row = el("label", "als-setting-row");
		const copy = el("div", "als-setting-copy");
		copy.append(
			el("span", "als-setting-title", title),
			el("span", "als-setting-sub", subtitle),
		);

		const input = el("input", "als-sr-only");
		input.type = "checkbox";

		const control = el("span", "als-toggle-control");
		control.setAttribute("aria-hidden", "true");
		const state = el("span", "als-toggle-state", "OFF");
		const track = el("span", "als-toggle-track");
		track.appendChild(el("span", "als-toggle-thumb"));
		control.append(state, track);

		input.addEventListener("change", () => {
			state.textContent = input.checked ? "ON" : "OFF";
			onChange(input.checked);
		});

		row.append(copy, input, control);
		return { row, input, state };
	}

	private createMetric(label: string): { card: HTMLElement; value: HTMLElement } {
		const card = el("div", "als-metric");
		card.appendChild(el("span", "als-metric-label", label));
		const value = el("span", "als-metric-val", "—");
		card.appendChild(value);
		return { card, value };
	}

	private setActiveTab(tab: RoomTab): void {
		this.activeTab = tab;
		this.tabFilesBtn.classList.toggle("als-tab-active", tab === "files");
		this.tabPeopleBtn.classList.toggle("als-tab-active", tab === "people");
		this.tabLiveBtn.classList.toggle("als-tab-active", tab === "live");
		this.panelFiles.classList.toggle("als-hidden", tab !== "files");
		this.panelPeople.classList.toggle("als-hidden", tab !== "people");
		this.panelLive.classList.toggle("als-hidden", tab !== "live");
		this.syncScrollHeight();
		try {
			this.root.scrollTo({ top: 0, behavior: "smooth" });
		} catch {
			this.root.scrollTop = 0;
		}
	}

	private updateCodeDisplay(): void {
		if (!this.currentCode) return;
		this.codeText.textContent = this.codeExpanded
			? this.currentCode
			: maskInviteCode(this.currentCode);
		this.codeText.classList.toggle("als-code-text-expanded", this.codeExpanded);
	}

	render(vm: SidebarViewModel): void {
		this.lastVm = vm;
		const isRoom = vm.session !== null;
		this.idleView.classList.toggle("als-hidden", isRoom);
		this.roomView.classList.toggle("als-hidden", !isRoom);

		const isRamOnly = isRoom ? vm.session!.zeroStorage : vm.zeroStorage;
		this.ramBadge.classList.toggle("als-hidden", !isRamOnly);

		if (!isRoom) {
			this.codeExpanded = false;
			this.flatRenderLimit = 200;
			this.expandedFolderLimits.clear();
			this.renderIdle(vm);
		} else {
			this.renderRoom(vm, vm.session!);
		}
		if (this.root.offsetParent !== null) {
			this.syncScrollHeight();
		}
	}

	private renderIdle(vm: SidebarViewModel): void {
		const disabled = Boolean(vm.unsupportedReason) || vm.busy;
		this.unsupportedBanner.classList.toggle("als-hidden", !vm.unsupportedReason);
		if (vm.unsupportedReason) {
			this.unsupportedText.textContent = vm.unsupportedReason;
		}

		if (document.activeElement !== this.nameInput && this.nameInput.value !== vm.displayName) {
			this.nameInput.value = vm.displayName;
		}
		this.modeSelect.setValue(vm.signalingMode);
		this.modeSelect.setDisabled(disabled);
		this.maxDirectSelect.setValue(String(vm.maxDirectPeers));
		this.maxDirectSelect.setDisabled(disabled);
		if (
			document.activeElement !== this.customTurnInput &&
			this.customTurnInput.value !== vm.customTurnUrl
		) {
			this.customTurnInput.value = vm.customTurnUrl;
		}
		this.customTurnInput.disabled = disabled;
		this.zeroStorageCheck.checked = vm.zeroStorage;
		this.zeroStorageState.textContent = vm.zeroStorage ? "ON" : "OFF";
		this.zeroStorageRow.setAttribute("data-disabled", "false");

		const remChecked = vm.rememberLastRoom && !vm.zeroStorage;
		this.rememberCodeCheck.checked = remChecked;
		this.rememberCodeCheck.disabled = vm.zeroStorage;
		this.rememberCodeState.textContent = remChecked ? "ON" : "OFF";
		this.rememberCodeRow.setAttribute("data-disabled", vm.zeroStorage ? "true" : "false");

		this.createBtn.disabled = disabled;
		this.joinBtn.disabled = disabled;
		this.pasteBtn.disabled = disabled;
		this.rejoinBtn.disabled = disabled;
		this.codeInput.disabled = disabled;

		if (vm.lastCode && !vm.zeroStorage && vm.rememberLastRoom) {
			this.recentWrap.classList.remove("als-hidden");
			if (this.rejoinBtn.dataset.alsLoading !== "1") {
				this.rejoinBtn.replaceChildren(
					createIcon(ICONS.clock, 12),
					el("span", undefined, `Rejoin ${maskInviteCode(vm.lastCode)}`),
				);
			}
		} else {
			this.recentWrap.classList.add("als-hidden");
		}

		this.renderNotice(this.idleNoticeWrap, vm.idleNotice);
	}

	private renderRoom(vm: SidebarViewModel, session: SessionSnapshot): void {
		this.currentCode = session.code;
		this.updateCodeDisplay();

		this.statusPill.className = "als-status-pill";
		let spin = false;
		switch (session.connectionState) {
			case "connecting":
				this.statusText.textContent = "Connecting…";
				spin = true;
				break;
			case "waiting":
				this.statusText.textContent = "Waiting…";
				spin = true;
				break;
			case "connected":
				this.statusPill.classList.add("als-status-pill-ok");
				this.statusText.textContent = `Live · ${session.peerCount + 1}/${session.maxUsers}`;
				break;
			case "offline":
				this.statusPill.classList.add("als-status-pill-warn");
				this.statusText.textContent = "Offline";
				break;
			case "relay-failed":
				this.statusPill.classList.add("als-status-pill-warn");
				this.statusText.textContent =
					session.reconnectInSec !== null
						? `Retry ${session.reconnectInSec}s`
						: "No relay";
				break;
			case "error":
				this.statusPill.classList.add("als-status-pill-err");
				this.statusText.textContent = "Error";
				break;
		}
		this.statusIndicator.className = spin ? "als-spinner" : "als-dot";

		const modeTag = session.zeroStorage
			? "RAM"
			: session.offlineCacheEnabled
				? "IDB"
				: "MEM";
		this.strategyChip.className = "als-chip";
		if (session.strategy) {
			const relayInfo =
				session.relayTotalCount > 0
					? ` ${session.relayOpenCount}/${session.relayTotalCount}`
					: "";
			this.strategyChip.textContent = `${strategyLabel(session.strategy)}${relayInfo} · ${modeTag}`;
			if (session.relayTotalCount > 0 && session.relayOpenCount === 0) {
				this.strategyChip.classList.add("als-chip-warn");
			} else if (session.relayOpenCount > 0) {
				this.strategyChip.classList.add("als-chip-ok");
			}
		} else {
			this.strategyChip.textContent = modeTag;
		}

		let hintText = "";
		if (!session.isCreator && session.waitingTooLong && session.peerCount === 0) {
			hintText = "No peer online yet. Check the code or tap Relay to switch networks.";
		} else if (session.isCreator && session.peerCount === 0) {
			hintText = "Share the code above. Tap the masked code to reveal full key.";
		}
		this.roomHint.textContent = hintText;
		this.roomHint.classList.toggle("als-hidden", !hintText);

		this.renderNotice(this.roomNoticeWrap, session.notice);

		// Room announcement banner (visible on all tabs)
		const annText = session.announcement
			? session.announcement
			: session.readOnly && !session.isCreator
				? "View-only mode enabled by host."
				: "";
		this.announcementBar.classList.toggle("als-hidden", !annText);
		this.announcementText.textContent = annText;

		// Focus beacon banner for guests (within last 60s)
		const beacon = session.focusBeacon;
		const showBeacon =
			!session.isCreator &&
			Boolean(beacon) &&
			Date.now() - (beacon?.ts ?? 0) < 60_000 &&
			(beacon?.ts ?? 0) >= this.lastBeaconTs;
		if (beacon && beacon.ts > this.lastBeaconTs) this.lastBeaconTs = beacon.ts;
		this.beaconBar.classList.toggle("als-hidden", !showBeacon);
		if (showBeacon && beacon) {
			this.beaconText.textContent = `${beacon.by} jumped to ${beacon.file}`;
		}

		// Sync People tab controls
		this.hostControlBox.classList.toggle("als-hidden", !session.isCreator);
		this.readOnlyCheck.checked = session.readOnly;
		this.readOnlyState.textContent = session.readOnly ? "ON" : "OFF";
		this.readOnlyRow.setAttribute("data-disabled", "false");
		this.lockRoomCheck.checked = session.roomLocked;
		this.lockRoomState.textContent = session.roomLocked ? "ON" : "OFF";
		this.lockRoomRow.setAttribute("data-disabled", "false");
		this.bringAllBtn.disabled = !vm.activeFilePath;
		if (document.activeElement !== this.announceInput && this.announceInput.value !== session.announcement) {
			this.announceInput.value = session.announcement;
		}
		this.guestFollowRow.classList.toggle("als-hidden", session.isCreator);
		this.guestFollowCheck.checked = vm.followHost;
		this.guestFollowState.textContent = vm.followHost ? "ON" : "OFF";

		const myColor = (vm.cursorColor || "").toLowerCase();
		for (const sw of this.colorSwatches) {
			sw.btn.classList.toggle("als-swatch-active", sw.color.toLowerCase() === myColor);
		}

		// Update tab badges
		this.tabFilesCount.textContent = String(session.files.length);
		this.tabPeopleCount.textContent = String(session.participants.length);
		const errCount = session.telemetry.errorTotalCount;
		this.tabLiveAlert.textContent = errCount > 99 ? "99+" : String(errCount);
		this.tabLiveAlert.classList.toggle("als-hidden", errCount === 0);

		// First-time install prompt
		this.installPromptWrap.classList.toggle("als-hidden", !vm.showInstallPrompt);
		if (vm.showInstallPrompt) {
			const pName = session.projectName || "project";
			this.installPromptTitle.textContent = `Install "${pName}" to your folder?`;
			this.installPromptSub.textContent = `${session.files.length} file${session.files.length === 1 ? "" : "s"} · ${formatBytes(session.workspaceFingerprint.totalBytes)}. You can also cancel and edit virtually.`;
			this.installNowBtn.disabled = vm.busy;
			this.installSkipBtn.disabled = vm.busy;
		}

		// Local folder match & sync bar (for host & guests when files exist or linked)
		const showFolderBar = session.files.length > 0 || Boolean(vm.linkedFolderName);
		this.folderBar.classList.toggle("als-hidden", !showFolderBar);
		if (showFolderBar) {
			this.folderBarName.textContent = vm.linkedFolderName ?? "No folder linked";
			this.folderBarSub.textContent = vm.folderMatch.summary;
			this.folderBarChip.className = "als-chip";
			switch (vm.folderMatch.status) {
				case "matched":
					this.folderBarChip.classList.add("als-chip-ok");
					this.folderBarChip.textContent = "synced";
					break;
				case "same-structure":
					this.folderBarChip.classList.add("als-chip-warn");
					this.folderBarChip.textContent = "diff";
					break;
				case "out-of-sync":
					this.folderBarChip.classList.add("als-chip-blue");
					this.folderBarChip.textContent = "update";
					break;
				case "different":
					this.folderBarChip.classList.add("als-chip-err");
					this.folderBarChip.textContent = "mismatch";
					break;
				default:
					this.folderBarChip.textContent = "virtual";
					break;
			}
			this.folderInstallBtn.disabled = vm.busy || session.files.length === 0;
			if (this.folderInstallBtn.dataset.alsLoading !== "1") {
				this.folderInstallBtn.replaceChildren(
					createIcon(ICONS.save, 12),
					el("span", undefined, vm.linkedFolderName ? "Update" : "Download"),
				);
			}
			this.folderLinkBtn.disabled = vm.busy;
		}

		// Host file controls
		this.hostActions.classList.toggle("als-hidden", !session.isCreator);
		this.shareProjectBtn.disabled = vm.busy;
		this.shareProjectBtn.title = vm.hasProjectFolder
			? "Share open Acode workspace project"
			: "Pick a folder to share as project";
		this.shareFolderBtn.disabled = vm.busy;
		this.shareFileBtn.disabled = vm.busy;
		this.shareTabsBtn.disabled = vm.busy;
		this.saveDeviceBtn.classList.toggle("als-hidden", !vm.canSaveToDevice);
		this.saveDeviceBtn.disabled = vm.busy;

		const tp = session.transferProgress;
		const showBusy = vm.busy || tp !== null;
		this.busyRow.classList.toggle("als-hidden", !showBusy);
		this.busyText.textContent = vm.busy
			? (vm.busyMessage ?? "Working…")
			: tp
				? `Receiving ${tp.received}/${tp.total} chunks…`
				: "Working…";
		this.stopShareBtn.classList.toggle("als-hidden", !vm.busy);

		this.renderShareReport(vm.lastShareReport, session.isCreator);
		this.renderFiles(session.files, vm.activeFilePath, session.isCreator, session.projectName);
		this.renderParticipants(
			session.participants,
			session.workspaceFingerprint.shortHash,
			vm.activeFilePath,
		);
		this.renderMonitor(session);
	}

	private renderNotice(target: HTMLElement, notice: SessionNotice | null): void {
		if (!notice) {
			target.className = "als-hidden";
			target.replaceChildren();
			return;
		}
		target.className = "als-notice";
		if (notice.level === "warn") target.classList.add("als-notice-warn");
		else if (notice.level === "error") target.classList.add("als-notice-error");
		else if (notice.level === "success") target.classList.add("als-notice-success");

		const msg = el("div", undefined, notice.message);
		const actions = el("div", "als-notice-actions");
		if (notice.retryable) {
			const retryBtn = el("button", "als-btn als-btn-sm", "Retry");
			retryBtn.type = "button";
			retryBtn.addEventListener("click", () => this.callbacks.onRetry());
			actions.appendChild(retryBtn);
		}
		const dismissBtn = el("button", "als-btn als-btn-sm", "Dismiss");
		dismissBtn.type = "button";
		dismissBtn.addEventListener("click", () => this.callbacks.onDismissNotice());
		actions.appendChild(dismissBtn);

		target.replaceChildren(msg, actions);
	}

	private toggleExpandAllFolders(): void {
		const files = this.lastVm?.session?.files ?? [];
		const tree = buildFileTree(files);
		const totalFolders = countAllFolders(tree);
		if (totalFolders === 0) return;

		if (this.expandedFolders.size >= totalFolders) {
			this.expandedFolders.clear();
		} else {
			for (const f of files) {
				for (const d of collectParentDirs(f.path)) {
					this.expandedFolders.add(d);
				}
			}
		}
		this.lastFilesKey = "";
		if (this.lastVm?.session) {
			this.renderFiles(
				this.lastVm.session.files,
				this.lastVm.activeFilePath,
				this.lastVm.session.isCreator,
				this.lastVm.session.projectName,
			);
		}
	}

	private renderShareReport(report: ShareReport | null, isCreator: boolean): void {
		if (!report || !isCreator) {
			this.shareReportWrap.className = "als-hidden";
			this.shareReportWrap.replaceChildren();
			return;
		}
		const skipTotal = totalSkipped(report.skipped);
		this.shareReportWrap.className = "als-report";

		const head = el("div", "als-report-head");
		const statusLabel = report.cancelled ? "Stopped" : "Shared";
		head.appendChild(
			el(
				"span",
				"als-report-title",
				`${statusLabel} ${report.sharedCount} (${formatBytes(report.sharedBytes)})${skipTotal > 0 ? ` · Skipped ${skipTotal}` : ""}`,
			),
		);

		const actions = el("div", "als-tree-tools");
		if (report.samples.length > 0) {
			const toggleBtn = el("button", "als-btn als-btn-sm", this.reportExpanded ? "Hide" : "Skipped");
			toggleBtn.type = "button";
			toggleBtn.style.height = "22px";
			toggleBtn.style.fontSize = "10px";
			toggleBtn.addEventListener("click", () => {
				this.reportExpanded = !this.reportExpanded;
				this.renderShareReport(report, isCreator);
			});
			actions.appendChild(toggleBtn);
		}
		const closeBtn = el("button", "als-row-del");
		closeBtn.type = "button";
		closeBtn.title = "Dismiss share summary";
		closeBtn.setAttribute("aria-label", "Dismiss share summary");
		closeBtn.appendChild(createIcon(ICONS.x, 12));
		closeBtn.addEventListener("click", () => this.callbacks.onDismissShareReport());
		actions.appendChild(closeBtn);
		head.appendChild(actions);
		this.shareReportWrap.replaceChildren(head);

		if (this.reportExpanded && report.samples.length > 0) {
			const list = el("div", "als-report-list");
			for (const s of report.samples) {
				const item = el("div", "als-report-item");
				item.append(
					el("span", "als-report-path", s.path),
					el("span", "als-chip als-chip-warn", s.reason),
				);
				list.appendChild(item);
			}
			this.shareReportWrap.appendChild(list);
		}
	}

	private renderFiles(
		files: SharedFileSummary[],
		activeFilePath: string | null,
		isCreator: boolean,
		projectName: string | null,
	): void {
		this.fileFilter.classList.toggle("als-hidden", files.length <= 5);
		this.treeToolbar.classList.toggle("als-hidden", files.length === 0);

		const filtered = this.fileQuery
			? files.filter((f) => f.path.toLowerCase().includes(this.fileQuery))
			: files;

		const totalBytes = files.reduce((sum, f) => sum + f.byteLength, 0);
		this.treeProjectName.textContent = projectName
			? `${projectName} · ${formatBytes(totalBytes)}`
			: `Files · ${formatBytes(totalBytes)}`;

		// Auto-expand top-level folders once when files first appear
		if (!this.initializedTreeExpand && files.length > 0) {
			this.initializedTreeExpand = true;
			const firstLevel = new Set<string>();
			for (const f of files) {
				const slash = f.path.indexOf("/");
				if (slash > 0) firstLevel.add(f.path.slice(0, slash));
			}
			if (firstLevel.size <= 4) {
				for (const d of firstLevel) this.expandedFolders.add(d);
			}
		}

		const modSet = this.lastVm?.modifiedPaths;
		const modKey = modSet && modSet.size > 0 ? Array.from(modSet).sort().join(",") : "";
		const folderLimitsKey = Array.from(this.expandedFolderLimits.entries())
			.map(([k, v]) => `${k}=${v}`)
			.sort()
			.join(",");
		const expandKey = Array.from(this.expandedFolders).sort().join(",");
		const key = `${this.fileViewMode}::${this.flatRenderLimit}::${folderLimitsKey}::${modKey}::${projectName ?? ""}::${isCreator}::${this.fileQuery}::${activeFilePath ?? ""}::${expandKey}::${filtered.map((f) => `${f.path}|${f.byteLength}`).join(";;")}`;
		if (key === this.lastFilesKey) return;
		this.lastFilesKey = key;

		if (files.length === 0) {
			this.initializedTreeExpand = false;
			const empty = el("div", "als-empty");
			empty.append(
				createIcon(ICONS.folder, 18, 1.7),
				el(
					"div",
					undefined,
					isCreator
						? "Share a full Project, Folder, File, or Open tabs above."
						: "Waiting for host to share files…",
				),
			);
			this.filesList.replaceChildren(empty);
			return;
		}
		if (filtered.length === 0) {
			this.filesList.replaceChildren(el("div", "als-empty", "No matching files."));
			return;
		}

		if (this.fileViewMode === "flat") {
			this.treeToggleAllBtn.classList.add("als-hidden");
			const limit = this.flatRenderLimit;
			const visible = filtered.length > limit ? filtered.slice(0, limit) : filtered;
			const nodes: HTMLElement[] = visible.map((f) =>
				this.buildFileRowNode(f.path, f.byteLength, activeFilePath, isCreator, true),
			);
			const remaining = filtered.length - visible.length;
			if (remaining > 0) {
				const moreBtn = el(
					"button",
					"als-btn als-btn-sm",
					`Show all (${remaining} more)`,
				);
				moreBtn.type = "button";
				moreBtn.style.marginTop = "6px";
				moreBtn.style.width = "100%";
				moreBtn.addEventListener("click", () => {
					this.flatRenderLimit = filtered.length;
					this.lastFilesKey = "";
					if (this.lastVm?.session) {
						this.renderFiles(
							this.lastVm.session.files,
							this.lastVm.activeFilePath,
							this.lastVm.session.isCreator,
							this.lastVm.session.projectName,
						);
					}
				});
				nodes.push(moreBtn);
			}
			this.filesList.replaceChildren(...nodes);
			this.syncTreeRowFades();
			return;
		}

		const tree = buildFileTree(filtered);
		const folderCount = countAllFolders(tree);
		this.treeToggleAllBtn.classList.toggle("als-hidden", folderCount === 0);
		this.treeToggleAllBtn.textContent =
			this.expandedFolders.size >= folderCount && folderCount > 0
				? "Collapse"
				: "Expand";

		const nodes = tree.map((node) =>
			this.buildTreeNode(node, activeFilePath, isCreator, Boolean(this.fileQuery), 0),
		);
		this.filesList.replaceChildren(...nodes);
		this.syncTreeRowFades();
	}

	private buildTreeNode(
		node: FileTreeNode,
		activeFilePath: string | null,
		isCreator: boolean,
		forceExpand: boolean,
		depth: number,
	): HTMLElement {
		if (node.kind === "file") {
			return this.buildFileRowNode(
				node.path,
				node.byteLength,
				activeFilePath,
				isCreator,
				false,
				depth,
			);
		}

		const wrap = el("div", "als-tree-node");
		const isOpen = forceExpand || this.expandedFolders.has(node.path);
		const containsActive = Boolean(
			activeFilePath && activeFilePath.startsWith(`${node.path}/`),
		);

		const rowWrap = el("div", "als-tree-row");
		const row = el("div", "als-row als-tree-row-folder");
		row.setAttribute("role", "button");
		row.tabIndex = 0;
		row.title = `${node.path}/`;
		if (isOpen) row.classList.add("als-tree-row-folder-open");
		if (containsActive) row.classList.add("als-tree-row-ancestor");
		row.setAttribute("aria-expanded", isOpen ? "true" : "false");

		const chev = createIcon(ICONS.chev, 12);
		chev.style.transform = isOpen ? "rotate(0deg)" : "rotate(-90deg)";
		chev.classList.add("als-folder-chev");

		const folderIcon = createIcon(ICONS.folder, 13);
		folderIcon.style.color = containsActive ? "var(--als-accent)" : "#f59e0b";
		folderIcon.style.flexShrink = "0";

		const scroller = el("div", "als-row-scroll");
		const inner = el("div", "als-row-scroll-inner");
		if (depth >= 6) {
			inner.appendChild(el("span", "als-depth-chip", `L${depth + 1}`));
		}
		inner.appendChild(el("span", "als-row-name-folder", node.name));
		scroller.appendChild(inner);

		const right = el("div", "als-row-right");
		right.appendChild(el("span", "als-size", `${node.fileCount} · ${formatBytes(node.totalBytes)}`));

		row.append(chev, folderIcon, scroller, right);
		this.wireScrollableRow(row, scroller, () => {
			if (this.expandedFolders.has(node.path)) {
				this.expandedFolders.delete(node.path);
			} else {
				this.expandedFolders.add(node.path);
			}
			this.lastFilesKey = "";
			if (this.lastVm?.session) {
				this.renderFiles(
					this.lastVm.session.files,
					this.lastVm.activeFilePath,
					this.lastVm.session.isCreator,
					this.lastVm.session.projectName,
				);
			}
		});
		rowWrap.appendChild(row);

		if (isCreator) {
			const del = el("button", "als-row-del");
			del.type = "button";
			del.title = `Stop sharing ${node.path}/`;
			del.setAttribute("aria-label", `Remove folder ${node.path}`);
			del.appendChild(createIcon(ICONS.x, 12));
			del.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.callbacks.onRemoveFolder(node.path);
			});
			rowWrap.appendChild(del);
		}

		wrap.appendChild(rowWrap);

		if (isOpen) {
			const childrenEl = el("div", "als-tree-children");
			if (containsActive) {
				childrenEl.classList.add("als-tree-children-active");
			}
			if (depth >= 7) {
				childrenEl.classList.add("als-tree-children-cap");
			} else if (depth >= 5) {
				childrenEl.classList.add("als-tree-children-deep");
			}
			const limit = this.expandedFolderLimits.get(node.path) ?? 200;
			const visibleChildren =
				node.children.length > limit ? node.children.slice(0, limit) : node.children;
			for (const child of visibleChildren) {
				childrenEl.appendChild(
					this.buildTreeNode(child, activeFilePath, isCreator, forceExpand, depth + 1),
				);
			}
			const remainingChildren = node.children.length - visibleChildren.length;
			if (remainingChildren > 0) {
				const moreBtn = el(
					"button",
					"als-btn als-btn-sm",
					`Show more (${remainingChildren})`,
				);
				moreBtn.type = "button";
				moreBtn.style.margin = "3px 0";
				moreBtn.style.height = "24px";
				moreBtn.style.fontSize = "10px";
				moreBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					this.expandedFolderLimits.set(node.path, limit + 200);
					this.lastFilesKey = "";
					if (this.lastVm?.session) {
						this.renderFiles(
							this.lastVm.session.files,
							this.lastVm.activeFilePath,
							this.lastVm.session.isCreator,
							this.lastVm.session.projectName,
						);
					}
				});
				childrenEl.appendChild(moreBtn);
			}
			wrap.appendChild(childrenEl);
		}

		return wrap;
	}

	private buildFileRowNode(
		path: string,
		byteLength: number,
		activeFilePath: string | null,
		isCreator: boolean,
		showDirMeta: boolean,
		depth = 0,
	): HTMLElement {
		const rowWrap = el("div", "als-tree-row");
		const row = el("div", "als-row");
		row.setAttribute("role", "button");
		row.tabIndex = 0;
		row.title = path;
		if (path === activeFilePath) {
			row.classList.add("als-row-active");
		}

		const slash = path.lastIndexOf("/");
		const base = slash >= 0 ? path.slice(slash + 1) : path;
		const dir = slash >= 0 ? path.slice(0, slash) : "";

		const extStyle = getFileExtStyle(base);
		const extBadge = el("span", "als-ext-dot", extStyle.label);
		extBadge.style.color = extStyle.color;
		extBadge.style.borderColor = hexToRgba(extStyle.color, 0.35);
		extBadge.style.background = hexToRgba(extStyle.color, 0.14);
		row.appendChild(extBadge);

		// Per-row isolated horizontal scroll container: ONLY this row scrolls left/right
		const scroller = el("div", "als-row-scroll");
		const inner = el("div", "als-row-scroll-inner");
		if (!showDirMeta && depth >= 6) {
			inner.appendChild(el("span", "als-depth-chip", `L${depth + 1}`));
		}
		inner.appendChild(el("span", "als-row-name-full", base));
		scroller.appendChild(inner);
		if (showDirMeta && dir) {
			scroller.appendChild(el("div", "als-row-scroll-meta", dir));
		}
		row.appendChild(scroller);

		const right = el("div", "als-row-right");
		right.style.flexDirection = "row";
		right.style.alignItems = "center";
		right.style.gap = "5px";
		if (this.lastVm?.modifiedPaths?.has(path)) {
			const dot = el("span", "als-mod-dot");
			dot.title = "Differs from linked local folder";
			right.appendChild(dot);
		}
		right.appendChild(el("span", "als-size", formatBytes(byteLength)));
		row.appendChild(right);

		this.wireScrollableRow(row, scroller, () => this.callbacks.onOpenFile(path));
		rowWrap.appendChild(row);

		if (isCreator) {
			const del = el("button", "als-row-del");
			del.type = "button";
			del.title = `Stop sharing ${path}`;
			del.setAttribute("aria-label", `Remove file ${path}`);
			del.appendChild(createIcon(ICONS.x, 12));
			del.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.callbacks.onRemoveFile(path);
			});
			rowWrap.appendChild(del);
		}
		return rowWrap;
	}

	private renderParticipants(
		participants: ParticipantInfo[],
		roomWsHash: string,
		activeFilePath: string | null,
	): void {
		// Update top People summary counters
		const inFileCount = activeFilePath
			? participants.filter((p) => p.file === activeFilePath).length
			: 0;
		const syncedCount = roomWsHash
			? participants.filter((p) => p.wsHash === roomWsHash).length
			: 0;
		this.statOnlineVal.textContent = String(participants.length);
		this.statInFileVal.textContent = String(inFileCount);
		this.statSyncedVal.textContent = String(syncedCount);

		this.participantFilter.classList.toggle("als-hidden", participants.length <= 5);

		const filtered = this.participantQuery
			? participants.filter(
					(p) =>
						p.name.toLowerCase().includes(this.participantQuery) ||
						(p.file ?? "").toLowerCase().includes(this.participantQuery),
				)
			: participants;

		const key = `${roomWsHash}::${activeFilePath ?? ""}::${this.participantQuery}::` + filtered
			.map(
				(p) =>
					`${p.userId}|${p.name}|${p.color}|${p.file ?? ""}|${p.cursor}|${p.wsHash}|${p.isSelf}|${p.isHost}|${p.isEditing}|${p.direct}|${p.hops}|${p.rttMs ?? ""}`,
			)
			.join(";;");
		if (key === this.lastParticipantsKey) return;
		this.lastParticipantsKey = key;

		if (filtered.length === 0) {
			this.participantsList.replaceChildren(
				el("div", "als-empty", "No matching participants."),
			);
			return;
		}

		const sorted = [...filtered].sort((a, b) => {
			if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
			if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
			const aSame = Boolean(activeFilePath && a.file === activeFilePath);
			const bSame = Boolean(activeFilePath && b.file === activeFilePath);
			if (aSame !== bSame) return aSame ? -1 : 1;
			if (a.isEditing !== b.isEditing) return a.isEditing ? -1 : 1;
			return a.name.localeCompare(b.name);
		});

		const nodes: HTMLElement[] = [];
		for (const p of sorted) {
			const canJump = !p.isSelf && Boolean(p.file);
			const inMyFile = Boolean(activeFilePath && p.file === activeFilePath);
			const card = el(
				canJump ? "button" : "div",
				`als-pcard${canJump ? " als-pcard-clickable" : ""}${inMyFile && !p.isSelf ? " als-pcard-samefile" : ""}`,
			);
			if (card instanceof HTMLButtonElement) {
				card.type = "button";
				card.addEventListener("click", () => this.callbacks.onFollowParticipant(p));
			}

			const avatar = el("span", "als-avatar", getInitials(p.name));
			avatar.style.backgroundColor = p.color;
			if (p.isEditing) {
				avatar.classList.add("als-avatar-editing");
			}
			card.appendChild(avatar);

			const main = el("div", "als-row-main");
			const title = el("div", "als-row-title");
			const caretTag = el("span", "als-caret-tag");
			caretTag.style.backgroundColor = p.color;
			title.append(
				caretTag,
				el("span", "als-row-title-text", p.isSelf ? `${p.name} (you)` : p.name),
			);
			main.appendChild(title);

			const metaText = p.file
				? `${p.file}${p.cursor > 0 ? ` · pos ${p.cursor}` : ""}`
				: "Idle";
			main.appendChild(el("div", "als-row-meta", metaText));

			const badges = el("div", "als-pbadges");
			if (p.isHost) badges.appendChild(el("span", "als-chip als-chip-blue", "host"));
			if (p.isEditing) badges.appendChild(el("span", "als-chip als-chip-ok", "typing"));
			if (inMyFile && !p.isSelf) badges.appendChild(el("span", "als-chip als-chip-blue", "in file"));
			if (p.wsHash && roomWsHash) {
				badges.appendChild(
					el("span", `als-chip ${p.wsHash === roomWsHash ? "als-chip-ok" : "als-chip-warn"}`, p.wsHash === roomWsHash ? "same" : "diff"),
				);
			}
			if (badges.childNodes.length > 0) main.appendChild(badges);
			card.appendChild(main);

			const right = el("div", "als-row-right");
			if (canJump) {
				right.appendChild(el("span", "als-chip als-chip-blue", "Jump"));
			}
			if (!p.isSelf) {
				if (p.rttMs !== null) {
					right.appendChild(el("span", "als-size", `${p.rttMs}ms`));
				} else if (!p.direct) {
					right.appendChild(el("span", "als-chip", `${p.hops}h`));
				}
			}
			if (right.childNodes.length > 0) card.appendChild(right);
			nodes.push(card);
		}
		this.participantsList.replaceChildren(...nodes);
	}

	private renderMonitor(session: SessionSnapshot): void {
		const t = session.telemetry;
		const rejected = t.rejectedFrames > 0 ? ` · ${t.rejectedFrames} blocked` : "";
		this.e2eeStats.textContent = `✓ ${t.decryptedOk}${rejected}`;

		this.metricTopology.textContent = `${t.topology.directPeers} dir · ${t.topology.relayedPeers} rel`;
		this.metricLatency.textContent = t.avgRttMs !== null ? `${t.avgRttMs} ms` : t.health;
		this.metricTraffic.textContent = `${formatBytes(t.bytesSent)} / ${formatBytes(t.bytesReceived)}`;
		this.metricUptime.textContent = `${formatDuration(t.uptimeSec)} · ${t.presenceThrottleMs}ms`;

		const parts = [
			`↑${t.updatesSent} ↓${t.updatesReceived} sync`,
			`Fwd ${t.topology.messagesForwarded}`,
			`Hops ${t.topology.maxHops}`,
		];
		if (t.rateLimitedDrops > 0) parts.push(`RateLim ${t.rateLimitedDrops}`);
		if (t.malformedIgnored > 0) parts.push(`Bad ${t.malformedIgnored}`);
		if (t.sendFailures > 0) parts.push(`Fail ${t.sendFailures}`);
		if (t.quarantinedPeers > 0) parts.push(`Muted ${t.quarantinedPeers}`);
		this.metricOverlay.textContent = parts.join(" · ");

		this.renderErrors(t.recentErrors, t.errorTotalCount);
		this.renderActivity(t.recentActivity);
	}

	private renderErrors(errors: TrackedError[], totalCount: number): void {
		this.errorSection.classList.toggle("als-hidden", errors.length === 0);
		this.errorBadge.textContent = String(totalCount);
		const key = errors.map((e) => `${e.code}|${e.count}|${e.ts}`).join(";;");
		if (key === this.lastErrorsKey) return;
		this.lastErrorsKey = key;

		const now = Date.now();
		const nodes = errors.map((err) => {
			const item = el("div", "als-feed-item als-feed-err");
			const top = el("div", "als-feed-top");
			const label = err.count > 1 ? `${err.category} · ${err.code} ×${err.count}` : `${err.category} · ${err.code}`;
			top.append(
				el("strong", undefined, label),
				el("span", "als-feed-time", formatRelativeTime(err.ts, now)),
			);
			item.append(top, el("div", undefined, err.message));
			if (err.hint) {
				const hint = el("div", undefined, err.hint);
				hint.style.color = "var(--als-muted)";
				item.appendChild(hint);
			}
			return item;
		});
		this.errorFeed.replaceChildren(...nodes);
	}

	private renderActivity(events: ActivityEvent[]): void {
		const key = events.map((e) => `${e.kind}|${e.text}|${e.ts}`).join(";;");
		if (key === this.lastActivityKey) return;
		this.lastActivityKey = key;

		if (events.length === 0) {
			this.activityFeed.replaceChildren(el("div", "als-empty", "No activity yet."));
			return;
		}
		const now = Date.now();
		const nodes = events.map((ev) => {
			const item = el("div", "als-feed-item");
			const top = el("div", "als-feed-top");
			top.append(
				el("span", undefined, ev.text),
				el("span", "als-feed-time", formatRelativeTime(ev.ts, now)),
			);
			item.appendChild(top);
			return item;
		});
		this.activityFeed.replaceChildren(...nodes);
	}

	private pulseButtonLoading(
		btn: HTMLButtonElement,
		label?: string,
		durationMs = 500,
	): void {
		if (btn.dataset.alsLoading === "1") return;
		const savedNodes = Array.from(btn.childNodes);
		btn.dataset.alsLoading = "1";
		btn.classList.add("als-btn-loading");
		const spinner = el("span", "als-spinner");
		if (label) {
			btn.replaceChildren(spinner, el("span", undefined, label));
		} else {
			btn.replaceChildren(spinner);
		}
		const timer = setTimeout(() => {
			this.buttonLoadTimers.delete(timer);
			btn.dataset.alsLoading = "";
			btn.classList.remove("als-btn-loading");
			if (btn.isConnected && savedNodes.length > 0) {
				btn.replaceChildren(...savedNodes);
			}
		}, durationMs);
		this.buttonLoadTimers.add(timer);
	}

	private setJoinError(message: string): void {
		this.codeError.textContent = message;
		this.codeError.classList.toggle("als-hidden", !message);
	}

	private applySmartInviteText(raw: string): boolean {
		const extracted = extractInviteCodeFromText(raw);
		if (!extracted.ok) {
			this.setJoinError(extracted.error);
			return false;
		}
		this.codeInput.value = extracted.credentials.code;
		this.setJoinError("");
		return true;
	}

	private async pasteIntoJoinInput(): Promise<void> {
		if (this.pasteBtn.dataset.alsLoading === "1") return;
		this.pasteBtn.dataset.alsLoading = "1";
		this.pasteBtn.classList.add("als-btn-loading");
		this.pasteBtn.replaceChildren(el("span", "als-spinner"));

		let restoreDelay = 0;
		let showCheck = false;
		try {
			const res = await readClipboardWithFallback();
			if (!res.ok) {
				this.setJoinError(
					res.reason === "denied"
						? "Clipboard permission blocked — long-press the field to paste."
						: "Clipboard unavailable — long-press the field to paste.",
				);
				this.codeInput.focus();
				return;
			}
			if (this.applySmartInviteText(res.text)) {
				showCheck = true;
				restoreDelay = 650;
				this.codeInput.focus();
			}
		} finally {
			this.pasteBtn.classList.remove("als-btn-loading");
			if (showCheck) {
				const okIcon = createIcon(ICONS.check, 14);
				okIcon.style.color = "var(--als-ok)";
				this.pasteBtn.replaceChildren(okIcon);
				const t = setTimeout(() => {
					this.buttonLoadTimers.delete(t);
					this.pasteBtn.dataset.alsLoading = "";
					if (this.pasteBtn.isConnected) {
						this.pasteBtn.replaceChildren(createIcon(ICONS.paste, 14));
					}
				}, restoreDelay);
				this.buttonLoadTimers.add(t);
			} else {
				this.pasteBtn.dataset.alsLoading = "";
				this.pasteBtn.replaceChildren(createIcon(ICONS.paste, 14));
			}
		}
	}

	private validateJoinInput(showEmptyError: boolean): boolean {
		const raw = this.codeInput.value;
		if (!raw.trim() && !showEmptyError) {
			this.setJoinError("");
			return false;
		}
		const parsed = parseInviteCode(raw);
		this.setJoinError(parsed.ok ? "" : parsed.error);
		return parsed.ok;
	}

	private attemptJoin(): void {
		if (!this.validateJoinInput(true)) {
			this.codeInput.focus();
			return;
		}
		this.pulseButtonLoading(this.joinBtn, "Joining…", 420);
		this.callbacks.onDisplayNameChange(this.nameInput.value);
		this.callbacks.onJoinRoom(this.codeInput.value);
	}

	private async copyCode(): Promise<void> {
		if (!this.currentCode || this.copyBtn.dataset.alsLoading === "1") return;
		this.copyBtn.dataset.alsLoading = "1";
		this.copyBtn.classList.add("als-btn-loading");
		this.copyBtn.replaceChildren(el("span", "als-spinner"));
		const copied = await copyTextWithFallback(this.currentCode);
		this.copyBtn.dataset.alsLoading = "";
		this.copyBtn.classList.remove("als-btn-loading");
		this.copyBtn.replaceChildren(
			createIcon(copied ? ICONS.check : ICONS.copy, 13),
		);
		this.copyBtn.style.color = copied ? "var(--als-ok)" : "";
		if (!copied) {
			this.codeExpanded = true;
			this.updateCodeDisplay();
		}
		if (this.copyResetTimer !== null) clearTimeout(this.copyResetTimer);
		this.copyResetTimer = setTimeout(() => {
			this.copyResetTimer = null;
			this.copyBtn.replaceChildren(createIcon(ICONS.copy, 13));
			this.copyBtn.style.color = "";
		}, 1500);
	}

	private async copyDiagnostics(): Promise<void> {
		if (this.copyDiagBtn.dataset.alsLoading === "1") return;
		this.copyDiagBtn.dataset.alsLoading = "1";
		this.copyDiagBtn.classList.add("als-btn-loading");
		this.copyDiagBtn.replaceChildren(el("span", "als-spinner"), el("span", undefined, "Copying…"));
		const report = await this.callbacks.onCopyDiagnostics();
		const copied = await copyTextWithFallback(report);
		this.copyDiagBtn.dataset.alsLoading = "";
		this.copyDiagBtn.classList.remove("als-btn-loading");
		this.copyDiagBtn.replaceChildren(
			createIcon(copied ? ICONS.check : ICONS.copy, 12),
			el("span", undefined, copied ? "Copied!" : "Failed"),
		);
		if (this.diagResetTimer !== null) clearTimeout(this.diagResetTimer);
		this.diagResetTimer = setTimeout(() => {
			this.diagResetTimer = null;
			this.copyDiagBtn.replaceChildren(
				createIcon(ICONS.copy, 12),
				el("span", undefined, "Diagnostics"),
			);
		}, 1600);
	}

	private async shareCode(): Promise<void> {
		if (!this.currentCode) return;
		if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
			try {
				await navigator.share({
					title: "Live Code",
					text: `Join my Live Code room with code: ${this.currentCode}`,
				});
				return;
			} catch (err) {
				if (err instanceof Error && err.name === "AbortError") return;
			}
		}
		await this.copyCode();
	}

	destroy(): void {
		window.removeEventListener("resize", this.onWindowResize);
		if (this.resizeObserver) {
			this.resizeObserver.disconnect();
			this.resizeObserver = null;
		}
		document.removeEventListener("click", this.onDocumentClick);
		document.removeEventListener("keydown", this.onDocumentKeydown);
		this.modeSelect.close();
		this.maxDirectSelect.close();
		for (const timer of this.buttonLoadTimers) {
			clearTimeout(timer);
		}
		this.buttonLoadTimers.clear();
		if (this.copyResetTimer !== null) {
			clearTimeout(this.copyResetTimer);
			this.copyResetTimer = null;
		}
		if (this.diagResetTimer !== null) {
			clearTimeout(this.diagResetTimer);
			this.diagResetTimer = null;
		}
		if (this.nameInputTimer !== null) {
			clearTimeout(this.nameInputTimer);
			this.nameInputTimer = null;
		}
		this.container.removeAttribute("data-als-host");
		this.root.remove();
	}
}
