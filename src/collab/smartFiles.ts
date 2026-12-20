export const SHARE_LIMITS = {
	maxFileBytes: Number.POSITIVE_INFINITY, // Unlimited per file (chunked E2EE transport)
	maxTotalBytes: Number.POSITIVE_INFINITY, // Unlimited total workspace (chunked E2EE transport)
	maxFiles: Number.POSITIVE_INFINITY, // Unlimited file count
	maxDepth: Number.POSITIVE_INFINITY, // Unlimited folder depth (loop-protected via visitedDirs)
	maxPathLength: Number.POSITIVE_INFINITY, // Unlimited path length (security-validated)
} as const;

export const SOFT_ADVISORY_LIMITS = {
	largeFileBytes: 2 * 1024 * 1024, // 2 MB per file advisory (never blocks)
	largeWorkspaceBytes: 32 * 1024 * 1024, // 32 MB total advisory (never blocks)
	largeFileCount: 1000, // Advisory only (flat view caps DOM rows)
} as const;

export type SkipReason =
	| "ignored-dir"
	| "gitignore"
	| "secret"
	| "binary"
	| "too-large"
	| "total-limit"
	| "file-limit"
	| "depth-limit"
	| "invalid-path"
	| "duplicate"
	| "unreadable";

export interface SkipCounts {
	ignoredDir: number;
	gitignore: number;
	secret: number;
	binary: number;
	tooLarge: number;
	totalLimit: number;
	fileLimit: number;
	depthLimit: number;
	invalidPath: number;
	duplicate: number;
	unreadable: number;
}

export interface SkippedSample {
	path: string;
	reason: SkipReason;
}

export interface ShareReport {
	sourceLabel: string;
	sharedCount: number;
	sharedBytes: number;
	alreadySharedCount: number;
	skipped: SkipCounts;
	samples: SkippedSample[];
	cancelled?: boolean;
	timestamp: number;
}

export const MAX_SKIPPED_SAMPLES = 20;

export function createSkipCounts(): SkipCounts {
	return {
		ignoredDir: 0,
		gitignore: 0,
		secret: 0,
		binary: 0,
		tooLarge: 0,
		totalLimit: 0,
		fileLimit: 0,
		depthLimit: 0,
		invalidPath: 0,
		duplicate: 0,
		unreadable: 0,
	};
}

export function recordSkip(counts: SkipCounts, reason: SkipReason): void {
	switch (reason) {
		case "ignored-dir":
			counts.ignoredDir++;
			break;
		case "gitignore":
			counts.gitignore++;
			break;
		case "secret":
			counts.secret++;
			break;
		case "binary":
			counts.binary++;
			break;
		case "too-large":
			counts.tooLarge++;
			break;
		case "total-limit":
			counts.totalLimit++;
			break;
		case "file-limit":
			counts.fileLimit++;
			break;
		case "depth-limit":
			counts.depthLimit++;
			break;
		case "invalid-path":
			counts.invalidPath++;
			break;
		case "duplicate":
			counts.duplicate++;
			break;
		case "unreadable":
			counts.unreadable++;
			break;
	}
}

export function totalSkipped(counts: SkipCounts): number {
	return (
		counts.ignoredDir +
		counts.gitignore +
		counts.secret +
		counts.binary +
		counts.tooLarge +
		counts.totalLimit +
		counts.fileLimit +
		counts.depthLimit +
		counts.invalidPath +
		counts.duplicate +
		counts.unreadable
	);
}

const IGNORED_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"vendor",
	"target",
	".gradle",
	".idea",
	".cache",
	".next",
	".nuxt",
	".venv",
	"venv",
	".dart_tool",
	".terraform",
	"pods",
	"bower_components",
	"__pycache__",
]);

const ALLOWED_HIDDEN_DIRS = new Set([".github"]);

const BINARY_EXTENSIONS = new Set([
	// Images
	"png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "avif",
	"heic", "heif", "psd", "ai", "raw", "dng",
	// Audio
	"mp3", "wav", "ogg", "m4a", "flac", "aac", "wma", "opus", "mid", "midi",
	// Video
	"mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "3gp",
	// Archives
	"zip", "tar", "gz", "bz2", "xz", "7z", "rar", "zst", "tgz", "apk", "aab",
	"ipa", "dmg", "iso", "cab", "jar", "war", "ear", "whl", "egg", "gem",
	// Fonts
	"ttf", "otf", "woff", "woff2", "eot",
	// Documents
	"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
	"epub", "mobi",
	// Executables / bytecode / native libs / databases
	"exe", "dll", "so", "dylib", "a", "lib", "o", "obj", "bin", "dat", "elf",
	"wasm", "class", "pyc", "pyo", "pyd", "dex", "odex", "vdex", "sqlite",
	"sqlite3", "db", "db-shm", "db-wal", "mdb", "ldb",
	// Misc binary
	"icns", "cur", "swf", "pak", "unity3d", "glb", "gltf", "fbx", "blend",
]);

