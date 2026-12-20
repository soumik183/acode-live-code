# Acode Live Share — Full Implementation Plan

Real-time peer-to-peer co-editing for Acode: create or join a room from the sidebar, share
files smartly, edit together with live presence, and sync over WebRTC with no server, no
database, and no service quotas.

---

## 1. Product scope

### v1 goals

- Sidebar app in Acode with **Create Room** and **Join Room** buttons, built for one-handed
  mobile use and fast startup.
- Invite by a single code (`AL-XXXX-…`) that can be copied, shared, or pasted.
- Real-time, conflict-free co-editing of shared text files (Yjs CRDT over WebRTC).
- Live presence list: name, color, active file; tap a participant to jump to their file.
- Smart file sharing: share open tabs or a folder; automatically skip secrets, binaries,
  ignored folders, and oversized files; show exactly what was shared and skipped.
- Host's real files stay on the host device. Guests edit virtual copies; host explicitly
  applies shared changes back to device when wanted.
- Works offline: edits are cached locally (IndexedDB) and merged when peers reconnect.
- Error handling everywhere: capability checks, relay failures, wrong codes, NAT failures,
  file read/write errors, network loss, malformed messages, clean teardown.

### Deferred (planned later, not v1)

- Remote cursor/selection decorations inside the editor (v1 shows presence + follow-to-file).
- File tree mutations (create/rename/delete) from guests; comments; chat; shared terminal;
  accounts/friends list; host-enforced read-only/kick; multi-pane simultaneous binding;
  legacy Ace editor support.

### Platform reality

Modern Acode uses **CodeMirror 6**, not Ace. `editorManager.editor` is a CM6 `EditorView`
and `editorManager.isCodeMirror` is `true`. The plugin targets CM6 and shows a clear message
on legacy builds. No maintained Ace/Yjs or CM6/Yjs binding that shares Acode's exact
CodeMirror package instances is used; we ship a small custom binding that calls
`acode.require("@codemirror/state")` and `acode.require("@codemirror/view")` at runtime so
extension identity matches Acode's editor.

---

## 2. Method: free, unlimited, serverless WebRTC

### 2.1 Why this is free and unlimited

```text
Acode plugin A (phone)  ◄──── WebRTC DataChannel (DTLS encrypted) ────►  Acode plugin B (phone)
        │                                                                       │
        └────────────── short-lived signaling via public relays ───────────────┘
                     (Nostr / BitTorrent trackers / MQTT brokers)
```

- **No application server.** Edit updates, cursor presence, and file contents travel directly
  between devices over WebRTC data channels.
- **No database.** Each device caches its own Yjs document in IndexedDB.
- **No accounts, API keys, quotas, or billing.** All signaling uses public decentralized
  relays through the Trystero library.
- **Unlimited usage** in practice: there is no metered service. The only costs are each
  phone's data/battery and the practical WebRTC mesh size (target 2–8 friends per room).

### 2.2 Core stack

| Layer | Choice | Notes |
|---|---|---|
| Conflict-free text | **Yjs** (`yjs` 13.x) | CRDT; offline edits merge automatically on reconnect |
| P2P transport | **Trystero** 0.27 (`trystero`) | WebRTC data channels, encrypted signaling, chunked binary actions, presence, room cap, structured errors |
| Sync protocol | **y-protocols/sync** + `lib0` | Step 1/2 state-vector sync and incremental updates over a Trystero action |
| Local cache | **y-indexeddb** 9.x | Persists each room's Y.Doc on the device |
| Signaling | Trystero default **Nostr** public relays | Zero setup; fall back to public WebTorrent trackers and MQTT brokers |
| Encryption | WebRTC DTLS + Trystero password encryption | Signaling SDPs encrypted with PBKDF2-SHA256/AES-256-GCM from the invite secret |
| Editor binding | Custom CM6 ↔ `Y.Text` module | Uses Acode's runtime CodeMirror modules; no duplicate `@codemirror/*` bundles |

### 2.3 Why Trystero instead of raw `y-webrtc`

`y-webrtc` still works and is a valid alternative, but its built-in public signaling defaults
are stale (several no longer resolve), and it has no encrypted-signaling password, structured
relay error events, room capacity, or chunked binary actions out of the box. Trystero gives
all of those with zero setup, actively maintained public relays, and a pluggable strategy
per signaling network. We still use Yjs and `y-protocols`, so the editor binding and document
model are identical; only the transport wrapper changes.

