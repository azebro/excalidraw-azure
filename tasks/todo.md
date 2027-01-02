# Task Tracker: `excalidraw-azure` Roadmap

Plan: [tasks/plan.md](plan.md) · Kanban: [Excalidraw on Azure (Project #20)](https://github.com/users/azebro/projects/20)

---

## Wave 0 (P0): Release Hygiene & Dependency Triage

### Slice 0.1 — Cut `v1.1.0` GHCR Release
**Description:** Tag accepted `main` (`ccc0a90`) as `v1.1.0` and publish signed GHCR container images matching the accepted production release.
**Acceptance criteria:**
- [x] Annotated tag `v1.1.0` pushed; GitHub Release created covering PRs `#17`, `#18`, `#22`–`#25`.
- [x] `release.yml` workflow succeeds and publishes `ghcr.io/azebro/excalidraw-{web,backend}:v1.1.0` + `sha-...`.
**Verification:** `gh run list --workflow release.yml --limit 3` shows success.
**Dependencies:** None. **Files likely touched:** None (git tag + GitHub Release). **Scope:** XS.

### Slice 0.2 — Upgrade to Node 26 (`#14`, `#15`) & Remediate Dependabot Alerts (`#1`, `#2`)
**Description:** Move `backend/Dockerfile` (`node:26-alpine`), `web/Dockerfile` (`node:26-bookworm` + pinned `yarn@1.22.22`), `.github/workflows/ci.yml` (`node-version: 26`), `docs/architecture.md`, and `CONTRIBUTING.md` to Node 26; scope transitive `azurite` dev dependency overrides (`uuid: ^11.1.1`, `@opentelemetry/instrumentation-http: ^0.222.0`) under `"azurite"` in `backend/package.json`.
**Acceptance criteria:**
- [x] Backend, web, and CI all build and pass tests on Node 26.
- [x] `npm --prefix backend ls uuid @opentelemetry/instrumentation-http` resolves patched versions without adding production deps.
- [x] `backend/package-lock.json` contains only `https://registry.npmjs.org/` URLs and zero `sha1-` integrity hashes.
- [x] Independent code review recorded as Round 17 in `docs/design-review.md`.
- [x] PRs `#14` and `#15` superseded/closed and Dependabot alerts `#1`/`#2` cleared on `main` (re-check pending rescan).
**Verification:** `npm --prefix backend ci && npm --prefix backend test`, `npm --prefix backend audit --audit-level=moderate`, lockfile `registry.npmjs.org`/`sha512-` check, `node backend/test/azurite.integration.mjs`, `docker build backend`, `docker build --target build web`, `yarn test:typecheck`, Vitest, `nginx -t`, and green GitHub Actions CI.
**Dependencies:** None. **Files likely touched:** `backend/Dockerfile`, `web/Dockerfile`, `.github/workflows/ci.yml`, `backend/package.json`, `backend/package-lock.json`, `docs/architecture.md`, `CONTRIBUTING.md`, `docs/design-review.md`. **Scope:** S (5–8 files).

### Checkpoint 0: Wave 0 Complete
- [x] `v1.1.0` published on GHCR
- [x] Node 26 + dev alert overrides merged on `main` with green CI
- [x] GitHub Project #20 synced (`#1`–`#9` Done; `#10`/`#19`/`#20`/`#21` Ready; `#11` Backlog)
- [x] Round 17 review recorded in `docs/design-review.md`

---

## Wave 1 (P1): Passwordless Auth (`#10`) & Cloud Preferences (`#21`)

### Slice 1.1 — `#10` Spike & Decision Gate: Verify ACA Easy Auth FIC Schema
**Description:** Confirm official Microsoft Learn / ARM schema for `Microsoft.App/containerApps/authConfigs@2025-07-01` Federated Identity Credentials (`registration` fields, `issuer`, `subject` = UAMI `principalId`, `audiences` = `api://AzureADTokenExchange`, compatibility with `preserveUrlFragmentsForLogins: true` and single-tenant apps).
**Acceptance criteria:**
- [x] Official ARM/Bicep schema verified against Azure docs and `az bicep build`.
- [x] Independent Decision Review recorded in `docs/design-review.md` covering migration from existing secret-based `<container-app>` and rollback safety.
**Verification:** `az bicep build` on prototype schema; review recorded.
**Dependencies:** Checkpoint 0. **Files likely touched:** `docs/design-review.md`. **Scope:** XS.

### Slice 1.2 — `#10` Implementation: FIC Bicep + Scripts + Zero-Downtime Migration
> **Status:** code merged (`#27`) and independent code review + re-review fixes merged (`#28`, `2271236`); live production Container App migration and fresh incognito sign-in test remain pending explicit user go-ahead.
**Description:** Remove client secret requirement from `infra/app.bicep`, `scripts/1-register-entra-app.ps1`, and `scripts/2-deploy-infra.ps1` by idempotently configuring the FIC on the Entra app after Stage 1 creates the UAMI, with a clean migration path for existing deployments (including approved live migration on the production Container App).
**Acceptance criteria:**
- [ ] Fresh deployment creates zero Entra client secrets and stores zero secrets in `app.bicep` / `entra-app.local.json`.
- [ ] Existing secret-based deployments migrate cleanly without losing drawings or custom domain binding, printing instructions to delete the old secret.
- [ ] Script tests, Bicep build, docs, and Independent Code Review pass; live production app verified (sign-in, `#room=`/`#json=` fragments, API, WebSocket).
**Verification:** `az bicep build --file infra/main.bicep && az bicep build --file infra/app.bicep`, CI Bicep/Scripts job, `npm --prefix backend test`, live smoke check.
**Dependencies:** Slice 1.1. **Files likely touched:** `infra/app.bicep`, `scripts/1-register-entra-app.ps1`, `scripts/2-deploy-infra.ps1`, `scripts/common.ps1`, `scripts/test-scripts.ps1`, `docs/`. **Scope:** M.

### Slice 1.3 — `#21` Cloud-Synced Editor Preferences (End-to-End Vertical Slice)
**Description:** Persist allowlisted editor preferences (`themeMode`: `"light" | "dark" | "system"`, `gridModeEnabled`, `gridSize`, `gridStep`, `defaultElementStyles`) in `users/<oid>/preferences.json` (reusing `META_LIMIT` 8 KiB, `UploadBudget`, and `If-Match` ETag CAS) and sync across browsers/tabs without overriding active drawing properties or leaking across sign-out.
**Acceptance criteria:**
- [x] `GET`/`PUT /api/v2/me/preferences` strictly validates allowlisted keys/ranges (`400`/`413` on invalid/oversized payloads), enforces per-user scoping, returns `404` when absent, and supports `If-Match`.
- [x] Frontend loads on startup, debounce-saves updates, auto-follows `prefers-color-scheme` for `"system"`, falls back cleanly on `404`/offline, syncs sibling tabs, and clears on explicit sign-out.
- [x] `web/cloud-drawings/app-integration.patch` untouched or minimal; Independent Decision + Code Reviews recorded.
**Verification:** `npm --prefix backend test`, `docker build --target build web`, `yarn test:typecheck`, Vitest, ESLint (`--max-warnings=0`), Prettier (`--check`), `e2e/drawings.mjs` (two-context sync + `404` fallback).
**Dependencies:** Checkpoint 0 (parallelizable with `#10`). **Files likely touched:** `backend/src/api.js`, `backend/test/server.test.js`, `web/cloud-drawings/excalidraw-app/data/cloudDrawings.ts`, new `cloudPreferences.ts` + tests, `e2e/drawings.mjs`, `docs/`. **Scope:** M.

### Checkpoint 1: Wave 1 Complete
- [ ] `#10` merged, live production app migrated to FIC and verified
- [x] `#21` merged, CI green, reviews recorded
- [ ] Project #20 cards moved to Done

---

## Wave 2 (P1): Out-of-Band Content-Addressed Image Assets (`#19`)

### Slice 2.1 — `#19` Core Asset API + Lazy Offload & Hydration on Save/Open
**Description:** Store pasted images once at `users/<oid>/assets/<sha256>` via `PUT`/`GET`/`HEAD /api/v2/me/assets/<assetId>` (`If-None-Match: *` deduplication, `FILE_LIMIT_BYTES`, `UploadBudget`, raster magic-byte validation, `Cache-Control: private, max-age=31536000, immutable`, `nosniff`, sandbox CSP), offload embedded `files` to lightweight references on save, and hydrate them back into `BinaryFiles` on open (with LRU cache and lazy migration of inline base64 drawings).
**Acceptance criteria:**
- [ ] Repeated autosaves upload each image asset once; subsequent scene `PUT` payloads contain only lightweight references (enabling `keepalive` unload flush).
- [ ] Cross-browser opening hydrates images; existing inline base64 drawings load and lazily migrate on next save.
- [ ] Cross-user access returns `404`; invalid/oversized payloads return `400`/`413`; transient upload failure falls back cleanly without dropping images.
**Verification:** `npm --prefix backend test`, `node backend/test/azurite.integration.mjs`, Vitest, `docker build --target build web`, `e2e/drawings.mjs`.
**Dependencies:** Checkpoint 0. **Files likely touched:** `backend/src/api.js`, `backend/test/server.test.js`, `backend/test/azurite.integration.mjs`, `cloudDrawings.ts`, new `cloudAssets.ts` + tests, `useCloudAutosave.ts`. **Scope:** M.

### Slice 2.2 — `#19` Portable Export, ZIP Backup, Version Preview & Append Re-hydration
**Description:** Ensure every non-editor consumer of saved scene JSON re-hydrates out-of-band asset references back to self-contained `dataURL`s: ZIP backup export/import, `.excalidraw` export, Version History preview/restore, and Append-to-canvas.
**Acceptance criteria:**
- [ ] Exported ZIP backups and `.excalidraw` files contain zero `excalidraw-azure-asset://` markers (100% self-contained).
- [ ] Importing a ZIP backup lazily offloads images; Version History preview & restore render images accurately.
- [ ] Docs and Independent Code Review updated.
**Verification:** Vitest (`zipBackup.test.ts`, `appendScene.test.ts`, `versionHistoryHelpers.test.ts`), `e2e/drawings.mjs` (ZIP round-trip + version preview).
**Dependencies:** Slice 2.1. **Files likely touched:** `zipBackup.ts`, `appendScene.ts`, `VersionHistoryView.tsx`, `e2e/drawings.mjs`, `docs/`. **Scope:** M.

### Checkpoint 2: Wave 2 Complete
- [ ] `#19` merged, Azurite + E2E green, asset reference contract frozen for `#11`
- [ ] Project #20 updated (`#19` Done, `#11` moved to Ready)
- [ ] Consider `v1.2.0` release / approved production deploy

---

## Wave 3 (P2): Frames-as-Slides Presentation Mode (`#20`)

### Slice 3.1 — `#20` Slides Panel & `customData.excalidrawAzureSlide` Persistence
**Description:** Add a Slides panel listing canvas frames with ordering (drag + keyboard/button reorder), include/exclude toggle, frame title, speaker notes editor, and zero-frame empty state persisted on frame `customData.excalidrawAzureSlide`.
**Acceptance criteria:**
- [ ] Reorder, include/exclude, and speaker notes persist across reload and My drawings autosave.
- [ ] Zero-frame scenes show a clear empty state.
- [ ] Independent Decision Review confirms PDF writer strategy (zero-dep MIT image-per-page writer vs `--frozen-lockfile`) and minimal patch footprint.
**Verification:** Vitest (`slideModel.test.ts`), `docker build --target build web`, ESLint/Prettier, `e2e/`.
**Dependencies:** Checkpoint 0 (parallelizable with Waves 1–2). **Files likely touched:** New `web/cloud-drawings/excalidraw-app/components/slides/` (`slideModel.ts`, `slideModel.test.ts`, `SlidesPanel.tsx`, `Slides.scss`), `CloudDrawings.tsx` / `CloudDrawingsTrigger.tsx`. **Scope:** M.

### Slice 3.2 — `#20` Fullscreen Present Mode & Same-Origin Presenter View
**Description:** Implement fullscreen Present mode (viewport-fitted frame rendering, hover HUD, keyboard shortcuts: Arrows/Space/PgUp/PgDn, `Esc`, `S`, `B`, `F`) plus same-origin `?presenter=1` Presenter View synced via `BroadcastChannel` (current/next previews, notes, elapsed timer, nav controls).
**Acceptance criteria:**
- [ ] Present mode displays only included frames in configured order with keyboard + HUD navigation.
- [ ] Presenter View stays synchronized across windows via `BroadcastChannel` under Easy Auth with clean unload cleanup.
**Verification:** Vitest (`presenterChannel` tests), `docker build --target build web`, `e2e/`.
**Dependencies:** Slice 3.1. **Files likely touched:** New `PresentOverlay.tsx`, `PresenterView.tsx`, `presenterChannel.ts` + tests in `slides/`. **Scope:** M.

### Slice 3.3 — `#20` Lazy-Loaded Client-Side PDF Export
**Description:** Add **Export deck (.pdf)** via a dynamically imported (`import()`) client-side MIT PDF generator rendering each included frame in order at crisp scale with progress/cancel feedback and zero server-side processing.
**Acceptance criteria:**
- [ ] Initial editor bundle does not eagerly include PDF export code (verified in Vite chunks).
- [ ] Exported `.pdf` has valid PDF header/trailer and page count equal to included frames.
- [ ] Docs and Independent Code Review updated.
**Verification:** Vitest (`pdfWriter.test.ts`), `docker build --target build web`, `e2e/`.
**Dependencies:** Slice 3.2. **Files likely touched:** New `pdfWriter.ts` + `pdfWriter.test.ts`, `SlidesPanel.tsx`, `e2e/`, `docs/`. **Scope:** S–M.

### Checkpoint 3: Wave 3 Complete
- [ ] `#20` merged, full web build + E2E green, zero backend regressions
- [ ] Project #20 card moved to Done

---

## Wave 4 (P2): Shared Team Workspaces (`#11`)

### Slice 4.1 — `#11` Shared Workspaces & Drawings CRUD + Trust-Boundary Isolation + UI
**Description:** Add `shared/workspaces.json` and `shared/drawings/<id>` (plus `shared/thumbnails/<id>` and `shared/assets/<sha256>`) behind `/api/v2/shared/*` routes (mutex + ETag CAS + `updatedBy`/`createdBy` + optional `ENABLE_SHARED_WORKSPACES` toggle) and Personal / Shared navigation in the My drawings dialog + `Shared / <Workspace> / <Drawing>` trigger badge.
**Acceptance criteria:**
- [ ] Two distinct signed-in users can create, list, edit, rename, and organize shared workspaces (up to 50) and drawings, seeing `Last edited by <name>`.
- [ ] User B cannot read or mutate any `users/<userA-oid>/*` blob (`404`/isolated).
- [ ] Shared drawings support existing autosave, search/sort, and thumbnails.
**Verification:** `npm --prefix backend test`, `node backend/test/azurite.integration.mjs`, `docker build --target build web`, `e2e/drawings.mjs` (two-user CRUD + isolation).
**Dependencies:** Checkpoint 2 (`#19`). **Files likely touched:** `backend/src/workspaces.js`, `backend/src/api.js`, `backend/test/server.test.js`, `cloudDrawings.ts`, `CloudDrawingsDialog.tsx`, `CloudDrawingsTrigger.tsx`. **Scope:** M–L.

### Slice 4.2 — `#11` Authenticated Socket.IO Saved-Scene Broadcast Notifications
**Description:** Verify Easy Auth (`X-MS-CLIENT-PRINCIPAL-ID`) on Socket.IO WebSocket upgrade/subscription before joining `shared-drawing:<id>`; emit metadata-only `shared-drawing-updated` (`{ drawingId, etag, updatedBy }`) on successful `PUT /api/v2/shared/drawings/<id>`; auto-refresh when local canvas is clean or show an update banner when dirty.
**Acceptance criteria:**
- [ ] Unauthenticated Socket.IO clients cannot subscribe to `shared-drawing-updated`.
- [ ] Viewer B auto-refreshes when clean or sees a non-destructive refresh banner when dirty.
- [ ] Existing encrypted `#room=` collaboration rooms remain 100% backward-compatible.
**Verification:** `npm --prefix backend test`, `e2e/e2e.mjs`, `e2e/drawings.mjs`.
**Dependencies:** Slice 4.1. **Files likely touched:** `backend/src/collab.js`, `backend/src/api.js`, `backend/src/server.js`, `useCloudAutosave.ts`, `ActiveDrawingBanner.tsx`. **Scope:** M.

### Slice 4.3 — `#11` Deterministic `412` Element Merge + Shared Version History & Trash
**Description:** Add one-click **Merge changes** on `412 Conflict` for shared drawings (reconciling via `version`, `versionNonce`, `isDeleted`, protecting actively edited local elements, submitting with `If-Match: <remoteEtag>`) alongside shared version history and trash restore.
**Acceptance criteria:**
- [ ] Non-overlapping concurrent edits reconcile cleanly with one click and never silently overwrite.
- [ ] Merged write uses `If-Match: <remoteEtag>`.
- [ ] Shared version history & trash restore work identically to personal drawings.
**Verification:** Vitest (`reconcileScene.test.ts`), `npm --prefix backend test`, `e2e/drawings.mjs`.
**Dependencies:** Slice 4.2. **Files likely touched:** New `reconcileScene.ts` + `reconcileScene.test.ts`, `useCloudAutosave.ts`, `VersionHistoryView.tsx`, `TrashView.tsx`. **Scope:** M.

### Slice 4.4 — `#11` Personal ↔ Shared Promote/Copy (with `#19` Assets) & Live Collab Shortcut
**Description:** Add explicit **Copy / Move between Personal and Shared** (confirmation warning, ETag safety, copying referenced `#19` assets across `users/<oid>/assets/` ↔ `shared/assets/`) plus a **Start live collaboration** shortcut and optional `ENABLE_SHARED_WORKSPACES` param in `infra/app.bicep`.
**Acceptance criteria:**
- [ ] Moving/copying a private drawing with images into Shared requires explicit confirmation, preserves all images via `shared/assets/`, and never silently mutates the source.
- [ ] Docs, README, and Independent Code Review updated.
**Verification:** `npm --prefix backend test`, `azurite.integration.mjs`, `az bicep build`, `e2e/drawings.mjs` (promote with image + verify User B sees image).
**Dependencies:** Slice 4.3. **Files likely touched:** `backend/src/api.js`, `CloudDrawingsDialog.tsx`, `infra/app.bicep`, `e2e/drawings.mjs`, `docs/`. **Scope:** M.

### Checkpoint 4: Wave 4 Complete
- [ ] `#11` merged, full backend + Azurite + Vitest + two-user E2E green
- [ ] Project #20 card moved to Done
- [ ] Ready for `v1.3.0` release and approved live deploy