const SECRET_EXACT_NAMES = new Set([
	".npmrc",
	".netrc",
	".git-credentials",
	".pypirc",
	".htpasswd",
	".pgpass",
	".bash_history",
	".zsh_history",
	"credentials",
	"credentials.json",
	"google-services.json",
	"googleservice-info.plist",
	"service-account.json",
	"token.json",
	"auth.json",
	"wp-config.php",
	"config.json",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
]);

const SECRET_EXTENSIONS = new Set([
	"pem",
	"key",
	"p8",
	"p12",
	"pfx",
	"jks",
	"keystore",
	"mobileprovision",
	"secret",
	"asc",
	"gpg",
	"kdbx",
	"ovpn",
	"tfstate",
	"tfvars",
	"token",
]);

const SECRET_PATH_SEGMENTS = new Set([
	".aws",
	".ssh",
	".gnupg",
	".docker",
	".kube",
]);

const PRIVATE_KEY_HEADER_RE =
	/-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/;

const ENV_ALLOWLIST = new Set([
	".env.example",
	".env.sample",
	".env.template",
	".env.dist",
]);

const SSH_KEY_PREFIXES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];

const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function byteLengthUtf8(text: string): number {
	return textEncoder.encode(text).byteLength;
}

export function normalizeRelativePath(raw: string): string | null {
	if (typeof raw !== "string") return null;
	// Reject NUL and ASCII control chars
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return null;
	}
	const unified = raw.replace(/\\/g, "/");
	if (!unified) return null;
	if (Number.isFinite(SHARE_LIMITS.maxPathLength) && unified.length > SHARE_LIMITS.maxPathLength) {
		return null;
	}
	// Reject absolute paths (POSIX or Windows drive)
	if (unified.startsWith("/") || /^[a-zA-Z]:/.test(unified)) return null;
	const parts = unified.split("/");
	const normalized: string[] = [];
	for (const part of parts) {
		if (!part || part === "." || part === "..") return null;
		normalized.push(part);
	}
	const result = normalized.join("/");
	if (!result) return null;
	if (Number.isFinite(SHARE_LIMITS.maxPathLength) && result.length > SHARE_LIMITS.maxPathLength) {
		return null;
	}
	return result;
}

export function isIgnoredDirectoryName(name: string): boolean {
	if (!name) return true;
	const lower = name.toLowerCase();
	if (ALLOWED_HIDDEN_DIRS.has(lower)) return false;
	if (lower.startsWith(".")) return true;
	return IGNORED_DIRS.has(lower);
}

export function isSensitiveFileName(name: string): boolean {
	const unified = name.replace(/\\/g, "/");
	const segments = unified.split("/").filter(Boolean);
	for (let i = 0; i < segments.length - 1; i++) {
		if (SECRET_PATH_SEGMENTS.has(segments[i].toLowerCase())) {
			return true;
		}
	}
	const base = segments.length > 0 ? segments[segments.length - 1] : "";
	const lower = base.toLowerCase();
	if (!lower) return false;
	if (lower === ".env") return true;
	if (lower.startsWith(".env.")) {
		return !ENV_ALLOWLIST.has(lower);
	}
	// Only treat "config.json" as secret when inside a sensitive dir (handled above);
	// normal app config.json in project roots is fine.
	if (lower !== "config.json" && SECRET_EXACT_NAMES.has(lower)) return true;
	if (
		lower.startsWith("secrets.") ||
		lower.startsWith("privatekey") ||
		lower.startsWith("serviceaccount") ||
		lower.endsWith(".tfstate.backup")
	) {
		return true;
	}
	for (const prefix of SSH_KEY_PREFIXES) {
		if (lower.startsWith(prefix)) return true;
	}
	const dot = lower.lastIndexOf(".");
	if (dot > 0 && dot < lower.length - 1) {
		const ext = lower.slice(dot + 1);
		if (SECRET_EXTENSIONS.has(ext)) return true;
	}
	return false;
}

