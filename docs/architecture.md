# Architecture

Excalidraw on Azure Container Apps (ACA) with Entra ID sign-in, live
collaboration, and drawings stored in Azure Blob Storage. Everything scales
to zero; with optional prebuilt GHCR images (`-UsePrebuiltImages`), no
container registry is provisioned at all.

## Overview

```mermaid
flowchart TB
    user([Browser]) -->|"HTTPS draw.example.com (example)"| ing

    subgraph rg["Resource group rg-excalidraw (UK South)"]
      subgraph cae["Container Apps Environment (Consumption)"]
        ing[ACA ingress + free managed TLS cert]
        auth[Easy Auth sidecar - Entra ID]
        subgraph app["Container App ca-excalidraw (min 0 / max 1 replica)"]
          web["web :8080 - nginx<br/>Excalidraw SPA (kitsteam fork)<br/>routes /api/v2 + /socket.io"]
          backend["backend :3002 - Node 26<br/>Socket.IO collab relay<br/>+ storage API"]
        end
        ing --> auth --> web
        web -->|"localhost /api/v2, /socket.io"| backend
      end
      id[[User-assigned identity]]
      acr[(Container Registry Basic)]
      st[("Storage account (Blob)<br/>container: excalidraw<br/>versioning + soft delete")]
      la[(Log Analytics)]
    end

    backend -->|"Entra token (UAMI)<br/>Storage Blob Data Contributor"| st
    app -.->|"AcrPull (UAMI)"| acr
    app -.->|logs| la
    entra[[Microsoft Entra ID<br/>app registration]] -.->|OIDC| auth
    dns[[DNS provider<br/>CNAME draw, TXT asuid.draw]] -.-> ing
```

## Components

