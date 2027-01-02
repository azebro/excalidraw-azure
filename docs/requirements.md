# Requirements

## Context

Self-hosted [Excalidraw](https://github.com/excalidraw/excalidraw) whiteboard
for personal / small-team use, hosted on Azure under a subscription you select.
The values below are examples, not a record of an existing deployment.

| Item | Value |
|---|---|
| Azure subscription | `<subscription-id>` (select explicitly) |
| Deploying identity | `<deploying-account>` with the required subscription and tenant permissions |
| Public URL | `https://draw.example.com` (replace with your custom domain) |
| DNS provider | Your provider (example zone `example.com`) |
| Preferred region | UK South |

## Functional requirements

| ID | Requirement | Notes |
|---|---|---|
| FR-1 | Users can draw in Excalidraw in the browser | Standard Excalidraw editor |
| FR-2 | Users must sign in with Microsoft Entra ID before accessing anything | Applies to the app, collaboration and storage API |
| FR-3 | Drawings are stored online (server-side), not only in browser local storage | Shareable links + collaboration rooms persisted to Azure |
| FR-4 | Real-time collaboration between signed-in users | Excalidraw "Live collaboration" via the room server |
| FR-5 | Images embedded in drawings persist with the drawing | Stored via the storage backend `files` namespace |
| FR-6 | Optionally served on a custom domain over HTTPS (example: `draw.example.com`) | Default `*.azurecontainerapps.io` hostname works out of the box; custom domain uses free ACA-managed cert and can be added later |
| FR-7 | Users can group their My drawings into personal workspaces | Flat, private to the user, at most 50; a drawing is in zero or one workspace. Drawings without one show under a virtual **Personal** group (no migration). Create, rename and delete workspaces (deleting asks whether to delete or keep the drawings); move drawings by menu, drag and drop or bulk selection; "New drawing here"; the editor shows `Workspace / Drawing` |
| FR-8 | Users can browse, preview, and restore previous versions and recently deleted drawings in-app | Backed by Azure Blob versioning and 30-day soft delete (no separate database). Latest 50 versions with autosave-burst grouping, read-only visual preview, non-destructive restore (`If-Match` protected), open as copy, and lazy Trash restore into Personal |
| FR-9 | Users' custom Excalidraw shape libraries sync across devices | Stored per user at `users/<oid>/library.json` (≤10 MiB, ≤5,000 items) with `If-Match` / `If-None-Match: *` conflict merging, `#addLibrary=` URL import sync, cross-tab Web Locks, shared-browser user-switch isolation, and sign-out local wipe |
| FR-10 | Users can recognize drawings visually with lazy raster thumbnails and a List / Grid toggle in My drawings | Optional PNG/WebP blobs at `users/<oid>/thumbnails/<drawingId>` (≤256 KiB, magic-byte validated, never inlined in list JSON), `ETag` + `If-None-Match` → `304`, `IntersectionObserver` lazy fetch with bounded ref-counted LRU cache, best-effort async upload/copy/cleanup, and placeholder fallback |
| FR-11 | Users' editor preferences sync across browsers and tabs | Per-user `users/<oid>/preferences.json` (≤8 KiB `META_LIMIT`, strict allowlist: `themeMode` light/dark/system, `gridModeEnabled`, `gridSize`, `gridStep`, `defaultElementStyles`) with `If-Match` / `If-None-Match: *` per-field merge, startup `isLoading` gate, active-drawing grid preservation, cross-tab sync, shared-browser account-switch isolation, and sign-out local wipe |

## Non-functional requirements

| ID | Requirement | Target |
|---|---|---|
| NFR-1 | Hosting platform | Azure Container Apps (ACA) |
| NFR-2 | Compute and data scale to zero when idle | `minReplicas: 0`; Blob Storage (pay per GB/op) |
| NFR-3 | Low monthly cost | Target ≤ ~$10/mo at light usage; no Azure Front Door, no database server |
| NFR-4 | Durability | Saved drawings must survive restarts / scale-to-zero / redeploys |
| NFR-5 | Security | All endpoints behind Entra ID; TLS only; passwordless Easy Auth (MI-as-FIC) by default with zero rotating secrets; secrets (if using legacy `-UseClientSecret`) never committed to git |
| NFR-6 | Repeatable deployment | Infrastructure as code (Bicep) + scripted steps |
| NFR-7 | Cold-start tolerance | A ~10–30 s first-request delay after idle is acceptable |
| NFR-8 | Operability | Logs in Log Analytics; simple, documented redeploy / rollback |

## Constraints & assumptions

- **Subscription and tenant selection.** Choose the subscription and its
  Entra tenant explicitly. A personal Microsoft account can own a
  subscription whose tenant is a "Default Directory" in which that
  account is a member/owner. App registration and who-can-sign-in depend on that
  tenant (see [architecture.md](architecture.md#identity--access)).
- **Images are built from this repo (or pulled from GHCR).** The maintained
  Firebase-free frontend (kitsteam fork) must be rebuilt for a single hostname,
  and the backend is custom. Images can be built into a Basic ACR via
  `az acr build` / `-LocalDocker`, or deployed without an ACR via
  `-UsePrebuiltImages -ImageTag <tag>` from GitHub Container Registry
  (published by `.github/workflows/release.yml` with provenance attestations).
- **Excalidraw upstream has no official persistence backend.** Persistence
  is provided by `backend/` on Azure Blob Storage (see
  [data-storage-options.md](data-storage-options.md)).
- **End-to-end encryption.** Excalidraw encrypts shared scenes and collab
  traffic client-side; the encryption key lives in the URL fragment (`#key=`)
  and is never sent to the server. The server stores ciphertext only.
- **My drawings (added later).** Each signed-in user has a cloud library
  of named drawings that autosave while open, keyed by their Entra object
  ID. These are protected by sign-in and Azure encryption at rest, not
  end-to-end encryption.

## Out of scope (phase 1)
- WAF / CDN / Azure Front Door
- Multi-region or zone-redundant deployment
- Excalidraw+ features, AI features
