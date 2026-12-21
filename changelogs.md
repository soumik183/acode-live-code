# Changelogs

## 1.1.0

### Unlimited Scaling & Transport Engine
- **All sharing limits made unlimited:** max file size, total workspace size, file count, folder depth (cycle-protected via `visitedDirs` & symlink skipping), and path length — while strictly rejecting absolute paths, `..`, empty segments, NUL/control chars, secrets, PEM private keys, and binary files.
- **Streaming E2EE chunking (`0x03`):** Large payloads automatically split into authenticated `192 KB` `AES-256-GCM` frames with separate room-bound AAD, out-of-order reassembly, duplicate filtering, TTL pruning, and live `Receiving X/Y chunks…` progress.
- **Native gzip payload compression:** Compresses large payloads (`≥ 16 KB`) via browser `CompressionStream("gzip")` before E2EE sealing/chunking (with automatic fallback and corrupt-stream error handling).
- **Non-blocking advisory hints:** Lightweight notices appear above `2 MB`/file, `32 MB` total, or `1,000` files without ever blocking uploads.

### Performance & Packaging
- **Cached file list & silent batch uploads:** Eliminates redundant per-snapshot `Y.Text` reads/sorts during cursor/presence/ping ticks and emits a single snapshot after batched uploads.
- **Parallel file operations:** Bounded parallel read/write pools (concurrency `4`), in-flight directory creation dedup, cached directory listings, and single automatic retry (`80 ms`) on transient SAF/filesystem errors.
- **3× smaller package & icon:** Enabled `DEFLATE` level `9` in `plugin.zip` (`~283 KB`), stripped legal comments / `debugger` in `dist/main.js`, and optimized `icon.png` (`512×512`) from `183 KB` to `4.3 KB`.

### UI, UX & Collaboration
- **Per-row horizontal file tree scrolling:** Swipe left/right on only a deeply nested or long file/folder row with dynamic edge fade cues and tap-vs-swipe protection while icons, sizes, and `×` buttons stay pinned.
- **Bounded deep-tree indentation & DOM caps:** Solid guide lines for levels 1–5, dashed guides for levels 6–7, capped indent at level 8+ with `L{n}` depth chips, active-file ancestor highlighting, and `200`-row caps with **Show more** in both Tree and Flat views.
- **Smart Paste button & Android clipboard bridge:** Uses native Cordova clipboard (`Acode`), `navigator.clipboard.readText`, and `execCommand` fallbacks; extracts only valid `AL-XXXX-…` invite keys (even from chat messages) or shows a specific error without polluting the input.
- **Inline alignment & older WebView compatibility:** Locked `Paste` and `Set` rows with high-specificity CSS Grid immune to Acode global styles, and added `@supports not (color-mix(...))` + `rgba()` fallbacks for Chrome/WebView 90–110.
- **New collaboration controls:** Host **Lock room** toggle (advisory), smooth **Follow host live** viewport auto-scroll to cursor, amber dots for files differing from the linked local folder, and optional **Custom TURN server** setting in **Settings**.
- **Unified secret-redacting logger:** Centralized `[LiveCode:<scope>]` logger with automatic secret redaction, duplicate coalescing, and RAM-only ring buffer integrated into diagnostics export.

## 1.0.0

- Initial release of **Live Code** (`com.live.code`) for Acode.
- Serverless P2P real-time co-editing powered by Yjs CRDT + Trystero WebRTC (`Nostr → BitTorrent → MQTT` auto-fallback, overlay scaling up to 64 users, and auto-reconnect backoff).
- Triple-layer encryption: WebRTC DTLS, encrypted signaling, and custom `RoomCipher` (`HKDF-SHA256 → AES-256-GCM`) with domain-separated SHA-256 room/key/DB derivation.
- Full project/folder/file/open-tabs sharing with `.gitignore` support, **Tree / Flat** view, RAM-only **Share Report**, and host remove-file/folder controls.
- **Workspace Fingerprint & Folder Sync Engine:** SHA-256 `structureHash` / `contentHash`, live same-folder verification, incremental diff sync, first-time install prompt, and **Link existing folder**.
- Live multi-color CodeMirror 6 remote cursors & selections, **People** tab with 16-color swatch picker, **View-only lock**, pinned room note, **Bring everyone to my file**, and pure in-memory **Live Monitor**.
