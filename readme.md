<div align="center">

# Live Code for Acode

Real-time, end-to-end encrypted, serverless peer-to-peer co-editing for the **Acode** mobile code editor. Create or join a room directly from Acode's sidebar, share a full project folder structure smartly, collaborate with live multi-color CodeMirror 6 cursors and selections, verify everyone is working on the same folder, and sync over WebRTC — **with no backend server, no database, no accounts, and no usage quotas.**

[Features](#complete-feature--function-reference) · [Quick Start](#quick-start) · [Security](#security--encryption) · [Known Limitations](#known-limitations--honest-notes)

</div>

## Screenshots

<div style="display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:14px;padding-bottom:10px;-webkit-overflow-scrolling:touch;">
<figure style="flex:0 0 70%;max-width:420px;scroll-snap-align:center;margin:0;text-align:center;">
<img src="https://res.cloudinary.com/dnsvnesix/image/upload/v1797856332/pbeo2sqm2eun30hm4zsf.jpg" width="420" style="width:100%;border-radius:12px;" alt="Host room dashboard">
<figcaption><sub><b>Host dashboard</b> — Creator's Files tab: masked invite code, Sync / Relay / Leave, share Project, Folder, Add file, or Open tabs</sub></figcaption>
</figure>
<figure style="flex:0 0 70%;max-width:420px;scroll-snap-align:center;margin:0;text-align:center;">
<img src="https://res.cloudinary.com/dnsvnesix/image/upload/v1797856411/yfgs0g2bfnezbmlacnhe.jpg" width="420" style="width:100%;border-radius:12px;" alt="Guest room dashboard after joining">
<figcaption><sub><b>Guest dashboard</b> — After joining a room: live status, waiting for host to share files</sub></figcaption>
</figure>
<figure style="flex:0 0 70%;max-width:420px;scroll-snap-align:center;margin:0;text-align:center;">
<img src="https://res.cloudinary.com/dnsvnesix/image/upload/v1797856491/axvkf1pmbqichvy1tfv8.jpg" width="420" style="width:100%;border-radius:12px;" alt="Host People tab and settings">
<figcaption><sub><b>People &amp; host controls</b> — Presence stats, live cursor color palette, Bring everyone here, View-only lock, pinned room note, participant cards</sub></figcaption>
</figure>
<figure style="flex:0 0 70%;max-width:420px;scroll-snap-align:center;margin:0;text-align:center;">
<img src="https://res.cloudinary.com/dnsvnesix/image/upload/v1797856537/qjzf9yiqdhkdhxzn9xim.jpg" width="420" style="width:100%;border-radius:12px;" alt="Live remote cursor and user pill in the editor">
<figcaption><sub><b>Live cursors</b> — Your cursor beside a peer's colored caret with name pill in the editor</sub></figcaption>
</figure>
</div>

---

## Table of Contents

1. [How It Works](#how-it-works)
2. [Security & Encryption](#security--encryption)
3. [Quick Start](#quick-start)
4. [Complete Feature & Function Reference](#complete-feature--function-reference)
   - [Invite Codes & Signaling Fallback](#invite-codes--signaling-fallback)
   - [Host (Room Creator / Admin) Controls](#host-room-creator--admin-controls)
   - [Guest (Joined User) Controls](#guest-joined-user-controls)
   - [Full Project & Smart File Sharing](#full-project--smart-file-sharing)
   - [Workspace Fingerprint & Same-Folder Sync Engine](#workspace-fingerprint--same-folder-sync-engine)
   - [Live Remote Cursors, Selections & Colors](#live-remote-cursors-selections--colors)
   - [People Tab & Live Presence](#people-tab--live-presence)
   - [Large-Room Scaling (Up to 64 Users)](#large-room-scaling-up-to-64-users)
   - [In-Memory Live Monitor & Diagnostics](#in-memory-live-monitor--diagnostics)
   - [Settings, Privacy & Local Storage](#settings-privacy--local-storage)
5. [Smart Filtering Rules & Limits](#smart-filtering-rules--limits)
6. [Error Handling & Recovery Matrix](#error-handling--recovery-matrix)
7. [Known Limitations & Honest Notes](#known-limitations--honest-notes)

---

## How It Works

```text
  Acode Device A (Host)                                Acode Device B (Guest)
  ┌────────────────────────────┐                       ┌────────────────────────────┐
  │ Sidebar UI (src/ui/)       │                       │ Sidebar UI (src/ui/)       │
  │  Files Tree · People · Live│                       │  Files Tree · People · Live│
  ├────────────────────────────┤                       ├────────────────────────────┤
  │ CodeMirror 6 Binding       │                       │ CodeMirror 6 Binding       │
  │  Local edits + Remote Caret│                       │  Local edits + Remote Caret│
  ├────────────────────────────┤                       ├────────────────────────────┤
  │ Y.Doc (CRDT) + E2EE Cipher │◄── WebRTC DataChannel►│ Y.Doc (CRDT) + E2EE Cipher │
  │  files · meta · y-indexeddb│   (DTLS + AES-256-GCM)│  files · meta · y-indexeddb│
  └──────────────┬─────────────┘                       └─────────────┬──────────────┘
                 │                                                   │
                 └───────── Encrypted SDP / ICE signaling ───────────┘
                     (Nostr relays → BitTorrent trackers → MQTT)
```

1. **No application server or database:** All document edits, cursor positions, file contents, and room metadata travel directly between devices over WebRTC DataChannels.
2. **Conflict-free real-time co-editing (Yjs CRDT):** Every room owns one `Y.Doc` containing:
   - `files: Y.Map<Y.Text>` — normalized relative path → live file text.
   - `meta: Y.Map<string | number>` — `hostId`, `hostName`, `createdAt`, `projectName`, `readOnly`, `announcement`, and `focusBeacon`.
3. **Sync Protocol (`y-protocols/sync` + `lib0`):**
   - Step 1 / Step 2 state-vector exchange on peer join, resume, or manual **Sync** (`SyncStep1` → `SyncStep2` diff).
   - Incremental updates tagged with `LOCAL_ORIGIN` / `REMOTE_ORIGIN` to prevent echo loops.
   - Offline edits (when IndexedDB caching is active) merge automatically when peers reconnect.
4. **Runtime CodeMirror 6 Integration:** Uses Acode's own `acode.require("@codemirror/state")` and `acode.require("@codemirror/view")` instances so extension identity matches Acode's editor with zero duplicate `@codemirror/*` bundles.
5. **Fast Non-Blocking Startup:** `RoomSession` defers transport startup by one microtask (`queueMicrotask`) and uses ephemeral in-memory signaling keys (`identity: "none"`) so room creation and joining switch views in milliseconds without Android WebView `navigator.locks` / IndexedDB identity deadlocks.
6. **Official Acode Sidebar Scrolling:** Follows Acode's `sidebarApps` contract by keeping the `.scroll` class paired with explicit `max-height` / `overflow-y: auto` (dynamically sized via `ResizeObserver` + `window.resize`) while hiding visible scrollbars cleanly.

---

## Security & Encryption

Live Code applies **triple-layer encryption** and strict input/trust-boundary hardening:

| Layer | Mechanism | What It Protects |
|---|---|---|
| **Layer 1 — Transport** | WebRTC **DTLS** | Encrypts all DataChannel traffic directly between peers. |
| **Layer 2 — Signaling** | Trystero **PBKDF2-SHA256 / AES-256-GCM** | Encrypts SDP/ICE offers & answers sent over public relays; mismatched codes fail with `decrypt-failed`. |
| **Layer 3 — App Payload (E2EE)** | Custom **`RoomCipher` (HKDF-SHA256 → non-extractable AES-256-GCM)** | Wraps every Yjs binary payload in `[version: 0x02][random 96-bit IV][ciphertext + 128-bit GCM tag]` with room-bound AAD (`acode-liveshare:aad:v2:<roomId>`). Protects data even across multi-hop overlay relay peers in large rooms. |

### Additional security protections

- **Domain-separated secret derivation (`src/collab/invite.ts`):** Pure-JS FIPS 180-4 SHA-256 independently derives `roomId`, signaling `password`, and local IndexedDB `dbName` from the 128-bit invite secret. None of the derived values contain the raw invite hex. Virtual tab IDs also use the derived `roomId` prefix instead of raw `hex`.
- **128-bit cryptographic secret:** Generated with `crypto.getRandomValues` (`AL-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`, 32 hex chars). Input parsing caps length at `256` chars to avoid oversized-paste stalls.
- **Privacy by default:** **Remember invite code** is **OFF** by default; codes stay in RAM unless explicitly opted in. Diagnostics export (**Copy diagnostics**) never includes the invite code, raw hex, or password.
- **Zero-storage mode:** Optional toggle disables `y-indexeddb`, skips all `localStorage` writes, and clears persisted settings/workspace records.
- **Receive & flood protection:** `maxReceiveBytes: 12 MB` per-frame wire cap in Trystero config (while large payloads stream automatically in encrypted `192 KB` `0x03` chunks with separate room AAD for **unlimited** total transfer size), per-peer token-bucket **`PeerRateLimiter` (`240/s`, burst `512`)** run *before* decryption, and enforced **peer quarantine** (drops all packets after 8 invalid/tampered frames from a peer).
- **Schema & path validation:** Transport-level `presence` schema (`maxBytes: 4096`, hex color regex, finite non-negative cursor/anchor clamps, normalized file path; ultra-long paths `> 3000` chars omit `file` from lightweight presence while still syncing fully via Yjs). Incoming `Y.Map("files")` keys are validated with `normalizeRelativePath` and `instanceof Y.Text`.
- **DOM / XSS safety:** Framework-free DOM with zero `innerHTML`, `outerHTML`, `eval`, or `new Function`. All user/network text is written via `textContent`; inline SVG icons are built with `document.createElementNS`.
- **No implicit host disk writes:** Remote edits never touch the host's local disk unless the host explicitly taps **Sync folder** and confirms.

---

## Quick Start

1. Open **Live Code** from the bottom of Acode's **Sidebar Apps** list.
2. Enter your **Display name** (max 24 chars).
3. **To host a room:**
   - Tap **Create Room** (room view opens immediately).
   - Tap the masked invite code to reveal the full `AL-XXXX-…` key, or tap **Copy** / **Share**.
   - In the **Files** tab, tap **Project**, **Folder**, **Add file**, or **Open tabs** to share code.
4. **To join a room:**
   - Tap the **Paste** icon button (or type/paste the `AL-XXXX-…` code) and tap **Join with code**.
   - When the host shares files, tap **Install** to download the full project to a device folder — or **Not now** to edit virtual tabs in memory.
5. Tap any file in the **Tree** / **Flat** view to open it. Edits, live colored carets, and selections sync in real time.

---

## Complete Feature & Function Reference

### Invite Codes & Signaling Fallback

- **Format:** `AL-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (128-bit secret).
- **Messy-paste normalization:** Accepts lowercase, missing `AL` prefix, spaces, dashes, underscores, or dots; rejects invalid hex or inputs over 256 chars.
- **Verified live signaling pools** (configured in `src/collab/session.ts`, `trickleIce: true`, Cloudflare + Google STUN servers, `iceCandidatePoolSize: 4`):
  - **Nostr (default, 6 relays):** `wss://relay.snort.social`, `wss://relay.ditto.pub`, `wss://relay.damus.io`, `wss://relay.nostr.com`, `wss://relay.nostr.net`, `wss://relay.primal.net`
  - **BitTorrent (3 trackers):** `wss://tracker.openwebtorrent.com`, `wss://tracker.webtorrent.dev`, `wss://open.ftorrent.com`
  - **MQTT (1 broker):** `wss://broker.hivemq.com:8884/mqtt`
- **Auto fallback & stall detection:** In **Auto** mode, tries `Nostr → BitTorrent → MQTT`. If `0` relay sockets open within `6.5s` (or `relay-failed` fires) before any peer joins, automatically advances to the next network. Manual override available in **Settings** and one-tap **Relay** switch in the room header.
- **Live relay health chip:** Displays open/total sockets right in the room bar (e.g. `Nostr 5/6 · IDB`).
- **Auto-reconnect backoff:** When all relays fail while online, retries automatically (`3s → 6s → 12s → 24s` + jitter) with live countdown (`Retry Xs`).

### Host (Room Creator / Admin) Controls

All host controls live inside the **Files** and **People** tabs when you created the room:

| Control | Location | Behavior |
|---|---|---|
| **Project** | Files tab | Shares the active Acode workspace folder (`addedFolder`) with full nested structure (prompts selector if 2+ projects are open; opens folder picker if none). |
| **Folder** | Files tab | Picks any folder via `fileBrowser` and walks its full recursive directory structure. |
| **Add file** | Files tab | Adds a single file to the room without disturbing existing files. |
| **Open tabs** | Files tab | Shares all loaded, non-virtual open Acode tabs (including unsaved buffers). |
| **Stop** (during scan) | Files tab | Gracefully cancels an in-progress folder scan/install without leaving the room. |
| **Remove file (`×`)** | Files tab | Stops sharing a single file in the room (device file untouched). |
| **Remove folder (`×`)** | Files tab | Stops sharing an entire folder after confirmation (device files untouched). |
| **Sync folder** | Files tab | Incrementally writes only new/changed room files back to your local folder after confirmation. |
| **Bring everyone to my file** | People tab | Broadcasts a `focusBeacon` notification so guests see a one-tap **Jump** banner to your active file & cursor. |
| **View-only lock** | People tab | Advisory read-only toggle (`meta.readOnly`): locks guest editors via `setReadOnly(true)` and blocks local edits from pushing to the room. |
| **Pin room note** | People tab | Sets/clears a short announcement (up to 120 chars) shown across all tabs for every user. |

### Guest (Joined User) Controls

| Control | Location | Behavior |
|---|---|---|
| **Install project folder?** | Files tab | Non-blocking first-time prompt to download all shared files to a device folder. Tap **Not now** to work in virtual tabs (remembers dismissal). |
| **Download / Update** | Files tab | Installs into a new `<projectName>/` subfolder or directly inside a chosen folder, opens it in Acode's file explorer (`openFolder`), or updates only changed files if already linked. |
| **Link folder** | Files tab | Scans an existing local folder, compares SHA-256 fingerprint against the room, warns if overlap `< 50%`, and links it for incremental syncing. |
| **Sync folder** | Files tab | Pulls only new/modified room files into the linked local folder (skips unchanged files). |
| **Follow host live** | People tab | Automatically opens the host's active file when they switch files. |
| **Jump** (beacon / peer) | Header / People | Opens the target participant's file and scrolls directly to their live cursor line/col. |
| **My live cursor color** | People tab | 16-color swatch picker updating your live CM6 caret & selection color for everyone instantly. |
| **Virtual editing fallback** | Files tab | Opening any shared file without a local folder creates an editable virtual tab (`als:<roomIdPrefix>:<path>`) backed by the CRDT and optional IndexedDB cache. |

### Full Project & Smart File Sharing

- **Collapsible Tree / Flat View:** Sorted folder-first hierarchy (`src/collab/treeModel.ts`) with crisp nesting guide lines, active-file ancestor highlighting, bounded visual indentation with `L{n}` depth chips for deeply nested folders, **per-row isolated horizontal scrolling** (swipe left/right on only that deep/long file or folder with edge fade hints and tap-vs-swipe protection while size & `×` stay pinned), recursive file count & byte totals, **Expand / Collapse** all, **Tree / Flat** toggle, project name header, and auto-expand during search.
- **Color-coded file extension badges:** Instant visual badges (`TS`, `JS`, `PY`, `HTM`, `CSS`, `JSON`, `MD`, `RS`, `GO`, etc.).
- **`.gitignore` awareness (`GitIgnoreMatcher`):** Automatically reads `.gitignore` files in root and subdirectories during scans (supports comments, trailing `/`, anchored `/paths`, `*`, `?`, `**`, and `!` negation; ReDoS-safe rule caps).
- **Loop protection:** Tracks visited directory URLs during traversal to avoid SAF/symlink infinite loops.
- **Fast parallel upload & download:** Folder scanning, linking, installing, and incremental syncing run in bounded parallel pools (concurrency `4`) with cached directory listings, in-flight folder creation deduplication, and `1` automatic retry (`80 ms`) on transient filesystem/SAF errors.
- **Byte-aware chunked WebRTC syncing:** Adds shared files in adaptive batches (`25` files or `256 KB`, whichever hits first) via `addSharedFilesBatched` with live progress (`Uploading X/Y…`), cancel support (`Stop`), and per-batch error isolation so one bad file never blocks the rest.
- **Scalable flat view rendering:** Flat view caps initial DOM rows at `200` with a one-tap **Show all (N more)** button so huge unlimited-file rooms stay smooth on mobile WebViews.
- **Inspectable Share Report (RAM-only):** Displays `Shared N (size) · Skipped M` with an expandable **Skipped** list showing exact paths and skip reasons (`secret`, `gitignore`, `binary`, `too-large`, `unreadable`, etc.).

### Workspace Fingerprint & Same-Folder Sync Engine

Implemented in `src/collab/workspaceSync.ts`:
- **`structureHash`:** SHA-256 of sorted normalized relative paths (verifies everyone has the same folder layout).
- **`contentHash`:** SHA-256 of sorted `path + byteLength + contentHash` (verifies exact byte-for-byte match).
- **`shortHash` (`wsHash`):** 8-char hash broadcast in presence so the **People** tab shows **`same`** (green) or **`diff`** (amber) per participant.
- **Per-file hash caching:** `RoomSession` caches each file's hash and invalidates it only when that file's `Y.Text` changes — keeping snapshots fast even on large unlimited-file projects.
- **Match states:** `synced` (exact match), `diff` (same folder structure, contents differ), `update` (≥50% overlap, updates available), `mismatch` (<50% overlap — warns clearly before linking), `virtual` (no local folder linked).

### Live Remote Cursors, Selections & Colors

Implemented in `src/collab/binding.ts` using Acode's runtime CM6 `StateField`, `StateEffect`, `Decoration`, `WidgetType`, and `RangeSetBuilder`:
- **Blinking colored caret bar** with floating **username pill** above each remote peer's cursor (`pointer-events: none`, never shifts text layout or interrupts typing).
- **Translucent colored selection highlights** whenever a peer selects a text range (`anchor !== head`).
- **16-color curated palette (`CURSOR_COLORS`)** with automatic collision avoidance so online peers receive distinct hues, plus live manual swatch override in **People**.
- **Safe offset clamping & sorting:** Every remote `head`/`anchor` is clamped to `[0, doc.length]` and sorted strictly before calling `RangeSetBuilder.add()`.
- **Local undo isolation:** Remote edits apply with `Transaction.remote.of(true)` and `Transaction.addToHistory.of(false)` so teammates never pollute your undo stack.
- **Graceful degradation:** If an older Acode build lacks CM6 decoration primitives, text co-editing continues cleanly without remote carets.

### People Tab & Live Presence

- **Summary tiles:** Live **`Online`**, **`In file`**, and **`Synced`** counters.
- **Smart sorting:** `You` → `Host` → `In your active file` → `Typing now` → alphabetical.
- **Compact search filter:** Auto-appears when participant count `> 5`.
- **Rich participant cards:** Initials avatar (with pulsing emerald ring when typing), colored caret bar indicator, micro-badges (`host`, `typing`, `in file`, `same` / `diff`), active file + cursor offset, RTT latency (`ms`) or relay hops (`2h`), and one-tap **Jump**.

### Large-Room Scaling (Up to 64 Users)

Powered by Trystero 0.27's encrypted overlay `scale({ maxDirectPeers })` plugin plus adaptive throttling in `src/collab/telemetry.ts`:

| Room Size | Presence Throttle | Ping Interval | Sync Step 1 Jitter |
|---|---|---|---|
| `≤ 8` peers | `120 ms` | `5 s` | `0 ms` |
| `9–16` peers | `250 ms` | `9 s` | up to `180 ms` |
| `17–32` peers | `500 ms` | `14 s` | up to `400 ms` |
| `33–48` peers | `900 ms` | `20 s` | up to `700 ms` |
| `49–64` peers | `1400 ms` | `20 s` | up to `700 ms` |

- **Configurable direct WebRTC links per device:** `4` (battery saver), `6` (balanced default), `8` (lower latency), or `12` (fast Wi-Fi). Overlay rings route everyone else automatically.
- **Max 4 pings per tick** (round-robin across direct peers) so phones stay cool.

### In-Memory Live Monitor & Diagnostics

Strictly **RAM-only** (never persisted to IndexedDB, `localStorage`, or any server):
- **E2EE bar:** Live `AES-256-GCM` verified decrypt count + blocked/tampered frame count.
- **2×2 metrics:** **Topology** (`dir` / `rel` peers), **Latency** (avg RTT / health level), **Traffic** (`↑ sent / ↓ recv`), and **Uptime · Rate** (`presenceThrottleMs`).
- **Overlay line:** Sync update counts, overlay forwards, max hops, rate-limited drops, malformed ignored, send failures, and quarantined/muted peers.
- **Errors & warnings feed:** Categorized (`relay`, `network`, `crypto`, `capacity`, `peer`, `sync`, `editor`, `filesystem`, `platform`), duplicate-coalesced with `×N` count and actionable hints (capped at 25 entries).
- **Activity feed:** Real-time ring buffer (join/leave, share, coalesced edit, sync, relay, error — capped at 30 entries).
- **Diagnostics export:** One-tap copy of a **secret-free** plain-text diagnostics report.

### Settings, Privacy & Local Storage

Accessible via **Settings · Network & Privacy** on the idle screen:

| Setting | Default | Description |
|---|---|---|
| **Signaling network** | `Auto fallback` | Custom inline selector: `Auto`, `Nostr`, `BitTorrent`, or `MQTT`. |
| **Max direct links** | `6` | Custom inline selector: `4`, `6`, `8`, or `12` direct WebRTC connections per device. |
| **Zero-storage mode** | `OFF` | Pure RAM session — skips `y-indexeddb` and wipes/skips `localStorage`. |
| **Remember invite code** | `OFF` | Opt-in to store the last room code for the masked **Rejoin** chip. |

Stored locally in `localStorage` under `com-live-code-store-v2` (`src/collab/localStore.ts`, schema `v2`, auto-recovers from corrupt JSON or quota errors):
- Profile preferences (`displayName`, `signalingMode`, `maxDirectPeers`, `fileViewMode`, `zeroStorage`, `rememberLastRoom`).
- Dismissed install prompt room IDs (derived SHA-256 `roomId`, never raw secret).
- Installed/linked workspace records (LRU-capped at 12 rooms, keyed by `roomId`, storing `folderUrl`, `folderName`, `lastStructureHash`, `lastContentHash`, per-file hashes up to `5000` entries with automatic quota fallback, timestamps).
- Optional room CRDT doc cache in IndexedDB via `y-indexeddb` (`acode-live-<sha256-prefix>`).

---

## Smart Filtering Rules & Limits

Constants live in `SHARE_LIMITS` (`src/collab/smartFiles.ts`):

| Limit / Filter | Value / Rule |
|---|---|
| Max file size | **Unlimited** (streams in encrypted `192 KB` WebRTC chunks; advisory hint above `2 MB`) |
| Max total workspace | **Unlimited** (chunked E2EE transport + adaptive batching; advisory hint above `32 MB`) |
| Max file count | **Unlimited** (bounded parallel pools + flat-view DOM cap at `200` rows with **Show all**) |
| Max folder depth | **Unlimited** (symlink-skipped & cycle-protected via `visitedDirs` URL set) |
| Max path length | **Unlimited** (strictly rejects absolute paths, drive letters, `..`, `.`, empty segments, NUL/control chars) |
| Ignored directories | Hidden dirs (except `.github`), `.git`, `node_modules`, `dist`, `build`, `out`, `coverage`, `vendor`, `target`, `.gradle`, `.idea`, `.cache`, `.next`, `.nuxt`, `.venv`/`venv`, `.dart_tool`, `.terraform`, `pods`, `bower_components`, `__pycache__` |
| Sensitive files | `.env`, `.env.*` (except `.example`/`.sample`/`.template`/`.dist`), SSH keys (`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`), `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.mobileprovision`, `*.secret`, `*.asc`, `*.gpg`, `*.kdbx`, `*.ovpn`, `*.tfstate`, `*.tfvars`, `*.token`, `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`, `.htpasswd`, `.pgpass`, `secrets.*`, `privatekey*`, `serviceaccount*`, `credentials.json`, `google-services.json`, `token.json`, `auth.json`, `wp-config.php`, sensitive path segments (`.aws`, `.ssh`, `.gnupg`, `.docker`, `.kube`) |
| Secret content scan | Rejects text containing `-----BEGIN ... PRIVATE KEY-----` blocks |
| Binary detection | Extension blocklist (images, audio, video, archives, fonts, PDFs, office docs, executables/libs/bytecode/DBs) **plus** NUL byte check & strict UTF-8 fatal decode |
| `.gitignore` | Automatically loaded from root & subfolders (up to `32 KB` per `.gitignore`, `250` rules max) |

---

## Error Handling & Recovery Matrix

| Case | Behavior |
|---|---|
| Legacy non-CM6 Acode | Unsupported banner; Create/Join disabled |
| Missing WebRTC / WebSocket / WebCrypto | Friendly capability error banner |
| Malformed / oversized invite code | Inline validation error before room creation |
| Relay outage / hung sockets | Auto-fallback across `Nostr → BitTorrent → MQTT` (`6.5s` stall check), exponential backoff auto-reconnect (`3s–24s`), manual **Relay** switch |
| Wrong code / tampered E2EE packet | Cryptographically rejected (`AES-GCM`), counted in Live Monitor, deduped error notice |
| Inbound message flood | Per-peer token bucket drops excess packets before decryption |
| Repeated invalid packets from a peer | Auto-quarantined after 8 bad frames (packets dropped immediately) |
| Room full (`64` users) | Clear capacity notice |
| NAT/firewall blocking P2P | Actionable hint suggesting Wi-Fi / Retry (`turnConfig` hook exists in `RoomSession`) |
| Backgrounding / offline | Offline notice; edits stay local; auto-resync (`SyncStep1` + presence) on resume/online |
| IndexedDB unavailable / corrupt storage | Seamless in-memory fallback with warning; corrupt `localStorage` resets cleanly |
| File read/write/permission errors | Per-file catch & report inside Share Report / Sync summary; never aborts whole batch |
| Unmount / teardown mid-connect | Generation tokens discard stale async work; timers, listeners, observers, and bindings cleaned up |

---

## Known Limitations & Honest Notes

- **Network metadata:** Public signaling relays and connected peers can still see standard WebRTC IP metadata (unless routed through a VPN or TURN relay).
- **Invite code = access key:** Anyone who receives the `AL-…` code can join and read/write shared files while a peer is online. Share only with trusted collaborators.
- **Advisory permissions:** Because there is no central server, **View-only lock** is enforced client-side by cooperating plugin instances.
- **Carrier NATs (~10–15%):** Strict symmetric NATs can block direct WebRTC. Switching to Wi-Fi or retrying usually works; `RoomSession` includes an optional `turnConfig` hook for adding TURN servers in the future.
- **No cloud persistence:** At least one peer holding the room document must be online for a brand-new joiner to receive the initial state.
- **On-device testing:** Live WebRTC/overlay multi-hop behavior, public relay latency, Gboard/IME composition, remote caret label alignment, and Android SAF permissions should be verified directly on real Android Acode devices.