| Component | Implementation | Purpose |
|---|---|---|
| Ingress + TLS | ACA ingress, ACA-managed certificate | Your custom domain (example: `https://draw.example.com`) |
| Authentication | ACA built-in auth (Easy Auth) + single-tenant Entra app registration | Every path (SPA, websocket, API) requires sign-in; only assigned users allowed |
| `web` container | `web/Dockerfile`: [kitsteam/excalidraw](https://github.com/kitsteam/excalidraw) pinned commit, built with same-origin URLs, served by `nginx-unprivileged` (0.25 vCPU / 0.5 GiB) | Excalidraw editor + reverse proxy to `backend` |
| `backend` container | `backend/` (Node 26, `socket.io`, `@azure/storage-blob`, `@azure/identity`; 0.5 vCPU / 1 GiB) | Live-collab relay + storage API (scenes / rooms / files) on Blob |
| Storage | StorageV2 Standard LRS, shared-key access **disabled**, versioning, 30-day soft delete, lifecycle pruning of old versions, `CanNotDelete` lock | Durable drawing storage |
| Identity | User-assigned managed identity: `Storage Blob Data Contributor` on the **container only**, plus `AcrPull` on the registry when `deployRegistry = true` | No secrets for storage or registry |
| Registry | Optional ACR Basic (`deployRegistry = true`, admin user disabled) or public GHCR images (`deployRegistry = false`) | Built from this repo via `az acr build`, `-LocalDocker`, or `.github/workflows/release.yml` |
| Observability | Log Analytics (30-day retention) | Container logs (backend logs every API call) |

### Why the frontend is built from source

The upstream Excalidraw app stores collab data in Firebase. The kitsteam
fork swaps that for an HTTP storage backend, but its prebuilt image expects
separate `draw-backend.<domain>` / `draw-room.<domain>` hostnames. That
would mean three hostnames and three separate Easy Auth sessions, which
breaks cross-origin API calls. `web/Dockerfile` builds the fork with:

| Build var | Value | Effect (verified in built bundle) |
|---|---|---|
| `VITE_APP_HTTP_STORAGE_BACKEND_URL_PART_NAME` / `…WS_URL_PART_NAME` | empty | disables hostname rewriting |
| `VITE_APP_HTTP_STORAGE_BACKEND_URL`, `VITE_APP_BACKEND_V2_GET_URL`, `…POST_URL` | empty | storage URL = `/api/v2` (same origin) |
| `VITE_APP_WS_SERVER_URL` | `/` | Socket.IO connects to the current origin |
| `VITE_APP_STORAGE_BACKEND` | `http` | no Firebase |

The image is therefore **domain-agnostic**: it works on the default ACA
hostname and on your custom domain (`draw.example.com` in examples) alike.

It also makes three source changes. The build fails if any upstream line
they depend on changes:

- **Landing page:** the fork shows a German "kits" landing page (kits
  branding and terms of use) at `/`. The patch makes `/` open the editor
  directly.
- **No service worker:** `registerSW()` is removed and `/sw.js` is
  replaced by upstream's self-unregistering worker. Behind Easy Auth, a
  PWA worker could serve the cached app shell without a sign-in round
  trip, and could intercept `/.auth/login` and `/.auth/logout`. The cost
  is that the app has no offline mode.
- **My drawings:** the files under `web/cloud-drawings/excalidraw-app/`
  are copied into the source tree, and `app-integration.patch` (applied
  with `git apply`) mounts them in `App.tsx` and `AppMainMenu.tsx`.
  `components/CloudDrawings.tsx` is a thin public barrel/orchestrator over
  focused modules in `components/cloud-drawings/` (atoms, icons, helpers,
  `appendScene`, `useCloudAutosave`, `CloudDrawingsTrigger`,
  `ActiveDrawingBanner`, `DrawingRow`, `BackupImportPreview`,
  `FileDropActionDialog`, `versionHistoryHelpers`, `VersionPreviewCanvas`,
  `VersionHistoryView`, `TrashView`, `cloudLibraryAdapter`,
  `thumbnailCache`, `thumbnailGenerator`, `DrawingThumbnail`,
  `WorkspacesManager`, and `CloudDrawingsDialog`), plus zero-dependency
  ZIP export/import in `data/zipBackup.ts` and pure library sync/merge
  logic in `data/cloudLibrary.ts`, keeping `app-integration.patch`
  minimal. See [My drawings](#my-drawings-per-user-cloud-library).

### Why one backend process for collab + storage

`excalidraw-room` is about 150 lines of Socket.IO relay, and its published
image is stale (Node 12 base). Rather than build and run a third container,
`backend/src/collab.js` is a protocol-compatible port (MIT). It adds one
hardening check: a socket must have joined a room before it can broadcast
to it.

### Single container app, single replica

- Both containers share localhost and **one hostname**, so the Easy Auth
  host-only cookie covers everything and no Front Door is needed.
- `maxReplicas: 1` is **mandatory**: Socket.IO room membership is held in
  memory. Scaling out would need a shared adapter (e.g. Redis) plus session
  affinity.
- `minReplicas: 0` means no compute cost while idle, with a cold start of
  about 5–15 s on the first request.

## Data model (Blob container `excalidraw`)

| Blob | Written by | Notes |
|---|---|---|
| `scenes/<16-digit id>` | Share → **Export to link** | Created with `If-None-Match: *` (never overwritten) |
| `rooms/<roomId>` | Live collaboration (periodic PUT) | Last write wins; 4-byte scene version + IV + ciphertext |
| `files/<rooms\|shareLinks>/<id>/<fileId>` | Images in rooms / share links | ≤ ~3 MiB each (client limit) |
| `files/<fileId>` | Legacy flat image path | Read fallback for rooms |
| `users/<oid>/drawings/<id>` | **My drawings** (create, autosave, rename, delete) | Plain `.excalidraw` JSON (embedded images included); name in blob metadata; updates use `If-Match` |
| `users/<oid>/workspaces.json` | **Workspaces** (create, rename, delete, move drawings) | One small JSON index per user: the workspaces plus a drawing → workspace map. Written with `If-Match` / `If-None-Match: *`; missing means "everything is in Personal" |
| `users/<oid>/library.json` | **Shape library** (`useHandleLibrary` via `CloudLibraryAdapter`) | Plain Excalidraw `.excalidrawlib` v2 JSON (`libraryItems` array, ≤5,000 items, ≤10 MiB); written with `If-Match` / `If-None-Match: *`; missing means empty |
| `users/<oid>/thumbnails/<id>` | **My drawings** (best-effort async upload after save/create/copy) | Optional PNG/WebP raster preview (≤256 KiB, magic-byte + dimension validated, never raw SVG or inlined in list JSON); served with `ETag`, `If-None-Match` → `304`, `nosniff`, and sandbox CSP |

Share-link, room and file payloads are **encrypted in the browser**. The
key is only in the URL fragment (`#json=<id>,<key>` / `#room=<id>,<key>`)
and never reaches the server. **My drawings are not end-to-end
encrypted.** They are protected by Entra sign-in, per-user scoping and
Azure Storage encryption at rest (see below). IDs are validated against
`[A-Za-z0-9_-]{1,128}` before being used as blob names, which prevents
path traversal.

Resource bounds (backend env vars):

| Setting | Default | Purpose |
|---|---|---|
| `SCENE_LIMIT_BYTES` | 20 MiB | Max scene / room body (returns the JSON 413 the frontend expects) |
| `FILE_LIMIT_BYTES` | 5 MiB | Max image body (the frontend caps images at ~4 MiB) |
| `DRAWING_LIMIT_BYTES` | 32 MiB | Max My drawings body (images are embedded, so larger than a scene) |
| `LIBRARY_LIMIT_BYTES` | 10 MiB | Max per-user shape library body (`library.json`, ≤5,000 items) |
| `THUMBNAIL_LIMIT_BYTES` | 256 KiB | Max per-drawing raster thumbnail body (PNG/WebP, ≤4096×4096 px) |
| `UPLOAD_BUDGET_BYTES` | 128 MiB in Azure | Total request bytes buffered at once; beyond that → `503 Retry-After` |
| `WS_MAX_MESSAGE_BYTES` | 5 MiB | Max Socket.IO message |
| room IDs / rooms per socket | ≤128 chars / ≤16 | Bounds relay memory |

Downloads are streamed from Blob to the client without buffering, and
nginx's own body limit (64 MiB) sits above the backend's limits.

Retention: data is kept indefinitely. Overwritten or deleted blobs remain
recoverable for 30 days (versioning and soft delete), and older versions
are pruned by the lifecycle policy.

### My drawings (per-user cloud library)

Upstream Excalidraw only autosaves to the browser. **My drawings** adds a
named, per-user library on the server. Open it from the cloud button at the
top right, or from **Menu → My drawings**.

- **Save to My drawings** creates a drawing from the current canvas. From
  then on the canvas is *linked* to it, and changes **autosave** about 2 s
  after you stop editing (at most every 10 s while you keep editing). Saves
  are also flushed when the tab is hidden or unloaded (using
  `fetch(..., { keepalive: true })` for scenes up to 56 KiB, with a
  `localStorage` pending marker + payload hash check on startup so a
  landed keepalive save adopts its new ETag cleanly instead of causing a
  false `412` conflict). The top-right button shows `Saving…`, `Saved`,
  `Not saved` (retries automatically) or `Conflict`, and **Menu → My
  drawings** surfaces the same status for mobile viewports where the
  top-right button is hidden.
- **Account & sign-out:** the My drawings dialog header and main menu
  display the signed-in user's name from `GET /api/v2/me` (gracefully
  falling back to `Signed in` if unavailable or empty). Clicking **Sign
  out** flushes pending autosave edits (or prompts if edits cannot be
  saved or the canvas is unlinked), resets the in-memory canvas and title,
  and clears `excalidraw`, `excalidraw-state`,
  `excalidraw-azure-active-drawing`, `excalidraw-azure-pending-keepalive`,
  `excalidraw-azure-library-sync`, `excalidraw-azure-library-rev`, and
  legacy `excalidraw-library` from `localStorage` plus the local IndexedDB
  shape library so a subsequent user on a shared browser does not inherit
  the previous user's drawing or shapes (while keeping the signed-out
  user's cloud library intact on the server), then navigates to
  `/.auth/logout?post_logout_redirect_uri=/`. (Any cached image blobs in
  IndexedDB become unreferenced once the scene is cleared.)
- **Open** loads a saved drawing into the canvas, in any browser where the
  same user signs in. The link survives reloads.
- **Conflicts:** every save sends the ETag this tab last saw in
  `If-Match` (each tab keeps its own). If the drawing was changed elsewhere
  (another browser or tab), the save gets `412` and autosave pauses. The dialog then offers *Keep my version*,
  *Load saved version* or *Save mine as a copy*. No silent overwrites.
- Opening a share link or joining a collaboration room, loading a file,
  **New blank drawing** or *Stop saving to this drawing* unlink the canvas
  so nothing is saved to the wrong drawing. Pending edits are saved first;
  if they can't be saved, you're asked before they're replaced (or told,
  for links). An empty canvas is never saved.
