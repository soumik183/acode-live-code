# Changelogs

## 1.0.0

- **All sharing limits made unlimited** with a smart transport engine: max file size, max total workspace, max file count, max folder depth (cycle-protected via `visitedDirs`), and max path length (still strictly rejects absolute paths, `..`, empty segments, and NUL/control chars).
- Added **smart streaming E2EE chunking** (`0x03` envelope, separate room AAD, `192 KB` wire frames, `ChunkReassembler` with TTL/dedup/per-peer cap) so arbitrarily large files & workspaces sync smoothly over WebRTC without hitting frame caps.
- Added lightweight non-blocking **advisory hints** (`buildAdvisoryHint`) for large files (`> 2 MB`), workspaces (`> 32 MB`), and projects (`≥ 1000` files); upgraded `presence` schema (`maxBytes: 4096`) and `PeerRateLimiter` (`240/s`, burst `512`).
- Faster parallel upload/download/link/sync pools (concurrency `4`) with in-flight directory creation dedup, cached dir listings, single automatic retry (`80 ms`), byte-aware batched uploads (`25` files / `256 KB`) with per-batch error isolation, and flat-view DOM capping (`Show all`).
- Updated plugin price to `69` (`com.live.code`).
- Added **Workspace Fingerprint & Folder Sync Engine**: deterministic SHA-256 `structureHash` + `contentHash`, live same-folder verification (`wsHash` broadcast in presence showing `same` / `diff` per peer), incremental diff sync (writes only new/changed files), guest & host **Download / Install project folder** (with first-time install prompt + Cancel, skips prompt when already installed), **Link existing folder** with mismatch warning, and versioned `localStore` with LRU cap and corrupt-JSON recovery.
- Renamed plugin to **Live Code** (`com.live.code`).
- Full project/folder structure sharing with **Tree / Flat** view toggle, collapsible folders with counts & sizes, `.gitignore` parsing, visited-URL loop protection, cancelable scan progress (`Stop`), chunked WebRTC sync, inspectable RAM-only **Share Report** (showing skipped paths & reasons), single-file add, active Acode workspace **Project** share, and host remove-file / remove-folder controls.
- Initial release of Live Code for Acode.
- Minimalist custom `icon.png` (512×512 PNG) designed for Acode Live Share.
- Serverless P2P co-editing using Yjs CRDT + Trystero WebRTC with Nostr/BitTorrent/MQTT signaling fallback and auto-reconnect backoff.
- Overlay scaling via Trystero `scale()` (up to 64 users, configurable 4–12 direct links per phone), adaptive presence/ping throttling, jittered sync, and searchable participant/file lists.
- Pure in-memory Live Monitor: topology/hops, RTT latency, traffic counters, live editing badges, activity feed, coalesced error log, peer quarantine, and secret-free diagnostics export.
- Domain-separated SHA-256 credential derivation (`roomId`, signaling key, and local IndexedDB name never expose the raw invite secret).
- Application-layer E2EE envelope encryption (`HKDF-SHA256` → non-extractable `AES-256-GCM` with random 96-bit IV and room-bound AAD) on all Yjs sync messages across direct and multi-hop overlay peers.
- Enforced security hardening: 12 MB `maxReceiveBytes` cap, validated presence schema, path validation on incoming `files` keys, per-peer inbound rate limiting, enforced malformed-packet quarantine, secret-path and embedded PEM private-key scanning, and privacy-by-default (`rememberLastRoom` off).
- Custom CodeMirror 6 ↔ `Y.Text` binding using Acode's runtime CodeMirror modules.
- Smart file sharing (open tabs and recursive folder picker) with secret, binary, ignored-directory, and size/count filters.
- Live presence list with tap-to-follow and explicit host **Save to device**.