If Trystero ever becomes a problem, the `YjsSession` transport layer is isolated so a
`y-webrtc` or self-hosted `ws-relay` provider can be swapped in without touching the UI or
editor binding.

### 2.4 Signaling strategies and automatic fallback

Signaling is only used to introduce peers (exchange encrypted SDP/ICE). Once connected,
traffic is peer-to-peer. Strategies share the same Trystero API:

| Mode | Package | Infrastructure |
|---|---|---|
| `nostr` (default) | `trystero` (`@trystero-p2p/nostr`) | Public Nostr relays, default pool of 5 in parallel |
| `torrent` | `@trystero-p2p/torrent` | Public WebTorrent trackers (small bundle) |
| `mqtt` | `@trystero-p2p/mqtt` | Public MQTT-over-WebSocket brokers (largest bundle, useful fallback) |
| `auto` (default setting) | all three | Try `nostr` → `torrent` → `mqtt` if `relay-failed` fires before any peer connects |

- `appId` is a unique namespace, e.g. `acode-liveshare.plugin.v1`, so public relays never
  collide with other apps.
- Room topic names are hashed by Trystero (`SHA-256(appId + roomId)`); plain codes are not
  published to relays.
- The user can override the mode in Connection settings. Manual **Retry** re-runs the chain.
- A signaling `relay-failed` event does not destroy local editing: edits remain in the local
  Y.Doc and sync later when signaling recovers or another strategy connects.

### 2.5 Invite code and credentials

- One random **128-bit** secret per room, generated with `crypto.getRandomValues`.
- Display form: `AL-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (32 hex chars in 8 groups).
- Input normalization accepts lowercase, missing prefix, spaces/dashes; validates 32 hex.
- Derived values (never exposing a separate host secret):
  - `roomId = "al-" + hex`
  - `password = "al-pw-" + hex` (Trystero uses it to encrypt signaling and refuse mismatched
    joiners with `decrypt-failed`)
  - IndexedDB document name `acode-live-<hex>`
- The code is the only thing to share. Stored locally for **Rejoin last room** (with Forget).
- This is a capability code: anyone with it can join while a peer is online. v1 is for
  trusted friends; client-side permissions are advisory with no server.

### 2.6 Free/unlimited limits and mitigations

| Limit | Mitigation |
|---|---|
| Public relay outage / rate limit | Auto fallback across three independent networks + Retry; manual mode override |
| Strict carrier NAT blocks direct WebRTC (~10–15%) | Trystero reports `peer-connect-failed`; UI explains and suggests Wi-Fi/retry; optional TURN config hook (`turnConfig`) for a free-tier TURN later |
| Android backgrounds the WebView | Yjs keeps offline edits in IndexedDB; on resume/visibility/online, broadcast a fresh Sync Step 1 and republish presence |
| Mesh size | Advisory `maxUsers: 8`; Trystero refuses extra joiners with `room-full` |
| Large shared workspace | Per-file 512 KB, total 4 MB, 200 files, text-only filters |
| No server storage | A new joiner needs at least one online peer holding the doc; host disk remains source of truth |

---

## 3. Architecture

### 3.1 Data flow

```text
Sidebar UI  ⇄  LiveShareController (src/main.ts)  ⇄  RoomSession (src/collab/session.ts)
                                                        │
                    ┌───────────────────────────────────┼─────────────────────────────────┐
                    ▼                                   ▼                                 ▼
          Y.Doc (single workspace)             Trystero room                CM6 binding (active file)
          ├─ Y.Map files: path → Y.Text        ├─ action "yjs" (binary)     ├─ local CM change → Y.Text
          ├─ Y.Map meta: hostId, createdAt     ├─ userState "presence"      ├─ remote Y.Text delta → CM
          └─ y-indexeddb local cache           ├─ onPeerJoin/Leave/Error    └─ listeners on switch-file/load
                                               └─ relays (nostr/torrent/mqtt)