- Network and server errors retry every 15 s; only an expired sign-in
  stops autosave.
- **Rename / Duplicate / History / Delete** from the list. Renaming is
  inline (blur or `Enter` saves, `Esc` cancels without closing the
  dialog). **Duplicate** copies the drawing server-side
  (`POST /api/v2/me/drawings/<id>/duplicate`) into the same workspace as
  `<name> (copy)` without disturbing the open canvas. **History** opens
  an in-dialog split view backed by Azure Blob Versioning (up to the 50
  newest versions) with autosave-burst grouping (5-minute window, split
  by calendar day), a strictly read-only `exportToCanvas` snapshot
  preview, **Open as new copy**, **Restore this version** (creates a new
  current version preserving history and the current name, respects
  `If-Match`, flushes pending edits, and reloads the active canvas), and
  a retention-window footer. **Recently deleted** (Trash) lazily lists
  recoverable deleted drawings under `users/<oid>/drawings/` and restores
  them into **Personal** (clearing stale/deleting workspace assignments
  so a workspace delete retry cannot re-delete them). Both previous
  versions and deleted drawings are kept for at least 30 days in Azure
  Blob Storage (versioning + soft delete).
- **Search, sort & storage summary:** filter drawings and workspaces
  client-side (auto-expanding matching groups and pruning hidden bulk
  selections), sort by **Last modified** or **Name (A–Z)**, and view total
  drawing count and library byte size directly in the dialog.