export function containsPrivateKeyBlock(text: string): boolean {
	if (!text || !text.includes("-----BEGIN ")) return false;
	return PRIVATE_KEY_HEADER_RE.test(text);
}

export function isBinaryExtension(name: string): boolean {
	const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot < 0 || dot === base.length - 1) return false;
	const ext = base.slice(dot + 1).toLowerCase();
	return BINARY_EXTENSIONS.has(ext);
}

export type DecodeTextResult =
	| { ok: true; text: string; byteLength: number }
	| { ok: false; reason: "binary" | "too-large" | "secret" };

export function decodeShareableBytes(
	buffer: ArrayBuffer | Uint8Array,
	maxBytes: number = SHARE_LIMITS.maxFileBytes,
): DecodeTextResult {
	const bytes =
		buffer instanceof Uint8Array
			? buffer
			: new Uint8Array(buffer);
	if (bytes.byteLength > maxBytes) {
		return { ok: false, reason: "too-large" };
	}
	// Reject NUL bytes (reliable binary signal for text files)
	for (let i = 0; i < bytes.byteLength; i++) {
		if (bytes[i] === 0) {
			return { ok: false, reason: "binary" };
		}
	}
	try {
		const text = strictUtf8Decoder.decode(bytes);
		if (containsPrivateKeyBlock(text)) {
			return { ok: false, reason: "secret" };
		}
		return { ok: true, text, byteLength: bytes.byteLength };
	} catch {
		return { ok: false, reason: "binary" };
	}
}

export function validateTextContent(
	text: string,
	maxBytes: number = SHARE_LIMITS.maxFileBytes,
): DecodeTextResult {
	if (text.includes("\0")) {
		return { ok: false, reason: "binary" };
	}
	const byteLength = byteLengthUtf8(text);
	if (byteLength > maxBytes) {
		return { ok: false, reason: "too-large" };
	}
	if (containsPrivateKeyBlock(text)) {
		return { ok: false, reason: "secret" };
	}
	return { ok: true, text, byteLength };
}

export function sanitizeTabBasename(name: string): string {
	const stripped = (name || "untitled.txt")
		.replace(/[\x00-\x1f\x7f]/g, "")
		.replace(/[\\/]+/g, "_")
		.trim();
	if (!stripped || stripped === "." || stripped === "..") {
		return "untitled.txt";
	}
	return stripped.slice(0, 120);
}

export function deduplicatePath(basePath: string, existing: Set<string>): string {
	if (!existing.has(basePath)) return basePath;
	const slash = basePath.lastIndexOf("/");
	const dir = slash >= 0 ? basePath.slice(0, slash + 1) : "";
	const file = slash >= 0 ? basePath.slice(slash + 1) : basePath;
	const dot = file.lastIndexOf(".");
	const stem = dot > 0 ? file.slice(0, dot) : file;
	const ext = dot > 0 ? file.slice(dot) : "";
	let n = 2;
	while (existing.has(`${dir}${stem} (${n})${ext}`)) {
		n++;
	}
	return `${dir}${stem} (${n})${ext}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, "")} MB`;
}

export function formatShareSummary(
	sharedCount: number,
	sharedBytes: number,
	skipped: SkipCounts,
	alreadySharedCount = 0,
): string {
	const parts: string[] = [];
	const fileWord = sharedCount === 1 ? "file" : "files";
	if (sharedCount > 0) {
		parts.push(`Shared ${sharedCount} ${fileWord} (${formatBytes(sharedBytes)})`);
	} else {
		parts.push("No new files shared");
	}
	if (alreadySharedCount > 0) {
		parts.push(`${alreadySharedCount} already shared`);
	}
	const skipReasons: string[] = [];
	if (skipped.secret > 0) skipReasons.push(`${skipped.secret} secret`);
	if (skipped.binary > 0) skipReasons.push(`${skipped.binary} binary`);
	if (skipped.tooLarge > 0) skipReasons.push(`${skipped.tooLarge} too large`);
	if (skipped.gitignore > 0) skipReasons.push(`${skipped.gitignore} gitignore`);
	if (skipped.ignoredDir > 0) skipReasons.push(`${skipped.ignoredDir} ignored dir${skipped.ignoredDir === 1 ? "" : "s"}`);
	if (skipped.totalLimit > 0) {
		skipReasons.push(
			Number.isFinite(SHARE_LIMITS.maxTotalBytes)
				? `${skipped.totalLimit} over ${formatBytes(SHARE_LIMITS.maxTotalBytes)} cap`
				: `${skipped.totalLimit} over limit`,
		);
	}
	if (skipped.fileLimit > 0) skipReasons.push(`${skipped.fileLimit} file limit`);
	if (skipped.depthLimit > 0) skipReasons.push(`${skipped.depthLimit} too deep`);
	if (skipped.invalidPath > 0) skipReasons.push(`${skipped.invalidPath} invalid path`);
	if (skipped.duplicate > 0) skipReasons.push(`${skipped.duplicate} duplicate`);
	if (skipped.unreadable > 0) skipReasons.push(`${skipped.unreadable} unreadable`);
	if (skipReasons.length > 0) {
		const skippedSum = totalSkipped(skipped);
		parts.push(`Skipped ${skippedSum}: ${skipReasons.join(", ")}`);
	}
	return parts.join(" · ");
}

