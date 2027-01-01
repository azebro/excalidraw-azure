# Implementation Plan: Backlog & Feature Roadmap (`excalidraw-azure`)

Kanban board: [Excalidraw on Azure (Project #20)](https://github.com/users/azebro/projects/20)
Task checklist: [tasks/todo.md](todo.md)

## Overview

This plan prioritizes and vertically slices the remaining backlog for `azebro/excalidraw-azure` starting from `main` (`ccc0a90`, deployed to production and accepted). It sequences release/supply-chain hygiene first, followed by passwordless Entra authentication (`#10`), cloud-synced editor preferences (`#21`), out-of-band content-addressed image assets (`#19`), Frames-as-Slides presentation mode (`#20`), and shared team workspaces (`#11`).

## Priority List

| Priority | Rank | Item | Area | Scope | Rationale |
|---|---|---|---|---|---|
| **P0** | 1 | **Release `v1.1.0` + Node 26 upgrade + Dependabot alerts** (PRs `#14`/`#15`, Alerts `#1`/`#2`) | Release / Supply Chain | S (2 slices) | Publishes accepted `main` (`ccc0a90`) to GHCR (`v1.0.0` is 6 features behind), standardizes on Node 26, and clears dev-scope CVEs before new features. |
| **P1** | 2 | **#10 — Passwordless Easy Auth (Entra FIC)** | Infra / Security | M (2 slices) | Removes the *only* secret in the entire stack (`entra-client-secret`). Zero overlap with app code; front-load ARM schema verification to fail fast. |
| **P1** | 3 | **#21 — Cloud-synced editor preferences per user** | Backend + Web | S–M (1 slice) | Highest value-to-effort UX win (`system` theme auto-follow, default shape styles, grid step). Reuses the proven `users/<oid>/*.json` + ETag pattern from `#8`. |
| **P1** | 4 | **#19 — Out-of-band content-addressed image assets** | Backend + Web | M–L (2 slices) | Fixes MB base64 autosaves, Blob version churn, and `keepalive` unload flush limit. **Must precede `#11`** so shared workspaces inherit the asset model. |
| **P2** | 5 | **#20 — Frames-as-Slides presentation mode + Presenter View + PDF** | Web only | L (3 slices) | 100% frontend (persisted in frame `customData`, zero backend/infra risk). Splits cleanly into 3 shippable vertical slices. |
| **P2** | 6 | **#11 — Shared team workspaces** | Backend + Web + Socket.IO | XL → 4 slices | Largest scope and security surface (`/api/v2/shared/*`, `shared/*` prefix, Socket.IO Easy Auth, deterministic `412` merge, Personal ↔ Shared promotion). |
| **P3** | 7 | **Deferred / Future Work** | Ops / Security | — | GitHub Actions OIDC deploy (follow-up to `#10`), strict `script-src`/`style-src` CSP, optional user-held-key encryption for My drawings ([docs/architecture.md](../docs/architecture.md)), and local cleanup. |

## Dependency Graph & Parallelization

```text
Wave 0 (P0): Release v1.1.0 + Node 26 (#14/#15) + Alerts #1/#2
                │
   ┌────────────┼───────────────┐
   ▼            ▼               ▼
Wave 1A:     Wave 1B:        Wave 3: #20 Frames-as-Slides (Web-only)
#10 FIC      #21 Prefs          ├── Slice 3.1: Slides panel + customData
(Infra)      (BE + Web)         ├── Slice 3.2: Present + Presenter View
                │               └── Slice 3.3: Client-side PDF export
                ▼
Wave 2: #19 Out-of-band Image Assets (BE + Web)
   ├── Slice 2.1: Asset API + lazy offload/hydration on save & open
   └── Slice 2.2: ZIP export/import re-hydration + fallback hardening
                │
                ▼  (asset reference contract settled)
Wave 4: #11 Shared Team Workspaces (BE + Web + Socket.IO)
   ├── Slice 4.1: Shared workspaces & drawings CRUD + UI + isolation
   ├── Slice 4.2: Socket.IO Easy Auth + live saved-scene notifications
   ├── Slice 4.3: Deterministic 412 element merge + version history/trash
   └── Slice 4.4: Personal ↔ Shared promote/copy (incl. #19 assets) + Live Collab shortcut
```

- **Safe to parallelize:** `#10` (infra/scripts), `#21` (backend/web preferences), and `#20` (web-only slides).
- **Must stay sequential:** `#19` → `#11` (shared promotion and shared drawing storage depend on `#19`'s asset reference contract).

## Architecture & Process Decisions

- **Node 26 standard:** Upgrade `backend/Dockerfile` (`node:26-alpine`), `web/Dockerfile` (`node:26-bookworm` + explicit pinned `yarn@1.22.22` since Node 26 removes Yarn/Corepack), and `.github/workflows/ci.yml` (`node-version: 26`).
- **Live FIC migration approved (`#10`):** Once Wave 1 (`#10`) passes independent review and CI, migrate the live Container App (`<container-app>` / `draw.example.com`) to passwordless FIC as part of verification.
- **Dev CVE remediation:** Scope overrides under `"azurite"` in `backend/package.json` (`uuid: ^11.1.1`, `@opentelemetry/instrumentation-http: ^0.222.0`) so transitive dev-only fixes never affect future production dependencies.
- **Independent review gates (`AGENTS.md`):** Every non-trivial change requires (1) an independent Decision Review before implementation and (2) an independent Code Review on the full diff before commit/deploy, both recorded in [docs/design-review.md](../docs/design-review.md) (`Round 17+`).
- **Clean-room MIT:** Features inspired by ExcaliDash (`#11`, `#19`, `#20`, `#21`) are implemented clean-room under MIT with zero LGPL code copied.
- **Minimal upstream patch footprint:** Keep `web/cloud-drawings/app-integration.patch` untouched or minimal wherever possible.
- **External Kanban sync:** GitHub Project #20 (`Excalidraw on Azure`) tracks issue-level status (`Backlog`, `Ready`, `In Progress`, `In Review`, `Done`), `Phase`, and `Priority`. `tasks/todo.md` tracks vertical-slice execution details and checkpoints.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **ACA Easy Auth FIC platform constraint (`#10`)** — interaction with `preserveUrlFragmentsForLogins: true` or `2025-07-01` ARM schema | High | Isolated in Slice 1.1 spike before modifying `infra/app.bicep` or the live Container App. |
| **Node 26 compatibility (`#14`/`#15`)** — Yarn/Corepack removal in `node:26-bookworm` or runtime breakage in `kitsteam/excalidraw` / `azurite` | Medium | Explicitly install pinned `yarn@1.22.22` in `web/Dockerfile`; validate full backend, Azurite, Docker build, typecheck, Vitest, nginx, and E2E in CI on Node 26. |
| **npm override compatibility (Alerts `#1`/`#2`)** — `uuid@11` or `@opentelemetry/instrumentation-http@0.222` breaking `azurite` | Medium | Test `azurite-blob` + `backend/test/azurite.integration.mjs` directly after lockfile regeneration. |
| **Upstream `--frozen-lockfile` (`#20`)** — adding an npm PDF dep breaks `kitsteam/excalidraw` | Medium | Decide in Slice 3.1 Decision Review: prefer a clean-room minimal MIT image-per-page PDF writer (zero new npm deps). |
| **SVG / XSS risk in content-addressed assets (`#19`)** — serving `image/svg+xml` from same-origin `/api/v2/me/assets/` | High | Restrict out-of-band assets to verified raster MIME types (PNG/JPEG/WebP/GIF) with magic-byte checks + `Content-Security-Policy: default-src 'none'; sandbox` + `nosniff`. |
| **Socket.IO Easy Auth headers on WebSocket upgrade (`#11`)** | High | Verify ACA Easy Auth header presence on WS upgrade vs HTTP polling in Slice 4.1 Decision Review; never trust client-supplied identity. |
| **Local Linux host lacks `pwsh`** | Low | Run `scripts/test-scripts.ps1` in GitHub Actions CI; validate Bicep locally via `az bicep build`. |

## Task List Index

See [tasks/todo.md](todo.md) for the full ordered vertical-slice checklist with acceptance criteria, verification commands, dependencies, files likely touched, and checkpoints (`Checkpoint 0`–`Checkpoint 4`).