- **ZIP backup export & round-trip import:** **Export all (.zip)** builds
  a zero-dependency Store PKZIP archive in the browser (concurrency 3) with
  a `manifest.json` and folders per workspace (`Personal/` and sanitized
  workspace names). **Import (.zip / .excalidraw)** supports Store and
  Deflate-raw archives with streaming ZIP-bomb caps (128 MiB archive, 500
  entries, 32 MiB per entry, 256 MiB total), CRC-32 checks, path-traversal
  and UTF-8 validation, a pre-import preview (workspaces to create, name
  collisions imported as copies, skipped entries, and warnings for deleting
  or capped workspaces), and partial-failure resilience.
- **Drop / Open Append vs Replace:** dropping or opening a `.excalidraw`
  file onto a non-empty canvas prompts **Append to canvas** (remapping all
  element IDs, group IDs, bindings, colliding file IDs, and fractional
  indices beside existing elements while preserving the active link) or
  **Replace canvas** (saving pending edits first when linked).
- **Cloud-synced shape libraries:** `CloudLibraryAdapter` replaces
  upstream `LibraryIndexedDBAdapter` in `useHandleLibrary` and removes
  upstream `syncData`'s direct IDB overwrite so library sync has single
  ownership. On load it verifies the signed-in user (wiping foreign local
  IDB/legacy `excalidraw-library` data on shared browsers), reconciles any
  `keepalive` unload flush via payload hash, merges first-sync libraries
  by ID and origin-normalized content equivalence, and treats the server as
  authoritative when clean (so remote deletions never resurrect). Local
  edits persist to IDB immediately, track delta IDs + monotonic `seq`,
  serialize cross-tab flushes with Web Locks (`navigator.locks`), resolve
  `412` conflicts transparently by merging remote + local deltas (keeping
  both tabs' additions and respecting explicit deletions), and trigger
  immediate flushes for `#addLibrary=` URL imports. On sign-out, a
  terminal guard wipes local IDB/metadata without overwriting the server.
- **Cloud-synced editor preferences:** `useCloudPreferences` syncs
  `themeMode` (`"light" | "dark" | "system"` using upstream
  `useHandleAppTheme()` and `prefers-color-scheme`), `gridModeEnabled`,
  `gridSize`, `gridStep`, and `defaultElementStyles` (`currentItem*`) to
  `users/<oid>/preferences.json` (≤8 KiB `META_LIMIT`, strict backend
  allowlist). Startup waits for Excalidraw's async `initializeScene()` to
  finish before applying cloud preferences or tracking local diffs;
  loaded drawings keep their own `gridSize`/`gridStep` and programmatic
  loads/resets never overwrite cloud preferences. Pending edits persist
  locally in `excalidraw-azure-preferences-sync`, serialize via Web Locks
  (`navigator.locks`), merge per-field on `412`, flush with `keepalive`
  on hide/unload, sync sibling tabs via `storage` revision events, and
  reset cleanly on sign-out or shared-browser account switches (without
  calling `setAppTheme()` during sign-out so `useLayoutEffect` cannot
  re-write `excalidraw-theme`).
- **Thumbnails & List/Grid view:** After non-keepalive saves, creates,
  active version restores, and "Open as copy", `ThumbnailUploadScheduler`
  yields a macrotask and asynchronously renders a ≤320 px WebP/PNG
  preview (`exportEmbedScene: false`, `exportScale: 1`, `"transparent"`
  mapped to `#ffffff` for dark-mode legibility) via `exportToBlob` and
  uploads it best-effort to `PUT /api/v2/me/drawings/<id>/thumbnail`
  (throttled to 10 s per drawing; never blocks or fails autosave; never
  runs on unload/keepalive or sign-out). My drawings loads previews lazily
  with a shared `IntersectionObserver` scoped strictly to the scrollable
  list (`rootMargin: 120px 0px`), backed by a bounded ref-counted LRU
  cache (`maxEntries = 100`, `maxConcurrent = 6`, 60 s TTL on `404`,
  transient errors never cached, `cache: "no-store"` with manual
  `If-None-Match` for deterministic `304` URL reuse and `"no-cache"` on
  initial uncached fetches, and `AbortSignal`
  cancellation before delete/restore/sign-out). A compact **List / Grid**
  toggle persists in `localStorage`. Drawings without a thumbnail show a
  placeholder icon; duplicates copy and deletes/restores remove
  thumbnails best-effort. (A rare concurrent `DELETE` racing an in-flight
  `PUT /thumbnail` could leave a single unreferenced user-scoped blob;
  accepted to avoid an extra round-trip per request.)

**Workspaces.** Drawings can be grouped into personal, flat workspaces
(at most 50 per user). The list shows one collapsible group per workspace:
**Personal** (drawings in no workspace) first, then workspaces ordered by
their most recently updated drawing. Empty workspaces are hidden from the
list but appear in **Manage workspaces**, in the *Move to…* menus and as
drop targets while dragging. Drawings move via the row's *Move to…* menu,
drag and drop onto a group, or a bulk selection. **New drawing here**
creates a blank drawing directly in a workspace, and the save field has a
workspace picker. The top-right button shows `Workspace / Drawing`.

- Assignments live in `workspaces.json`, **not** in drawing metadata.
  Azure's Set Blob Metadata changes a blob's ETag and `Last-Modified`, so a
  metadata-based move would look like a conflicting edit to every other tab
  and reorder the list. A move only rewrites the index, so a drawing's
  content, name, ID and ETag stay unchanged and autosave continues.
- Index writes are serialised per user in the (single-replica) backend and
  guarded by ETag compare-and-swap with retries (`503` if contention
  persists).
- Deleting a non-empty workspace needs a choice: `unassign` moves its
  drawings to Personal in one atomic write; `delete` first marks the
  workspace `deleteMode: "delete"` (which freezes its membership), then
  deletes the drawings, then removes it. If that fails partway, retrying the
  same delete finishes the job.
- Creating a drawing in a workspace writes the drawing, then assigns it. If
  the assignment fails, the new drawing is deleted again. (A process crash
  between those steps can leave it in Personal; accepted.)
- Names are trimmed, 1–120 characters, unique per user ignoring case, and
  "Personal" is reserved. Other tabs pick up workspace changes through a
  localStorage revision key; nothing else about workspaces is stored in the
  browser, and collapse state is not remembered.

**Identity.** The user is taken from the `X-MS-CLIENT-PRINCIPAL-ID`
header (the Entra object ID) that Easy Auth injects after sign-in. Easy
Auth strips any client-supplied `X-MS-CLIENT-PRINCIPAL-*` headers, so they
can't be spoofed through ingress. The backend is reachable only through
the `web` container on localhost. Requests without the header get `401`.
For local development only, `DEV_USER_ID` supplies a fixed user (the
backend logs a warning); **never set it in Azure**.

**API** (all under `/api/v2`, scoped to the signed-in user):

| Method & path | Purpose |
|---|---|
| `GET /me` | Current user (`id`, `name`) |
| `GET /me/library` | Per-user shape library JSON + `ETag`, `X-Library-Updated-At` (`404` `"Library not found"` when empty) |
| `PUT /me/library` | Validate (`libraryItems` array, ≤5,000 items) & save under `LIBRARY_LIMIT_BYTES` / `UploadBudget`; supports `If-Match` / `If-None-Match: *` → `412` on conflict |
| `GET /me/preferences` | Per-user editor preferences JSON + `ETag`, `X-Preferences-Updated-At` (`404` `"Preferences not found"` when unset) |
| `PUT /me/preferences` | Strict allowlist validation (`version`, `themeMode`, `gridModeEnabled`, `gridSize`, `gridStep`, `defaultElementStyles`) under `META_LIMIT` (8 KiB) / `UploadBudget`; supports `If-Match` / `If-None-Match: *` → `412` on conflict |
| `GET /me/drawings` | List (`id`, `name`, `updatedAt`, `size`, `workspaceId`), newest first |
| `POST /me/drawings?name=[&workspaceId=]` | Create from a scene JSON body → `201` + `ETag`; unknown workspace → `404` |
| `GET /me/drawings/<id>` | Scene JSON + `ETag`, `X-Drawing-Name` |
| `PUT /me/drawings/<id>[?name=]` | Save; `If-Match` → `412` on conflict, `404` if deleted |
| `GET /me/drawings/<id>/thumbnail` | Optional PNG/WebP preview + `ETag`, `Cache-Control: private, max-age=300`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`; `If-None-Match` → `304`; `404` when absent |
| `PUT /me/drawings/<id>/thumbnail` | Validate `Content-Type`, parent existence (`404`), magic bytes/dimensions (PNG/WebP → `400`), `THUMBNAIL_LIMIT_BYTES` (`413`), and `UploadBudget` (`503`) → `200` + `ETag` |
| `POST /me/drawings/<id>/duplicate` | Server-side copy into the same workspace as `<name> (copy)` → `201` + `ETag`; `409` if workspace is being deleted |
| `GET /me/drawings/<id>/versions` | Latest ≤50 non-deleted versions (`versionId`, `isCurrentVersion`, `updatedAt`, `size`, `name`), newest first |
| `GET /me/drawings/<id>/versions/<versionId>` | Read specific snapshot JSON (`X-Drawing-Name`, `X-Drawing-Version-Id`, `ETag`); strict RFC3339 calendar validation → `400`; missing → `404` |
| `POST /me/drawings/<id>/versions/<versionId>/restore` | Promote snapshot to a new current version (keeps current name & history); respects `If-Match` → `412`; enforces `UploadBudget` (`503`) and size limit (`413`) |
| `GET /me/trash` | List recoverable deleted drawings (`id`, `name`, `updatedAt`, `deletedAt` nullable, `size`), newest first |
| `POST /me/trash/<id>/restore` | Restore deleted drawing (`200` + `ETag`, `409` if already active, `404` if missing); clears stale/deleting workspace assignments to Personal |
| `PATCH /me/drawings/<id>` | Rename (`{"name": "…"}`); optional `If-Match`. A `workspaceId` field → `400` |
| `DELETE /me/drawings/<id>` | Delete → `204` |
| `PUT /me/drawings/<id>/workspace` | Move one drawing (`{"workspaceId": "…" \| null}`); ETag unchanged |
| `POST /me/drawing-moves` | Bulk move (`{"ids": [≤50], "workspaceId": "…" \| null}`) → `{moved, failed[]}` |
| `GET /me/workspaces` | All workspaces (`id`, `name`, `createdAt`, `deleteMode`) |
| `POST /me/workspaces` | Create (`{"name": "…"}`) → `201`; invalid or reserved name → `400`; duplicate or over 50 → `409` |
| `PATCH /me/workspaces/<id>` | Rename (same rules) |
| `DELETE /me/workspaces/<id>[?drawings=delete\|unassign]` | Delete → `204`; non-empty without `drawings` → `409` with `drawingCount`; unknown → `404` |

Bodies must be Excalidraw scene JSON with an `elements` array. Names are
normalised (control characters stripped, max 120 characters).

**Cost.** Each autosave writes a new blob version. Versions are pruned by
the lifecycle rule after 30 days, so storage stays small for personal use.

> Scope: drawings that are **not** in My drawings still autosave only in
> the browser (upstream behaviour). Share links and collaboration rooms
> are stored server-side and end-to-end encrypted, as before.

## Health & startup

- On start the backend checks Blob access, retrying with exponential
  backoff (for example while RBAC propagates after a fresh deploy). It only
  opens its port once storage works.
- **Probes:**
  - Backend startup and readiness probes call `/api/v2/health`, which
    checks Blob access with the managed identity.
  - Backend liveness probe calls `/healthz`.
  - The web container has a liveness probe on `/`.
- **Post-deploy gate:** `2-deploy-infra.ps1` wakes the app and waits for
  the revision to report `Healthy`. It also checks that both `/` and
  `/api/v2/health` are answered by Easy Auth, not the app: either a
  302/401/403, or the login interstitial. With
  `preserveUrlFragmentsForLogins`, browser-like clients get a 200 HTML
  page that saves the `#fragment` and redirects to Entra. If the revision
  isn't healthy, or content is served without a session, the script exits
  non-zero.

## Request flows

**Sign-in.** Unauthenticated request → Easy Auth 302 → Entra → callback
`/.auth/login/aad/callback` → session cookie. `preserveUrlFragmentsForLogins`
keeps `#room=…`/`#json=…` across the redirect.

**Share link.** Browser compresses and encrypts the scene → `POST /api/v2/scenes/`
→ blob `scenes/<id>` → link `…/#json=<id>,<key>`. Opening it: `GET /api/v2/scenes/<id>`.

**Live collaboration.** `wss://…/socket.io/` → `join-room` → encrypted
deltas relayed via `server-broadcast` → `client-broadcast`. Clients
periodically `GET`/`PUT /api/v2/rooms/<id>` (reconciling versions), so a
room survives everyone leaving and the app scaling to zero.

## Identity & access

- App registration: single-tenant (`AzureADMyOrg`) in the tenant that owns
  the subscription; ID-token issuance on; redirect URIs: the default
  `https://<app>.<env>.<region>.azurecontainerapps.io/.auth/login/aad/callback`
  (added by script 2) and optionally
  `https://draw.example.com/.auth/login/aad/callback` (when `-CustomDomain`
  is set).
- Enterprise app: **assignment required**. Only the deploying user plus any
  `-AdditionalUsers` (or security-enabled `-AdditionalGroups`, which requires
  Entra ID P1/P2; Entra does not support nested groups for Enterprise App
  assignment) can sign in; others need to be invited as guests first.
- Client secret: 1 year; rotate with
  `./1-register-entra-app.ps1 -SubscriptionId $subscriptionId -CustomDomain $customDomain -RotateSecret`
  then `2-deploy-infra.ps1 -SkipBuild`.
- Workload identity: one user-assigned identity for Blob access (and ACR
  pull when `deployRegistry = true`; `AcrPull` lives in conditional module
  `infra/modules/acrPullRole.bicep` with a stable role-assignment GUID).
  Created and granted roles **before** the app exists, so the first revision
  can start.

## Security summary

| Area | Control | Residual risk |
|---|---|---|
| User access | Easy Auth on all paths; assignment-required app | — |
| Browser & HTTP hardening | nginx sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy` across static, API, and Socket.IO locations; backend validates `Content-Length` as a non-negative safe integer before acquiring upload budget | Full `script-src` / `style-src` CSP not yet enforced (tracked separately) |
| Data confidentiality | Client-side E2E encryption for share links and rooms; storage encryption at rest; HTTPS only | An authorised user with a link can read that drawing (by design) |
| My drawings | Scoped to the Easy Auth user ID (`users/<oid>/`); no cross-user access | Stored as plain JSON (not E2E encrypted): readable by anyone with data-plane access to the storage account |
| Storage access | Entra RBAC only (shared keys and SAS disabled), role scoped to one container | Public endpoint (no VNet), but unusable without an Entra token for an authorised principal |
| Data loss | Versioning, 30-day soft delete (blobs and container), `CanNotDelete` lock | LRS (single region) |
| Abuse by authorised users | Per-route body limits, global upload budget (503), Socket.IO message/room limits, single replica | No per-user quotas or rate limits (personal/small-team scope); consider storage alerts |
| Supply chain | Frontend and room relay built from pinned commit / lockfiles (`backend` and `e2e`); base images (`node:26-bookworm`, `node:26-alpine`, `nginx/nginx-unprivileged:1.30-alpine`) pinned by multi-arch `@sha256:` digest; GitHub Actions pinned by full commit SHA; Dependabot + weekly `kitsteam/excalidraw` drift check enabled | Upstream Excalidraw updates require manual patch review |
| Secrets | None by default (Easy Auth uses passwordless MI-as-FIC via `override-use-mi-fic-assertion-client-id`); optional legacy `-UseClientSecret` stored as ACA secret | Verify incognito browser login after FIC migration before deleting legacy secrets |

## Cost (light personal use, UK South, USD)

| Resource | ~Monthly |
|---|---|
| Container Apps (0.75 vCPU / 1.5 GiB while active; scale to zero; monthly free grant) | $0–5 |
| Container Registry Basic (omitted in `-UsePrebuiltImages` zero-ACR mode) | $0 (GHCR) or ~$5 (ACR) |
| Blob Storage (LRS Hot, MBs of data, versions) | < $0.50 |
| Log Analytics | ~$0–2 |
| Managed cert, ingress, Entra | free |
| **Total** | **~$0–5 (GHCR) / ~$5–12 (ACR)** |

Using prebuilt GHCR images skips ACR provisioning (`deployRegistry = false`)
and cuts ~$5/month.

## Deployment pipeline

```
1-register-entra-app.ps1   Entra app (+ assignment), passwordless FIC mode -> scripts/entra-app.local.json
2-deploy-infra.ps1
   [1/3] infra/main.bicep   RG, LA, ACA env, ACR, Storage, UAMI + roles (outputs identityPrincipalId)
         FIC reconcile      idempotently create/update Entra FIC for UAMI principalId
   [2/3] az acr build       backend/ and web/ -> crexcalidraw<sfx>.azurecr.io/*:<utc>-<sha>
   [3/3] infra/app.bicep    Container App + authConfig (MI-as-FIC sentinel, new revision)
3-configure-custom-domain.ps1   verify DNS -> hostname add -> request managed cert
                                -> wait until issued -> bind --certificate (SNI) -> TLS check
```

Supply your subscription explicitly to script 1 and `deploy-all.ps1` on every
run; `-CustomDomain` is optional (omit it to deploy on the default
`*.azurecontainerapps.io` hostname, or pass it later to upgrade). Script 2
restores saved state for reruns; fresh deployments (including
`-NewDeployment`) require `-SubscriptionId`. See the
[README deployment examples](../README.md#deploy).

## Future work

- My drawings: an option to encrypt drawings with a user-held key.
- Automated Azure deployment from GitHub Actions via OIDC (optional).