export function buildAdvisoryHint(
	sharedBytes: number,
	maxSingleFileBytes: number,
	fileCount: number,
): string | null {
	if (sharedBytes > SOFT_ADVISORY_LIMITS.largeWorkspaceBytes) {
		return `Large workspace (${formatBytes(sharedBytes)}) — syncing via chunked E2EE.`;
	}
	if (maxSingleFileBytes > SOFT_ADVISORY_LIMITS.largeFileBytes) {
		return `Large file (${formatBytes(maxSingleFileBytes)}) — streaming in chunks.`;
	}
	if (fileCount >= SOFT_ADVISORY_LIMITS.largeFileCount) {
		return `Large project (${fileCount} files) — adaptive sync active.`;
	}
	return null;
}

export function sanitizeDisplayName(raw: string, fallback = "Friend"): string {
	const cleaned = (raw ?? "")
		.replace(/\s+/g, " ")
		.replace(/[\x00-\x1f\x7f]/g, "")
		.trim()
		.slice(0, 24);
	return cleaned || fallback;
}

interface GitIgnoreRule {
	negated: boolean;
	dirOnly: boolean;
	baseDir: string; // "" for root, or "sub/dir"
	regex: RegExp;
}

function globToRegexSource(glob: string): string {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				if (glob[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else if (".+^${}()|[]\\".includes(ch)) {
			out += `\\${ch}`;
		} else {
			out += ch;
		}
	}
	return out;
}

/**
 * Lightweight, safe (ReDoS-resistant) .gitignore rule matcher for folder sharing.
 * Supports comments, trailing /, anchored /paths, *, ?, **, and ! negation.
 */
export class GitIgnoreMatcher {
	private rules: GitIgnoreRule[] = [];

	addFile(baseDir: string, content: string): void {
		const cleanBase = baseDir ? normalizeRelativePath(baseDir) ?? "" : "";
		const lines = content.split(/\r?\n/);
		for (const rawLine of lines) {
			if (this.rules.length >= 250) break;
			let line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			if (line.length > 120) continue;

			let negated = false;
			if (line.startsWith("!")) {
				negated = true;
				line = line.slice(1).trim();
				if (!line) continue;
			}

			let dirOnly = false;
			if (line.endsWith("/")) {
				dirOnly = true;
				line = line.slice(0, -1);
				if (!line) continue;
			}

			let anchored = false;
			if (line.startsWith("/")) {
				anchored = true;
				line = line.slice(1);
				if (!line) continue;
			} else if (line.includes("/")) {
				anchored = true;
			}

			const pattern = globToRegexSource(line);
			const src = anchored ? `^${pattern}(?:/.*)?$` : `^(?:.*/)?${pattern}(?:/.*)?$`;
			try {
				this.rules.push({
					negated,
					dirOnly,
					baseDir: cleanBase,
					regex: new RegExp(src),
				});
			} catch {
				// Ignore malformed rule safely
			}
		}
	}

	isIgnored(relPath: string, isDir: boolean): boolean {
		const clean = normalizeRelativePath(relPath);
		if (!clean) return true;
		let ignored = false;
		for (const rule of this.rules) {
			if (rule.dirOnly && !isDir) {
				// Check if any parent directory matches when checking files
			}
			let candidate = clean;
			if (rule.baseDir) {
				const prefix = `${rule.baseDir}/`;
				if (!clean.startsWith(prefix)) continue;
				candidate = clean.slice(prefix.length);
			}
			if (rule.dirOnly && !isDir) {
				const slash = candidate.lastIndexOf("/");
				if (slash < 0) continue;
				candidate = candidate.slice(0, slash);
			}
			if (rule.regex.test(candidate)) {
				ignored = !rule.negated;
			}
		}
		return ignored;
	}
}