```

### 3.2 Y.Doc layout

Single `Y.Doc` per active room (keeps one sync channel and trivial late-joiner sync):

- `files: Y.Map<Y.Text>` — key is normalized relative path (`src/app.ts`); value is file text.
- `meta: Y.Map<string | number>` — `hostId` (Trystero userId of creator), `hostName`,
  `createdAt`. Guests read `hostId`; only the creator writes it.
- File metadata (language, etc.) is derived from the path; no extra schema in v1.

### 3.3 Sync protocol over Trystero action

- One binary action: `room.makeAction<Uint8Array>("yjs")` (Trystero handles chunking).
- On local Y.Doc update (origin not remote): encode with `syncProtocol.writeUpdate` and
  broadcast. Send failures are caught and ignored; the next state-vector exchange repairs.
- On peer join and on app resume: send `writeSyncStep1(encoder, doc)` targeted to that peer or
  broadcast. Receivers run `readSyncMessage(decoder, encoder, doc, REMOTE_ORIGIN)`; if the
  encoder produced a reply (Step 2 diff), send it back targeted to the sender's `peerId`.
- Malformed message: caught, logged, does not crash the session; peer can recover with a new
  Step 1.
- Origin tagging prevents echo loops:
  - `LOCAL_ORIGIN` — edits written to `Y.Text` from the local CodeMirror transaction.
  - `REMOTE_ORIGIN` — updates applied from the network; never rebroadcast as local.
  - y-indexeddb load origin is allowed to broadcast (idempotent, helps peers).
- Late joiner: peer join → Step 1/2 diff → incremental updates. Offline edits made by either
  side are merged by Yjs with no conflict dialogs.

### 3.4 Presence

- `room.makeUserState<PresenceState>("presence", { name, color, file: null, cursor: 0 })`.
- Updated on: join, active shared file change, cursor/selection (throttled ~120 ms), resume.
- Rendered from `presence.getAll()` plus `presence.onChange`; cleared automatically by
  Trystero when a user leaves.
- Participants: display name (sanitized, 24 chars max), color dot, `(you)`, `host` badge,
  active file. Tapping a participant with an active file opens that file and jumps to the
  approximate line of their cursor.
- No awareness entries are persisted.

### 3.5 Device storage (no database)

| Data | Where | Notes |
|---|---|---|
| Room CRDT doc | IndexedDB via `y-indexeddb` (`acode-live-<hex>`) | Allows offline edits and rejoin; kept until cleared |
| Trystero user identity | IndexedDB (managed by Trystero, `identity: "local"`) | Stable self-certifying `userId` keypair |
| Display name, signaling mode, last invite code | `localStorage` (`acode-live-share-settings`) | Wrapped in try/catch; "Forget" removes last code |
| Shared host files | Host device filesystem | Only written on explicit "Save to device" (or normal Acode Save on an open file) |
| Guest edits | Guest IndexedDB + virtual editor buffer | Export via normal Save As if desired |

No accounts, no chat history, no server log, no server database.

---

## 4. Acode integration

### 4.1 Plugin lifecycle (`src/main.ts`)

- `acode.setPluginInit(id, init, settings?)` receives `baseUrl`, `$page`, `cacheFileUrl`,
  `cacheFile`, `ctx`. Keep the existing shape.
- Register sidebar app: `const sidebarApps = acode.require("sidebarApps")`;
  `sidebarApps.add(icon, "acode-live-share", "Live Share", initFn, true, onSelected)`.
  Custom icon via `acode.addIcon("acode-live-share-icon", baseUrl + "icon.png", {monochrome:true})`
  with a built-in fallback class.
- `initFunction(container)` mounts the persistent sidebar UI and wires controller callbacks.
- `onSelected` refreshes the snapshot (does not recreate UI, preserving inputs/scroll).
- Unmount: leave room, remove sidebar app, remove editor/window listeners, clear timers,
  destroy binding; never leave rejected promises uncaught.

### 4.2 CodeMirror 6 ↔ Y.Text binding (`src/collab/binding.ts`)

- Runtime CM modules from `acode.require("@codemirror/state")` and
  `acode.require("@codemirror/view")`; no bundled duplicate packages.
- Append one observer `ViewPlugin` to the active view via
  `view.dispatch({ effects: StateEffect.appendConfig.of(plugin) })` when
  `view.plugin(plugin)` is absent, so it survives file switches and view state replacement.
- Remote annotation: `Annotation.define<boolean>()` plus
  `Transaction.remote.of(true)` and `Transaction.addToHistory.of(false)` so remote edits do
  not pollute local undo history.
- Local CM transaction → Y.Text: collect `tr.changes.iterChanges` as `{from, to, insert}`
  in old-document coordinates, apply in reverse order inside
  `ydoc.transact(..., LOCAL_ORIGIN)`. Handles multi-cursor changes in one transaction.
- Remote Y.Text delta → CM: convert delta `retain/delete/insert` to non-overlapping CM
  changes (merge delete+insert at the same position), dispatch with remote annotations.
  If view length does not match expected old length, fall back to a full replacement.
- Initial attach: wait until the file is loaded; Y.Text is the source of truth and replaces
  editor content with a non-undoable remote transaction if they differ.
- Cursor stability: CodeMirror maps selections through changes automatically; remote changes
  do not reset local undo. (IME/Gboard behavior is a device test item.)
- Active-file tracking: debounce on `editorManager` `switch-file`, `file-loaded`,
  `file-content-changed`, `update`, `remove-file`. Retry attach for up to ~4 s while a host
  file is `loading`; detach when the active file is not shared.
- v1 limitation: only the active pane's view is bound; other panes sync when focused.

### 4.3 File mapping between Acode and the room

- **Host (creator):**
  - Open tabs shared directly: path = sanitized basename (deduped `name (2).ext` if needed);
    map `file.id → path`.
  - Folder files: path = relative path; map `path → file URL` and normalized `uri → path`.
  - Clicking a shared file in the sidebar opens the real local file via
    `new EditorFile(basename, { uri: url, render: true })`; if the tab is already open it is
    activated. Host editing the real file syncs live; remote edits mark the tab dirty.
  - The host's disk is never written implicitly by remote edits. **Save to device** button
    asks for confirmation, then writes each shared file with a known local URL using
    `fs(url).writeFile(text)`, reporting per-file successes/failures.
- **Guest:**
  - Opening a shared file creates/reuses a virtual `EditorFile` with deterministic id,
    `text` from Y.Text, `isUnsaved: true`, editable. No host filesystem access.
  - Remote changes apply live through the binding. Opening a new room invalidates old
    virtual tabs (ids include the room prefix; closing them does not affect the doc).
  - Guest file creation/rename/delete is not in v1.

---

## 5. Smart file sharing (`src/collab/smartFiles.ts` + fs walker)

### 5.1 Sources

1. **Share open files** — shares every loaded, non-virtual Acode tab including unsaved
   buffer contents (fast path, no folder picker).
2. **Share folder** — `acode.require("fileBrowser")("folder", "Select folder to share")`,
   then recursive walk via `fs(dirUrl).lsDir()` / `stat()` / `readFile()`.

### 5.2 Automatic filters (never shared)

| Category | Rule |
|---|---|
| Ignored directories | Hidden dirs (except `.github`), `.git`, `node_modules`, `dist`, `build`, `out`, `coverage`, `vendor`, `target`, `.gradle`, `.idea`, `.cache`, `.next`, `.nuxt`, `.venv`/`venv`, `.dart_tool`, `.terraform`, `Pods`, `bower_components`, `__pycache__` |
| Sensitive files | `.env` and `.env.*` (except `.env.example`/`.sample`/`.template`), `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.mobileprovision`, `.npmrc`, `.netrc`, `.git-credentials`, `secrets.*`, `credentials.json`, `google-services.json`, `*.secret` |
| Binary extensions | images, audio, video, archives, fonts, PDFs, office docs, executables/libraries/bytecode (`.png`, `.jpg`, `.webp`, `.gif`, `.mp3`, `.mp4`, `.zip`, `.apk`, `.jar`, `.so`, `.wasm`, `.class`, `.ttf`, `.pdf`, `.sqlite`, `.db`, …) |
| Content check | Read bytes with `readFile()` (ArrayBuffer), reject NUL bytes, strict UTF-8 decode (`TextDecoder("utf-8", {fatal:true})`); reject if not valid text |
| Size / count limits | ≤ 512 KB per file, ≤ 4 MB total shared, ≤ 200 files, recursion depth ≤ 8, abort walk when a limit is reached |
| Path safety | Reject absolute paths, `..`, empty segments, NUL/control chars; normalize `\` → `/`; max path length 400 |
| Unreadable entries | Per-file/dir errors caught, skipped, counted, never abort the whole share |

Constants live in `SHARE_LIMITS` and are easy to tune later.

### 5.3 Share flow and feedback

- Walk is async and yields to the event loop every few files; sidebar shows a busy state
  ("Reading files…") and disables duplicate share actions.
- Candidates are added in one `ydoc.transact`: for each path not already in `files`, create a
  `Y.Text`, set it in the map, insert text. Existing paths are skipped (never overwrite remote
  edits; host mapping is still recorded).
- Summary notice: `Shared 12 files (1.2 MB) · Skipped 4: 2 too large, 1 binary, 1 secret`.
- Open-tab shares validate sensitive filename, text size, duplicate path, and total budget
  before insertion.
- File list in sidebar subscribes to `files.observe`; each row shows name/path and approximate
  size; host sees extra Share/Save actions.

---

## 6. Sidebar UI/UX (`src/ui/sidebar.ts`)

- Framework-free DOM (no new dependency) with scoped CSS injected once; uses `currentColor`
  and translucent neutral surfaces so it fits light/dark Acode themes.
- Responsive: full-width fluid layout, padding 12 px, tap targets ≥ 44 px, buttons wrap via
  `auto-fit minmax(140px, 1fr)`, long code wraps with `overflow-wrap:anywhere`, scrollable
  inner container (Acode recommends `scroll` class + `max-height` + `overflow-y:auto`).
- No `innerHTML` with user/network data; names, paths, messages set via `textContent`.
- **Idle view**
  - Display name input (saved), primary **Create Room** button.
  - Join code input (`autocapitalize="characters"`, `spellcheck=false`, paste-friendly) +
    **Join** button; instant inline validation.
  - Recent room chip: **Rejoin AL-XXXX…** + Forget.
  - Collapsible **Connection** settings: signaling mode `Auto / Nostr / BitTorrent / MQTT`.
- **Room view** (shown immediately on Create; never blocked by network)
  - Status pill with spinner: Connecting → Waiting for friends → Connected · N.
  - Invite code block + **Copy** + **Share** (Web Share API, clipboard fallback with
    `execCommand`, manual-select fallback on failure); success feedback "Copied!".
  - Host hint or guest waiting hint ("No one is online with this code yet…" after ~8 s).
  - Notice banner (info/warn/error/success) with optional **Retry** / dismiss.
  - Participants list (live).
  - Files section with Share open files / Share folder (host) and Save to device (host when
    local paths exist).
  - Leave room button.
- Smooth/fast create/join: generate/validate code locally, switch UI synchronously, open
  Y.Doc + IndexedDB, then connect transport asynchronously; disable duplicate actions while
  starting; ignore stale async completions via a session token.

---

## 7. Error handling matrix

| Case | Detection | Behavior |
|---|---|---|
| Missing WebRTC / WebCrypto / IndexedDB / WebSocket | Feature checks at init/start | Friendly error banner, room not started |
| Legacy non-CM6 Acode | `!editorManager.isCodeMirror` | Clear unsupported message; sharing disabled |
| Malformed invite code | Instant normalizer | Inline error, no room created |
| Duplicate click / active session | Controller state | Ignore; Leave first; no double `joinRoom` |
| Signaling relays all fail | `room.onError({code:"relay-failed"})` | Auto-next strategy if no peers; after chain: warning + Retry; local editing continues |
| Wrong code / mismatched password | `decrypt-failed` | "Couldn't connect to a peer — check everyone uses the exact same code" (deduped) |
| Room capacity | `room-full` with 0 connected peers | "Room is full (8 people max)" |
| NAT/firewall blocks P2P | `peer-connect-failed` | One-time hint about Wi-Fi/retry/TURN; signaling stays up |
| Handshake/peer protocol error | `handshake-failed`, `peer-error` | Deduped warning; transport retries automatically |
| Identity initialization failure | `identity-failed` | Error banner, offer Retry |
| Tab/app background or offline | `visibilitychange`, `online`/`offline` | Offline notice; edits stay local; on resume broadcast Sync Step 1 + refresh presence |
| Action send failure | Rejected `send()` promise | Catch silently (rate-limited log); next sync repairs |
| Corrupt network Yjs message | Exception in `readSyncMessage` | Catch, log, ignore; next Step 1 resyncs |
| IndexedDB unavailable | `y-indexeddb` error / constructor throw | Session still works in memory; warning that offline cache is off |
| File read/write/permission error | Per-file try/catch | Skip/report in share or save summary; never crash |
| File list changes while sidebar open | `files.observe` | Re-render file list only |
| Binding mismatch / dispatch range error | Length check + try/catch | Full-document Y → CM replacement |
| Teardown during pending connect | Session/transport generation token | Stale `getSelf`, errors, timers, updates ignored; `room.leave()` always attempted |
| Unmount | `setPluginUnmount` | Leave room, remove sidebar app, listeners, timers, binding; swallow cleanup errors |

Notices are deduped with a cooldown so a flapping peer cannot spam the UI.

---

## 8. Planned code layout and dependencies

```text
plan.md                       this plan
src/main.ts                   plugin init/unmount, controller, sidebar callbacks
src/ui/sidebar.ts             persistent sidebar DOM, state rendering, CSS
src/collab/invite.ts          generate/normalize/validate/mask invite codes
src/collab/smartFiles.ts      ignore/sensitive/binary/UTF-8/path rules + limits
src/collab/ySync.ts           sync step encoding, remote message handling, delta→CM changes
src/collab/binding.ts         CodeMirror 6 ↔ Y.Text binding
src/collab/session.ts         RoomSession: Y.Doc, y-indexeddb, Trystero transport, presence, sharing, errors
tests/selfcheck.ts            Node self-checks for pure logic + two-doc Yjs sync convergence
```

Dependencies already installed in `package.json` for implementation:

- Runtime: `yjs`, `y-protocols`, `y-indexeddb`, `trystero`, `@trystero-p2p/mqtt`,
  `@trystero-p2p/torrent` (plus existing `acode-plugin-types`, `html-tag-js`).
- Dev: `esbuild`, `typescript`, `jszip`.
- No CodeMirror packages are bundled; Acode's runtime modules are required instead.
- Trystero requires Node 22+ only for its own tooling; the bundled browser code runs in
  Android WebView. Build target stays `chrome90`, IIFE, minified.

Plugin metadata updates: unique id/name (`Live Share`), keywords, readme, changelog; keep
`minVersionCode` permissive and detect CM6 at runtime with a clear message.

---

## 9. Implementation order

| Step | Work | Exit check |
|---|---|---|
| 0 (done) | Inspect Acode docs/types, choose CM6 + Trystero + Yjs, install deps, write plan | This document; `tsc --noEmit` still passes |
| 1 | Pure modules: invite code, smart file rules, ySync helpers | `npm test` self-checks pass |
| 2 | Yjs sync adapter + RoomSession transport (Trystero modes, fallback, presence, errors) | Bundles cleanly; two-doc simulated sync passes; device smoke test with relays |
| 3 | Editor binding + active file mapping + file open (host real / guest virtual) | Two Acode devices edit same file; undo and selection behave |
| 4 | Sidebar UI (idle/room views, copy/share, responsive CSS) | Create/join visibly instant; works in narrow and wide sidebar |
| 5 | Smart sharing (open tabs + folder walker, summaries, save to device) | Filters skip `.env`/binary/large; host apply works with confirmation |
| 6 | Error/edge hardening + lifecycle cleanup + readme/changelog + build | `npm run build` produces `plugin.zip`; device tests pass |

---

## 10. Testing and verification

### Automated (Node, no device)

- Invite: format, normalization of messy paste, invalid input rejection, derived ids.
- Smart files: path traversal rejection, ignored dirs, sensitive names, binary extension,
  NUL/UTF-8 rejection, size limits, format helpers.
- Yjs sync: two docs with an in-memory transport; concurrent edits, offline edits then
  reconnect, late-joiner step 1/2, malformed payload handling.
- Delta conversion: retain/delete/insert sequences produce non-overlapping CM changes.
- `npm run typecheck` and `npm run build`; inspect bundle for expected size and no Node
  built-ins.

### Manual/device (real Android + Acode)

- Two phones (or phone + second Acode profile) same Wi-Fi and different networks:
  create/join, code copy/paste, presence, typing, multi-line paste, emoji, CRLF, Gboard/IME.
- Relay failure (airplane mode, blocked relays), wrong code, room full (>8), background
  for 30–60 s then resume, offline edits merge, peer leaves/rejoins.
- Share open tabs and a folder containing `node_modules`, `.env`, images, a large file, a
  binary renamed `.txt`; verify summary and exclusions.
- Host opens folder file, guest edits while host tab closed, host saves to device; errors
  for read-only folder files.
- Sidebar responsiveness on narrow phone, tablet, split-screen; light/dark themes; long file
  names and names with emoji.

---

## 11. Risks and open items

- **Device-only unknowns:** WebRTC data channels, Trystero relay WebSockets, and WebCrypto
  must be confirmed in Acode's Android WebView; no emulator substitute for real-device tests.
- **Public relay availability** can change; three-strategy fallback and Retry reduce impact.
- **NAT:** strict carrier networks may need TURN; hook exists (`turnConfig`) but free TURN
  credentials/limits are a later decision.
- **P2P permissions are advisory:** no server enforces read-only/kick/approval. Invite code is
  the access secret; keep rooms to trusted friends.
- **Editor binding edge cases** (IME composition, Acode's own file-load transactions,
  multi-pane) require device verification; current design uses length checks and full-replace
  fallback to avoid editor corruption.
- **No persistence if no device holds the doc:** cached docs live only on devices that joined;
  a brand-new guest cannot sync while every existing member is offline.
