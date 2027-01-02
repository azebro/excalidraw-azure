# Design reviews

Independent "rubber duck" reviews, one round per change (see AGENTS.md). Each status
reflects the current repo.

## Round 2 — Blob Storage implementation

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | The PWA service worker could serve the cached app shell without a sign-in round trip, and intercept `/.auth/login` / `/.auth/logout` | ✅ `registerSW()` removed at build time and `/sw.js` replaced with a self-unregistering worker. E2E asserts 0 registrations with service workers allowed. |
| 2 | High | 50 MiB bodies buffered in a 0.5 GiB backend with up to 50 concurrent requests → OOM | ✅ Per-route limits (scenes/rooms 20 MiB, files 5 MiB), a global upload budget (503 + `Retry-After`), streamed downloads, backend raised to 1 GiB. Unit tests cover the 413/503 paths. |
| 3 | High | Re-runs of script 2 only restored the suffix, so RG, location and domain could drift; `-SkipBuild` trusted an unverified tag | ✅ All identity settings persisted. Explicit conflicting values are rejected unless `-NewDeployment` is used. The Entra domain is checked. `-SkipBuild` verifies both image tags exist in ACR. |
| 4 | Medium | Log Analytics shared key passed as a plain module output (visible in deployment history) | ✅ `@secure()` output |
| 5 | Medium | A transient RBAC/storage failure crashed startup; no probes, so "Deployment complete" could be printed for a broken revision | ✅ Init retries with backoff. Backend startup/readiness probes check Blob access. Script 2 has a health gate (Easy Auth 302/401 and revision `Healthy`, otherwise non-zero exit). |
| 6 | Medium | No bounds on authenticated users: room-ID length, rooms per socket, quotas | ✅ Partly: room-ID validation (≤128 chars) and ≤16 rooms per socket. 📝 Per-user quotas and rate limits accepted as out of scope for personal use. |
| 7 | Medium | nginx's 413 HTML page made the frontend's JSON "too big" contract unreachable | ✅ nginx limit (64 MiB) set above the backend limits, so the backend's JSON 413 is what's returned |
| 8 | Low | Security headers lost through `add_header` inheritance | ✅ Repeated in each location |

Confirmed correct by that review: ACR identity pull config, container-scoped
role assignment via an `existing` chain, lock scope, the lifecycle
`version.delete` schema, and the module dependency ordering.

## Round 1 — initial Postgres scaffold

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Postgres password not URI-encoded | ⛔ Moot (Postgres removed) |
| 2 | Critical | Easy Auth drops the URL fragment on login → share/room links break | ✅ `preserveUrlFragmentsForLogins: true` |
| 3 | High | `maxReplicas: 2` splits Socket.IO rooms | ✅ `maxReplicas: 1` |
| 4 | High | ID-token issuance not enabled | ✅ `--enable-id-token-issuance true` |
| 5 | High | Entra app created in whichever tenant `az` pointed at | ✅ Script 1 sets and asserts the subscription and tenant |
| 6 | High | "Stored online" only covers share links, rooms and images | ✅ **My drawings** adds a per-user cloud library with autosave (see [architecture](architecture.md#my-drawings-per-user-cloud-library)) |
| 7 | High | `kiliandeca/*` images from 2021/22 (Node 16 EOL), `:latest` tags | ✅ Replaced: maintained kitsteam frontend at a pinned commit + our own Node 24 backend, built with lockfiles |
| 8 | Medium | `STORAGE_TTL` ignored | ⛔ Moot (no Keyv). Retention is now versioning, soft delete and lifecycle. |
| 9 | Medium | Fuzzy app lookup, redirect URIs replaced, existing secret destroyed | ✅ appId persisted, exact filter, URIs merged, `--append` secret |
| 10 | Medium | Re-running created duplicate stacks | ✅ State persisted (see round 2 #3) |
| 11 | Medium | Any tenant user could sign in | ✅ Assignment required + explicit user assignment |
| 12 | Medium | Postgres open to all Azure IPs | ⛔ Moot. Storage is Entra-RBAC-only (shared keys disabled). |
| 13 | Medium | `az` failures didn't stop the scripts | ✅ `Invoke-Az` checks `$LASTEXITCODE` |
| 14 | Medium | Secrets on the command line / in plaintext | ✅ Temp params file and user-only ACLs. The only secret left is the Entra client secret. |
| 15 | Low | `.gitignore` too broad | ✅ |
| 16 | Low | README suggested an auth bypass for `/socket.io` | ✅ Removed |

## Open / accepted

- Base images (`node:22-bookworm`, `node:24-alpine`,
  `nginx/nginx-unprivileged:1.30-alpine`) are pinned by multi-arch
  `@sha256:` digest with Dependabot enabled (resolved in Round 9).
- No per-user quotas or rate limits; single LRS region; public storage
  endpoint (RBAC-gated) because ACA Consumption has no VNet here.

## Round 3 — first real deployment (2026-10-20)

Deployed to the owner's subscription in UK South. These
issues only showed up against real Azure, and all are fixed in the scripts:

| # | Issue | Fix |
|---|---|---|
| 1 | `Set-Acl` failed when rewriting an already-protected state file (`SeSecurityPrivilege`) | `Write-LocalJson` uses `icacls` (DACL only) |
| 2 | `az acr build` crashed client-side while streaming logs when output was redirected: Python cp1252 can't encode Vite's check mark, and `az.cmd` runs Python with `-I`, so `PYTHONIOENCODING` is ignored. The remote build had actually succeeded. | `Invoke-AcrBuild` queues with `--no-wait`, parses the run ID from stderr, polls status, and downloads the full log via the run's log SAS URL to `scripts/logs/` |
| 3 | The health gate expected 302/401, but with `preserveUrlFragmentsForLogins` Easy Auth answers browser-like clients with a **200 login interstitial** (it stores `#fragment` in a cookie, then redirects to Entra). Non-browser clients get 401. | The gate treats 302/401/403 or the interstitial as protected, and fails loudly if real content is served unauthenticated |
| 4 | Login from the default `*.azurecontainerapps.io` hostname would fail: the redirect URI wasn't registered (only the custom domain was) | Script 2 merges `https://<default-fqdn>/.auth/login/aad/callback` into the app registration |
| 5 | `az containerapp hostname bind` (managed cert) stopped waiting before DigiCert issued the certificate. The hostname stayed `Disabled`, so the custom domain returned `ERR_CONNECTION_RESET` even after the certificate reached `Succeeded`. | Script 3 polls the managed certificate (default 45 min timeout, resumable), binds it explicitly with `--certificate` (SNI), then verifies the TLS handshake. It skips all of this if the hostname is already `SniEnabled`. |

Verified live:
- Revision Healthy, with backend probes hitting Blob via the managed identity.
- Every path returns 401 or the login interstitial without a session.
- Storage: shared keys off, versioning, soft delete and lock in place.
- The managed identity has exactly two role assignments (container-scoped Blob, `AcrPull`).
- ACR admin user and anonymous pull are off.
- The app runs as min 0 / max 1 replica, and scaled to 0 about 6 minutes after the last request.
- The custom domain: DigiCert certificate bound with SNI, valid TLS, Easy Auth enforced.

Deployment runbook: [deployment.md](deployment.md).

## Round 4 — My drawings (2026-10-20)

This round was run **after** the first My drawings revision was deployed,
because no review was done beforehand.
[AGENTS.md](../AGENTS.md) now requires one before any deploy or commit.
It reviewed the first deployed My drawings commit.

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Two tabs in the same browser share the stored ETag (`localStorage`), so a stale tab can adopt the other tab's ETag and overwrite its saves without getting a 412 | ✅ Fixed: each tab saves with its own ETag; another tab's record is adopted only when this tab's canvas matches what that tab saved (or only the name changed) |
| 2 | High | **New blank drawing** cancels a pending autosave and resets the canvas, so recent edits can be lost | ✅ Fixed: pending edits are saved first, and anything that can't be saved needs confirmation |
| 3 | High | Opening another drawing while autosave is blocked (conflict or signed out) replaces the canvas without saving or warning | ✅ Fixed: Open and New blank save first and ask before discarding unsaved edits |
| 4 | High | Load-from-file is detected only when no element IDs overlap; a backup of the same drawing keeps its IDs and gets autosaved over the linked drawing | ✅ Fixed: an upstream hook in `loadSceneOrLibraryFromBlob` runs before any scene file replaces the canvas; it saves or asks, and can cancel the load |
| 5 | Medium | Rename (PATCH) is unconditional and can race an in-flight autosave, restoring a stale name or ETag and causing a false conflict | ✅ Fixed: rename sends `If-Match` and waits for, then blocks, autosave of the same drawing |
| 6 | Medium | Any fetch failure while `navigator.onLine` is treated as signed out, which blocks autosave with no retry | ✅ Fixed: only 401 means signed out; network and server errors retry every 15 s and on `online` |
| 7 | Medium | The upload budget bounds raw bytes, not peak memory: buffer, string and parsed JSON for several 32 MiB drawings at once could pressure the 1 GiB backend | ✅ Mitigated: received bytes stay reserved until the handler returns (also when the client disconnects), so concurrent large saves get 503 sooner |
| 8 | Medium | No per-user drawing count or size quota; the list isn't paginated | 📝 Accepted for personal or small-team use (as in round 2 #6); revisit if users are added |

Confirmed correct:
- `DEV_USER_ID` is not set in Bicep, and the backend is reachable only via localhost.
- User IDs and drawing IDs are validated, and blobs are scoped to `users/<oid>/drawings/<id>`.
- Conditional PUT maps 412 and 404 to conflict or not-found, so a deleted drawing is never recreated.
- Empty canvases are never saved, and share or room links detach the drawing.
- `redirect: "manual"` handles Easy Auth session expiry.
- Body limits sit below nginx's 64 MiB, and the Dockerfile patch step fails closed.

### Round 4 follow-up reviews

Each set of fixes was reviewed again before deploying.

| # | Sev | Finding | Status |
|---|---|---|---|
| 4.1 | High | The file-load event was not awaited, so a scene file could replace the canvas before pending edits were saved | ✅ Fixed: the hook passes `waitUntil`; the load waits, and a cancelled confirm aborts it with `AbortError` (no error dialog) |
| 4.2 | High | The upload budget was released on the response `close` event, which also fires when the client disconnects mid-write | ✅ Fixed: bytes are released in a `finally` around the route handler |
| 4.3 | Medium | Rename waited for at most five in-flight saves before taking the save lock | ✅ Fixed: it waits until no save is in flight |
| 4.4 | High | Following a share or room link detached immediately and dropped pending autosave edits | ✅ Fixed: the canvas is snapshotted on `hashchange` and saved in the background with the newest ETag; a toast reports edits that couldn't be saved |
| 4.5 | Medium | That background save ignored the ETag change from an in-flight rename | ✅ Fixed: renames also update the latest-saved record |
| 4.6 | Low | E2E step 15 uses an invalid share link, so it doesn't prove the incoming shared scene is never written to the drawing | 📝 Accepted: the snapshot is taken synchronously before upstream loads anything; a valid share-link fixture would need the share backend in the E2E |

## Round 5a — Workspaces plan (2026-10-21)

The plan was reviewed before implementation. The review agreed with keeping
drawing-to-workspace assignments in a per-user `workspaces.json` index
rather than in drawing blob metadata: `Set Blob Metadata` changes the
blob's ETag and `Last-Modified`, which would cause false autosave conflicts
and reorder the list. Existing PUT and PATCH writes also replace metadata
rather than merge it.

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | A destructive workspace delete could also delete drawings that were moved to Personal (or unassigned) while it ran | ✅ A persisted `deleteMode` freezes membership: moves in or out, create-in, rename and unassign get `409`; only a same-mode retry resumes |
| 2 | High | "New drawing here" was unreachable for an empty (hidden) workspace | ✅ Also offered on every workspace in **Manage workspaces** |
| 3 | Medium | Create-in-workspace could leave a drawing in Personal; a move racing a drawing delete could report success | ✅ The new blob is deleted on any assignment failure (a process crash in between is 📝 accepted). A drawing delete prunes its assignment under the same per-user lock, so a racing move can't leave a stale assignment; moves also prune assignments of drawings that no longer exist |
| 4 | Medium | A combined rename + move PATCH can partially succeed and lose the new ETag | ✅ PATCH stays rename-only (`workspaceId` → `400`); moves use their own routes |
| 5 | Medium | Five immediate CAS retries can't absorb a burst of concurrent writers | ✅ Per-user in-process mutex (single replica) plus jittered CAS retries |
| 6 | Medium | 100 IDs of 128 chars don't fit the 8 KiB meta body limit | ✅ Bulk move is capped at 50 IDs, with a boundary test |
| 7 | Medium | The editor location could go stale across tabs and after delete-unassign | ✅ Workspace revision key in localStorage for other tabs; unassign clears the active `workspaceId` |
| 8 | Medium | E2E didn't cover several acceptance criteria | ✅ Covered in `e2e/drawings.mjs` (order, hidden empty groups, expand state, partial failure, autosave after move, cleanup) |
| 9 | Low | `/me/drawings/move` collides with the `/me/drawings/:id` route | ✅ Bulk route is `POST /me/drawing-moves` |

## Round 5b — Workspaces code review (2026-10-21)

The full diff was reviewed after backend unit tests, the Azurite
integration, the web build (tsc, eslint, prettier) and the browser E2E all
passed. No Critical or High findings: user isolation, per-user blob
scoping, the CAS retry loop, the frozen membership during destructive
deletes, and unchanged drawing ETags on move were confirmed.

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Medium | A drawing delete ran outside the per-user lock, so a concurrent move could report a just-deleted drawing as moved | ✅ Fixed: the delete and its assignment prune both run under the user's lock. A gated unit test pauses a move and checks that the delete waits |
| 2 | Medium | If loading the workspaces failed, every drawing showed under Personal, and "Move to Personal" could make that real | ✅ Fixed: the last loaded list is kept; with none, the list shows a retry state instead of grouping, and bulk move is hidden |
| 3 | Medium | An active drawing deleted by a partly failed workspace delete (or in another browser) left a stale link | ✅ Fixed: every drawing-list refresh detaches (with a toast) when the linked drawing is gone |
| 4 | Medium | An assignment failure on create-in-workspace returned `500`, and a failed compensating delete was silent | ✅ Fixed: `503` + `Retry-After`; the compensating delete is retried and logged if it still fails (tested) |
| 5 | Low | `DELETE` of a missing workspace returns `404`, not `204` | 📝 Accepted: consistent with `DELETE /me/drawings/<id>`; the client treats `404` as done, so retrying after a lost response succeeds, and other users' IDs get the same `404` |

### Round 5b follow-up review

| # | Sev | Finding | Status |
|---|---|---|---|
| 5b.1 | Medium | An older drawing-list response (e.g. the one sent on page load) could undo a move of the open drawing made while it was in flight | ✅ Fixed: reconciliation only applies if the link's ID **and** workspace are unchanged since the request started. A new E2E step holds the page-load list, moves the drawing, then releases the stale response; it fails on the previous build and passes now |

## Round 6 — Keep the custom domain across redeploys (2026-10-21)

The 2026-10-21 deployment showed that `infra/app.bicep` didn't declare
`ingress.customDomains`, so every run of `2-deploy-infra.ps1` unbound
the custom domain (replace-on-PUT) until script 3 was rerun. The fix
declares the binding in `app.bicep`; `2-deploy-infra.ps1` resolves it from
the live app (authoritative) or an issued managed certificate, and verifies
the domain after deploying.

Design review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | "No certificate found" is not a safe signal for a first deployment; a lookup glitch would unbind the domain again | ✅ The live binding is authoritative; certificates only restore a dropped binding; ambiguous state or any `az` failure aborts before deploying |
| 2 | High | Only warning after deployment would report a broken domain as success | ✅ Binding + certificate ID + real TLS handshake are checked; failure exits 1 with the script 3 recovery command |
| 3 | Medium | Declaring one domain silently removes any other | ✅ Single-domain invariant enforced (throws) |
| 4 | Medium | Before/after checks can't detect a transient outage during the deployment | ✅ Validated with a 2-second TLS probe running throughout the verification deploy |
| 5 | Medium | `az bicep build` doesn't validate the script branches | ✅ All 10 resolver branches tested offline; a live read-only run resolved the real binding |
| 6 | Low | Environment name derived from naming convention | ✅ Taken from the foundation's `environmentId` output |

Code review:

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Empty or `null` output from an `az` call that exits 0 still read as "no domain" | ✅ Raw output validated: app lookup must be JSON (null only = app missing), certificate list must be a JSON array |
| 2 | Medium | A `Disabled` (certificate pending) binding wasn't verified after deploying, and could overwrite a concurrent script 3 binding unnoticed | ✅ Hostname presence is checked; if its certificate was issued meanwhile but it isn't SNI-bound, the deploy fails with the recovery command |
| 3 | Medium | Review not yet recorded | ✅ This round |
| 4 | Low | `deployment.md` still says every redeploy drops the domain | ✅ Updated after the verification deploy |

## Round 7 — Open-source release preparation (2026-12-30)

Prepared the repository for public open-source release under the MIT
License (`azebro/excalidraw-azure`), verifying placeholder hygiene,
licensing, third-party attribution, security reporting, and clean public
dependency resolution.

Decision review (before changes):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Medium | Third-party MIT attribution should cover all upstream Excalidraw and kitsteam repositories referenced by the relay and frontend patch | ✅ Verified upstream licenses (MIT, `Copyright (c) 2020 Excalidraw`) and documented in `THIRD_PARTY_NOTICES.md` |
| 2 | Low | Repository links and example runbook phrasing needed aligning for public release | ✅ Updated `README.md`, `docs/deployment.md`, `docs/requirements.md`, and `.github/ISSUE_TEMPLATE/feature_request.yml`, and added `SECURITY.md` |

Code review (before publishing):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Initial commit metadata must use the GitHub noreply address and `main` default branch | ✅ Configured repo-local Git identity (`1090464+azebro@users.noreply.github.com`), initialized `main`, and verified with `git log -1 --format=fuller` |
| 2 | High | `.azurite/` was missing from `.gitignore`, and seeding must copy only tracked/intended files | ✅ Added `.azurite/` to `.gitignore`; seeded strictly from the explicit tracked-file manifest and verified `git ls-files` |
| 3 | Medium | Review log should stay focused on public-facing technical readiness and record the code review | ✅ Updated this round |
| 4 | Medium | `backend/package-lock.json` contained legacy `sha1-` integrity hashes | ✅ Regenerated cleanly against `https://registry.npmjs.org` (0 `sha1-` hashes) and verified `npm ci` + all 30 backend unit tests |
| 5 | Medium | `SECURITY.md` points to GitHub Private Vulnerability Reporting, which is off by default on new repos | ✅ Enabled Private Vulnerability Reporting on `azebro/excalidraw-azure` at creation time |
| 6 | Low | `docs/architecture.md` referenced the design review for GHCR cost trade-offs instead of Future work | ✅ Updated `docs/architecture.md` to link to `#future-work` |

## Round 8 — Cross-platform scripts, E2E Chromium fallback, and request/header hardening (2026-12-30)

Implemented GitHub Issue #1: cross-platform PowerShell 7 deployment scripts,
`readBody` / `UploadBudget` hardening, consistent nginx security headers, and
Chromium fallback in the E2E harness.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `Write-LocalJson` wrote secret JSON before running `chmod 600` / `icacls` (TOCTOU window in `/tmp` and world-readable file on `chmod` failure) | ✅ Fixed: creates empty file first, applies `icacls` / `chmod 600 --` (checking `$LASTEXITCODE` and removing newly created file on error), then writes JSON |
| 2 | High | `2-deploy-infra.ps1` reached EOF without `exit 0`, so a non-fatal native command could leave `$LASTEXITCODE` non-zero and falsely fail `deploy-all.ps1` | ✅ Fixed: explicit `exit 0` on healthy path in `2-deploy-infra.ps1` and `$global:LASTEXITCODE = 0` before calling it in `deploy-all.ps1` |
| 3 | High | Windows `Resolve-DnsName` CNAME path needed explicit `Type -eq 'CNAME' -and $_.NameHost` filtering so SOA/A responses don't throw | ✅ Fixed: filters `Type -eq 'CNAME' -and $_.NameHost` before trimming trailing `.` |
| 4 | Medium | NXDOMAIN/NODATA contract differed between Windows (`Resolve-DnsName` throws) and Linux/macOS (`dig +short` returns `@()`) | ✅ Fixed: `Resolve-DnsRecord` returns `@()` on NXDOMAIN/NODATA across all platforms and throws `DnsToolNotFound` only when neither `dig` nor `nslookup` is installed |
| 5 | Medium | `dig` / `nslookup` parsing edge cases (timeout `;;` lines, leading `-`/`+`/`@` names, escaped TXT quotes, double timeout fallback) | ✅ Fixed: extracted `ConvertFrom-QuotedTxtRecord`, `ConvertFrom-DigOutput`, and `ConvertFrom-NslookupOutput`; validated `$Name`; fall back to `nslookup` only when `dig` is absent; query `asuid.$domain` directly |
| 6 | Medium | `readJson()` in `backend/src/api.js` caught and overwrote `BadRequest("Invalid Content-Length")` and aborted-stream errors | ✅ Fixed: moved `await readBody(ctx)` outside `readJson()`'s `try/catch` |
| 7 | Medium | `UploadBudget` accepted floats/unsafe integers and `Content-Length` `.trim()` accepted `\n` / Unicode whitespace | ✅ Fixed: `Number.isSafeInteger` + `>= 0` in `UploadBudget` and `/^[ \t]*\d+[ \t]*$/` OWS-only validation in `readBody()` |
| 8 | Medium | `e2e/browser.mjs` needed case-insensitive `"chromium"` handling and per-attempt failure diagnostics | ✅ Fixed: case-insensitive `"chromium"`, logs chosen browser to `stderr` only, aggregates all attempt failures with install hints |
| 9 | Low | Repeated security headers across nginx locations and real nginx verification | 📝 Explicit per-location headers kept in `web/nginx.conf` (matches existing pattern without modifying `web/Dockerfile`) |
| 10 | Low | `deploy-all.ps1` should splat parameters and forward `-Location`/`-ResourceGroupName` only when explicitly passed | ✅ Fixed: splats parameters and checks `$PSBoundParameters.ContainsKey(...)` |

Code review (after implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Low | `Resolve-DnsRecord` allowed whitespace-only `$Name` after `.Trim()`, passing an empty argument to `dig`/`nslookup` | ✅ Fixed: added `-not $cleanName` check before the regex guard in `scripts/common.ps1` |
| 2 | Low | Under PowerShell 7.3+ with `$PSNativeCommandUseErrorActionPreference = $true`, `nslookup` exiting `1` on NXDOMAIN/NODATA could throw before inspecting `$LASTEXITCODE` | ✅ Fixed: set `$PSNativeCommandUseErrorActionPreference = $false` locally inside `Resolve-DnsRecord` |
| 3 | Low | Remaining Windows/Edge-only wording in `README.md` (layout + troubleshooting) and `docs/deployment.md` (`curl.exe -o NUL`) | ✅ Fixed: updated to Chromium/Edge, `Resolve-DnsName` / `dig`, and cross-platform `Invoke-WebRequest` |
| 4 | Low | New `readBody` unit test in `backend/test/server.test.js` forward-referenced `const ALICE` declared later in the file | ✅ Fixed: replaced with a local `testUser` constant |
| 5 | Low | `Write-LocalJson` used default `ConvertTo-Json` depth (2) | ✅ Fixed: added `-Depth 10` safeguard in `scripts/common.ps1` |

Verification note: `pwsh`, Docker daemon access, and `nginx` are unavailable in this local environment, so PowerShell 7 syntax and `web/nginx.conf` were verified by independent static review. Run `docker build web` (or `nginx -t` inside the container) and a `pwsh` smoke check where available before deploying to Azure.

## Round 9 — GitHub Actions CI, Dependabot, pinned digests, and contributor docs (2026-12-30)

Implemented GitHub Issue #2: offline CI workflows (`ci.yml` and
`upstream-drift.yml`), Dependabot, multi-arch digest pinning (including
migrating off EOL `nginxinc/nginx-unprivileged:1.27-alpine` to
`nginx/nginx-unprivileged:1.30-alpine`), `e2e/package-lock.json`, pinned
`azurite` devDependency, `scripts/test-scripts.ps1`, `CONTRIBUTING.md`,
and `.github/PULL_REQUEST_TEMPLATE.md`.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `e2e/package-lock.json` was missing, leaving CI unpinned and Dependabot `/e2e` without a lockfile | ✅ Fixed: generated clean `e2e/package-lock.json` from `https://registry.npmjs.org/` (0 `sha1-` hashes) and switched CI to `npm --prefix e2e ci` |
| 2 | High | `npx -y -p azurite@3` pulled an unpinned floating package twice per CI run | ✅ Fixed: added `azurite` (`^3.38.0`) to `backend/package.json` `devDependencies` (excluded from prod image via `--omit=dev`) |
| 3 | High | `git status --porcelain` without `-uall` skips files in new untracked subdirs, and `npx` could hit the network | ✅ Fixed: uses `git status --porcelain -uall`, fail-closed non-empty assertions, and `./node_modules/.bin/{eslint,prettier}` |
| 4 | High | `e2e/e2e.mjs` took screenshots only on success, lacked watchdog/assertions, and used fixed sleeps | ✅ Fixed: added `assert` checks, exit code 1 on failure, 5-min watchdog, canvas/element polling, failure screenshots in both E2E scripts, and `kill -0` readiness checks + log uploads |
| 5 | High | GitHub issue search strips HTML comments, so `upstream-drift.yml` would open duplicate issues weekly | ✅ Fixed: lists open issues via JSON and filters with `jq` `contains("<!-- upstream-excalidraw-drift -->")`, plus non-cancelling `concurrency` |
| 6 | High | `registerSW()` `sed` check gives false green if upstream removes/renames it; `public/service-worker.js` unchecked | ✅ Fixed: asserts both `grep` lines and `test -f public/service-worker.js` before patching |
| 7 | High | Untrusted upstream commit text risks mention/cross-ref injection; shallow clone lacks compare counts | ✅ Fixed: uses GitHub Compare API and writes only validated SHAs, counts, check results, and compare URL |
| 8 | High | `ci.yml` / `upstream-drift.yml` needed `cancel-in-progress` guard on `main`, `timeout-minutes`, `persist-credentials: false`, and minimal workflow permissions | ✅ Fixed on all jobs and checkouts |
| 9 | Medium | `nginxinc/nginx-unprivileged:1.27-alpine` is EOL in an archived namespace | ✅ Fixed: migrated to multi-arch `nginx/nginx-unprivileged:1.30-alpine@sha256:...` |
| 10 | Medium | Buildx GHA cache scoping/eviction and runner disk pressure in `web-and-e2e` | ✅ Fixed: `scope=web`, `cache-to` only on `main`, extract SPA from final `excalidraw-web:ci`, and `docker rmi -f excalidraw-web:build` before Playwright install |
| 11 | Medium | Inline PowerShell tests inside YAML are unrunnable locally | ✅ Fixed: extracted to `scripts/test-scripts.ps1` with OS-guarded mode checks and invalid-DNS-name tests |
| 12 | Medium | `az bicep build` version check hits GitHub API | ✅ Fixed: `AZURE_BICEP_CHECK_VERSION=false` |
| 13 | Medium | `dependencies` label may not exist yet in `upstream-drift.yml` | ✅ Fixed: checks `gh label list` before passing `--label dependencies` |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `e2e/package-lock.json` resolved `playwright-core` from `https://ms-feed-25.pkgs.visualstudio.com/...` instead of `https://registry.npmjs.org/` | ✅ Fixed: removed `e2e/node_modules` and `e2e/package-lock.json`, regenerated against `https://registry.npmjs.org/`, verified 0 non-npmjs URLs and 0 `sha1-` hashes across both lockfiles, and re-ran `npm --prefix e2e ci` |
| 2 | Medium | `upstream-drift.yml` interpolated `DEFAULT_BRANCH`, `COMPARE_STATUS`, and `AHEAD_BY` without validation/URL-encoding | ✅ Fixed: validated `DEFAULT_BRANCH` (`^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`) and URL-encoded via `jq -sRr '@uri'`; validated `COMPARE_STATUS` (`^[a-z]+$`) and `AHEAD_BY` (`^[0-9]+$`) |
| 3 | Low | `ci.yml` ESLint watch item for modified upstream files; skip `*D*` deleted paths in `git status --porcelain -uall` | ✅ Skipped `*D*` paths; ESLint scope will be verified on the live PR CI run |
| 4 | Low | `upstream-drift.yml` used `--limit 100`, selected unused `behind_by`, and left `/tmp/patch.err` behind | ✅ Fixed: raised to `--limit 1000`, dropped `behind_by`, discarded stderr cleanly |
| 5 | Low | Failure `page.screenshot(...)` calls in `e2e/e2e.mjs` and `e2e/drawings.mjs` had no timeout | ✅ Fixed: added `timeout: 10000` |
| 6 | Low | `Assert-ArrayEqual` in `scripts/test-scripts.ps1` joined elements with `|` | ✅ Fixed: compares `.Count` and elements individually with `-cne` |
| 7 | Low | `CONTRIBUTING.md` heading mentioned lint without noting it runs in `ci.yml` | ✅ Fixed: clarified in `CONTRIBUTING.md` |

Live-CI follow-up (PR #13, run `52832699347`):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `return ,$values` in `scripts/common.ps1` wrapped empty arrays so `@(ConvertFrom-DigOutput ...)` / `@(Resolve-DnsRecord ...)` reported `.Count -eq 1` | ✅ Fixed: removed unary `,` returns across `ConvertFrom-DigOutput`, `ConvertFrom-NslookupOutput`, and `Resolve-DnsRecord`; wrapped multi-item expectations with `@(...)` in `scripts/test-scripts.ps1` |
| 2 | High | Excalidraw pauses `localStorage` saves (`LocalData.pauseSave("collaboration")`) during live collab, so `e2e/e2e.mjs` timed out waiting on `localStorage` even though `e2e-fail-B.png` showed the synced shape rendered; `Escape` also left the collab modal open on `A` | ✅ Fixed: granted clipboard permissions and added `countCollabElements` / `waitForCollabElements` via Excalidraw's clipboard serializer, and dismissed `.Modal__background` reliably after reading `roomLink` |

## Round 10 — GHCR prebuilt images and optional zero-ACR deployment (2026-12-30)

Implemented GitHub Issue #3: conditional ACR provisioning (`deployRegistry` in
`infra/main.bicep`, isolated `infra/modules/acrPullRole.bicep`, empty
`registries: []` in `infra/app.bicep`), `.github/workflows/release.yml`
(reusing `ci.yml` via `workflow_call`, signed SLSA provenance via
`actions/attest-build-provenance`), and safe `Resolve-ImageDeploymentConfig`
mode handling in `scripts/common.ps1`, `scripts/2-deploy-infra.ps1`, and
`scripts/deploy-all.ps1`.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Single `-ImageTag sha256:...` cannot apply to two distinct images (`excalidraw-web` and `excalidraw-backend`) | ✅ Fixed: `-ImageTag` is tag-only; digest pinning uses explicit paired `-WebImageDigest` and `-BackendImageDigest` |
| 2 | High | Up-front `Save-State @{}` before Stage 1 would misclassify a failed first prebuilt deploy as legacy `'acr'` | ✅ Fixed: persists `imageSource` (and `prebuiltImagePrefix`) up-front; persists `imageTag`/digests only after Stage 3 succeeds |
| 3 | High | Reruns on an existing `'prebuilt'` stack without `-UsePrebuiltImages` must inherit `'prebuilt'`, not error as a mode switch | ✅ Fixed: inherits saved mode unless `-UsePrebuiltImages` is explicitly bound with a conflicting value; also checks `-SkipBuild` against prefix/digest changes |
| 4 | High | PowerShell `[bool]` passed to `az --parameters deployRegistry=$bool` serializes as capitalized `True`/`False` | ✅ Fixed: passes explicit lowercase `'true'` / `'false'` |
| 5 | High | `docker/metadata-action` defaults to publishing `:latest`, `type=sha` is 7 chars, and unconstrained `release_tag` risks spoofing/injection | ✅ Fixed: replaced with explicit validated tag generation in `validate-ref` (semver tag + `sha-<12char>`, NO `:latest`), restricted `workflow_dispatch` to `refs/heads/main`, added non-cancelling `concurrency` |
| 6 | High | Newly published GHCR packages under personal accounts default to private, causing anonymous ACA pulls to fail with 401 | ✅ Documented one-time Public visibility switch in `docs/deployment.md` and added `--type system` logs to script 2's failure hint |
| 7 | Medium | PowerShell `-match` is case-insensitive; prefix/digest regexes need `-cmatch` and stricter OCI path checks | ✅ Fixed: uses `-cmatch` / `-cnotmatch` / `-cne` with strict lowercase DNS+OCI path regex |
| 8 | Medium | Duplicating `ci.yml` into one sequential `verify` job risks timeouts and drift | ✅ Fixed: added `workflow_call:` to `ci.yml` and reused it from `release.yml` |
| 9 | Medium | BuildKit unsigned provenance adds `unknown/unknown` index manifest; `attest-build-provenance` defaults to `push-to-registry: false` | ✅ Fixed: `provenance: false` / `sbom: false` on Buildx pushes, `push-to-registry: true` on attestations, documented `gh attestation verify` |
| 10 | Medium | Bicep `BCP318` warnings on conditional module outputs and offline ARM assertions | ✅ Fixed: uses `!` null-forgiving operator, fails CI on any Bicep stderr warning, builds `acrPullRole.bicep`, and asserts ARM JSON conditions + `AcrPull` GUID parity |
| 11 | Medium | `deploy-all.ps1` should forward `-UsePrebuiltImages` via `$PSBoundParameters` and fail fast before mutating Entra ID | ✅ Fixed: validates via `Resolve-ImageDeploymentConfig` before script 1 and forwards all image flags when bound |
| 12 | Low | Script 2 summary printed `$loginServer/excalidraw-{web,backend}:$tag` | ✅ Fixed: prints resolved `$webImage` and `$backendImage` |
| 13 | Low | Verify new Action SHA pins are dereferenced commit SHAs | ✅ Verified via GitHub API tag dereference (`docker/login-action`, `actions/attest-build-provenance`) |
| 14 | Low | Centralize default `-PrebuiltImagePrefix` (`ghcr.io/azebro`) | ✅ Fixed in `scripts/common.ps1` |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Medium | `-SkipBuild` allowed switching between tag mode and digest mode on an existing prebuilt stack | ✅ Fixed in `scripts/common.ps1` and covered in `scripts/test-scripts.ps1` |
| 2 | Medium | Empty `-ImageTag ""` fell through into the digest branch with a misleading error | ✅ Fixed: rejects empty/whitespace `-ImageTag` before digest handling |
| 3 | Medium | `prebuiltImagePrefix` was written up-front even on upgrades (typo'd upgrade could pair new prefix with old tag) | ✅ Fixed: only seeded up-front on first prebuilt deploy; always written in Stage 3 |
| 4 | Medium | `ci.yml` `cancel-in-progress` cancelled tag-triggered `verify` runs when invoked via `workflow_call` from `release.yml` | ✅ Fixed: added `&& !startsWith(github.ref, 'refs/tags/')` |
| 5 | Medium | `BoundParams` used `[hashtable]` instead of `[System.Collections.IDictionary]`; missing `PSBoundParameters` wrapper and digest/empty-tag tests | ✅ Fixed in `scripts/common.ps1` and `scripts/test-scripts.ps1` |
| 6 | Low | Use `\z` (not `$`) in prefix/tag/digest regexes, `-cin` for `imageSource`, hint paired digests if `sha256:` passed to `-ImageTag`, tighten semver regex, attest backend immediately after push, assert conditional `main.bicep` outputs, and align docs (`README.md`, `docs/deployment.md`) | ✅ Fixed |

## Round 11 — Optional custom domain and Entra security group assignment (2026-12-30)

Implemented GitHub Issue #4: optional `-CustomDomain` across scripts 1, 2,
and `deploy-all.ps1` (with clean one-way upgrade from default ACA hostname to
a custom domain), live custom-domain unbind guard for empty domains, and
idempotent `-AdditionalGroups` assignment with security-enabled validation
and actionable Entra ID P1/P2 error handling.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | `Invoke-Az` drops `stderr`, hiding Graph 400/403 license details from `Format-GroupAssignmentError` | ✅ Fixed: added `Invoke-AzRestWithOutput` (`$PSNativeCommandUseErrorActionPreference = $false`, captures `2>&1`) |
| 2 | High | Skipping live `customDomains` check when `$CustomDomain` is empty could silently unbind a manually bound domain; `Resolve-CustomDomainBinding` rejected empty `$Domain` | ✅ Fixed: script 2 always runs `az containerapp list`; `Resolve-CustomDomainBinding` accepts `[AllowEmptyString()]` and throws if any domain is bound |
| 3 | High | Non-security-enabled groups fail with HTTP 400 and would be misdiagnosed as a Free-tier license error | ✅ Fixed: queries `securityEnabled` for both GUID and display-name lookups; `Resolve-GroupLookupResult` rejects non-security-enabled groups and lists IDs on ambiguity |
| 4 | High | Broad `400`/`403`/`group` heuristic in `Format-GroupAssignmentError` could mask real permission errors | ✅ Fixed: preserves raw error verbatim; distinguishes explicit license errors from generic 400/403 (mentions both Entra Free and permissions) |
| 5 | High | `deploy-all.ps1` fail-fast validation must permit upgrading `'' -> domain` before Step 1 while blocking mismatches and unbound domain when Entra already has one | ✅ Fixed via `Resolve-CustomDomainConfig -SkipEntraCheck` |
| 6 | High | Null `web.redirectUris` in script 2 or passing `--web-redirect-uris` with empty URI in script 1 | ✅ Fixed: filters blank URIs in script 2; omits `--web-redirect-uris` entirely in script 1 when `$redirectUri` is empty |
| 7 | Medium | Parameter name `$Matches` collides with PowerShell automatic variable | ✅ Fixed: renamed to `$Groups` |
| 8 | Medium | Single source of truth for `CustomDomain` + strict hostname validation (reject empty bound, IPv4, wildcards, ports, >63-char labels) | ✅ Fixed: removed `CustomDomain` from `$identityParams` in script 2; added `Resolve-NormalizedCustomDomain` and inherited `$state.customDomain` before default `$DisplayName` in script 1 |
| 9 | Medium | Input trimming, pre-mutation resolution, case-insensitive dedup, and `@odata.nextLink` pagination safety | ✅ Fixed: trims/rejects blank entries, resolves all users/groups before POSTing, uses case-insensitive `HashSet`, validates `https://graph.microsoft.com/` nextLink host with 100-page cap, filters default app role |
| 10 | Medium | `3-configure-custom-domain.ps1` should fail fast offline if `customDomain` is empty | ✅ Fixed before `Set-TargetSubscription` with copy-pasteable upgrade commands |
| 11 | Low | UX labels, `[AllowNull()][AllowEmptyString()]` on helpers, and docs noting no nested groups | ✅ Fixed across scripts and docs |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Failed/typo'd custom-domain upgrade (`'' -> <domain>`) was persisted up-front in `scripts/2-deploy-infra.ps1` before Stage 3 succeeded | ✅ Fixed: keeps `$savedDomainForState` until Stage 3 succeeds, then persists `customDomain` |
| 2 | Medium | `Resolve-CustomDomainConfig -SkipEntraCheck` skipped Entra/saved mismatch checks before Step 1 mutated Entra ID | ✅ Fixed: checks both `$entra -cne $effective` and `$saved -and -not $entra` under `-SkipEntraCheck`, with tests |
| 3 | Medium | Group-assignment failure after creating the app/SP left `entra-app.local.json` unwritten (risking duplicate app on retry) | ✅ Fixed: persists `appId`/`servicePrincipalId` right after SP setup and checks `clientSecret` non-empty in script 2 |
| 4 | Medium | `docs/architecture.md` still said `-CustomDomain` was mandatory on every run | ✅ Fixed |
| 5 | Low | Duplicate assertion & missing edge-case tests in `test-scripts.ps1`, `-SubscriptionId <id>` missing in one error hint, null `$updatedState` interpolation in `deploy-all.ps1` | ✅ Fixed |

## Round 12 — Modularize CloudDrawings frontend, user badge, sign-out, and keepalive flush (2026-12-31)

Implemented GitHub Issue #5: split the 2,000-line `CloudDrawings.tsx` into
focused modules under `web/cloud-drawings/excalidraw-app/components/cloud-drawings/`
(leaving `app-integration.patch` untouched), added `GET /api/v2/me` user
display and safe **Sign out** in both the dialog header and Main Menu,
surfaced autosave status in `CloudDrawingsMenuItem` for mobile viewports,
and added the ExcaliDash-inspired `fetch(..., { keepalive: true })` flush
for small scenes (≤ 56 KiB UTF-8) with startup ETag reconciliation.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | `keepalive: true` PUT completing after unload advances server ETag while `localStorage` keeps `baseEtag`, causing a false `412 Conflict` on next load | ✅ Fixed: persists `excalidraw-azure-pending-keepalive` (`id`, `baseEtag`, `signature`, `byteLength`, `hash`) before firing keepalive PUT and reconciles via payload hash on startup |
| 2 | High | Sign-out cleared only `ACTIVE_CLOUD_DRAWING_STORAGE_KEY`, leaving `excalidraw` / `excalidraw-state` in `localStorage` on shared browsers (and upstream unload flush can re-write the in-memory scene) | ✅ Fixed: resets in-memory scene and clears `excalidraw` / `excalidraw-state` after flush/confirm, before navigating to `/.auth/logout` |
| 3 | High | Placing JSX SVG icons in `.ts` (`cloudDrawingsAtoms.ts`) breaks `tsc`/Vite | ✅ Fixed: extracted icons to `cloudDrawingsIcons.tsx` and helpers to `cloudDrawingsHelpers.ts` |
| 4 | High | `beforeunload` queued extra re-saves when only `savingRef` was active, `finally` dropped `keepalive: true` on queued saves, and shared 64 KiB keepalive quota rejection delayed saves 15s | ✅ Fixed: guarded `saveNow({ keepalive: true })` on `timerRef.current !== null`, added `resaveKeepaliveRef`, and added visible-online non-keepalive retry fallback |
| 5 | Medium | Unconditional `new TextEncoder().encode(sceneJSON)` allocates multi-MB buffers on unload for large scenes | ✅ Fixed: short-circuits on `sceneJSON.length > KEEPALIVE_MAX_BYTES` before encoding |
| 6 | Medium | Sign-out exception could wedge `signingOutRef`, dialog actions could race sign-out, `/api/v2/me` failure must not hide Sign out, and `signOutActionAtom` churned on renders | ✅ Fixed: `navigating` guard in `finally`, `effectiveBusy = busy \|\| signingOut`, always-rendered Sign out with `Signed in` fallback, stable `signOutRef` registration |
| 7 | Medium | Narrow-width Main Menu / 375px mobile dialog layout risks clipping long status labels or UPNs; verify `MainMenu.Item` props/CSS | ✅ Fixed: verified `DropdownMenuItem.tsx` / `DropdownMenu.scss`, added flex/ellipsis rules, and tested at `375×812` |
| 8 | Medium | Bare `visibilitychange` E2E test cannot distinguish `keepalive: true` from existing flush or verify reload reconciliation | ✅ Fixed: instrumented `window.fetch` in `e2e/drawings.mjs` sections 19–20 to assert `keepalive` boolean, reload reconciliation, genuine conflict detection, and sign-out cleanup |
| 9 | Low | `getCurrentUser()` should validate `id` and trim `name`; collapse `updateCloudDrawing` optional params into `opts` | ✅ Fixed in `data/cloudDrawings.ts` |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Startup keepalive reconciliation `GET` ran without holding `savingRef.current`, allowing concurrent `saveNow()` to hit a false `412` and leave `blockedRef.current = true` stuck in `conflict` | ✅ Fixed: holds `savingRef.current` across startup reconciliation and drains queued `resaveRef` / `resaveKeepaliveRef` afterward |
| 2 | Medium | `saveNow()`, `detach()`, `markBaseline()`, and `resolveConflict()` called `savePendingKeepalive(null)` unconditionally, risking wiping another tab's unreconciled marker | ✅ Fixed: added `clearPendingKeepaliveIf(id, baseEtag?)` and retained markers across transient network errors (`status === 0`) |
| 3 | Medium | `CloudDrawingsMenuItem` fallback when `signOutAction === null` navigated to `LOGOUT_URL` without clearing `excalidraw` / `excalidraw-state` | ✅ Fixed: disabled Main Menu Sign out while `!signOutAction` so sign-out always runs the full flush + reset + cleanup path |
| 4 | Medium | `appState.name` could be re-written into `excalidraw-state` on sign-out unload, and E2E didn't assert `excalidraw-state` | ✅ Fixed: resets `appState: { name: DEFAULT_NAME }` before removing `localStorage` keys and asserts `excalidraw-state` in `e2e/drawings.mjs` 20b/20c |
| 5 | Medium | `updateCloudDrawing` fallback retry comment inaccurately claimed `If-Match` is idempotent; a dropped keepalive response followed by retry returns `412` | ✅ Fixed: updated comment and verifies a retry `412` against the exact payload hash before throwing `412` |
| 6 | Low | `normalizeEtag` didn't strip whitespace or weak `W/` prefix | ✅ Fixed: shared `normalizeEtag` helper in `cloudDrawings.ts` |
| 7 | Low | Startup reconciliation permanently skipped if `isLoading` was true at `1500ms` | ✅ Fixed: bounded retry loop (up to 10 × 500ms) |
| 8 | Low | `TextEncoder().encode()` ran up to 3× per keepalive flush; hash comment inaccurately described `h2` as pure FNV-1a | ✅ Fixed: added `prepareKeepalivePayload()` (single encode, passed via `opts.keepalivePayload`) and corrected comment |
| 9 | Low | Long `"Empty - not saved"` menu status could crowd a narrow Main Menu | ✅ Fixed: allowed `.CloudDrawingsMenuItem__status` to shrink and truncate with ellipsis |
| 10 | Low | `void props.onSignOut()` could swallow an unexpected rejection silently | ✅ Fixed: added `catch` toast in `signOut()` |
| 11 | Low | Fixed `waitForTimeout(3000)` in E2E reload reconciliation and missing multi-byte UTF-8 threshold test | ✅ Fixed: switched to `waitForFunction` on `excalidraw-azure-pending-keepalive === null` and added `Keepalive UTF8` (25,000 CJK chars = 75,000 bytes) test |
| 12 | Low | `loadPendingKeepalive()` didn't check `Number.isSafeInteger(byteLength) && byteLength >= 0`; `useCloudAutosave.ts` (>1,000 lines) is a future split candidate | ✅ Fixed integer check; 📝 future split noted |
| 13 | Low | Pre-existing minor nits (`decodeURIComponent` in `e2e/proxy.mjs`, trigger tooltip on `empty`, `blob.text()` round-trip, `FilledButton` aria-disabled styling) | 📝 Accepted as pre-existing / non-blocking |

## Round 13 — Search, sort, duplicate, inline rename, ZIP backup export/import, and canvas append (2026-12-31)

Implemented GitHub Issue #6: added `POST /api/v2/me/drawings/<id>/duplicate`,
zero-dependency clean-room MIT PKZIP writer/reader (`data/zipBackup.ts`),
safe non-overlapping canvas append (`components/cloud-drawings/appendScene.ts`),
modular dialog components (`DrawingRow.tsx`, `BackupImportPreview.tsx`,
`FileDropActionDialog.tsx`), search/sort/storage summary/inline rename,
Vitest overlay unit tests wired into `ci.yml`, and E2E sections 21–24.
(`app-integration.patch` remained untouched.)

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Append calling `loadFromBlob` re-dispatches `excalidraw-azure:scene-file-loaded` and self-aborts | ✅ Fixed: adds `blob` to `ownBlobsRef` before calling `loadFromBlob` |
| 2 | Critical | `FileDropActionDialog` mounted inside `if (!isOpen) return null` never renders when My drawings is closed | ✅ Fixed: mounted independently in `CloudDrawings.tsx`, resolves `false` on unmount/Esc |
| 3 | Critical | Append breaks fractional indices, tombstones, `groupIds`, colliding `fileId`s, and negative arrow/rotated bounds | ✅ Fixed in `appendScene.ts` (`getCommonBounds`, unconditional ID/group remapping, tombstone guard, `fileId` dataURL dedup, `syncInvalidIndicesImmutable`) + Vitest |
| 4 | High | `duplicateDrawing` left open `blob.stream` unguarded across two index reads, missed `blob.length < 0` | ✅ Fixed: single-read `workspaces.assignmentForDuplicate`, `blob.length < 0` guard, immediate `noopError` listener, `ctx.heldBytes` set immediately |
| 5 | High | UTF-16 surrogate pair split in `" (copy)"` / `" (imported)"` throws `URIError` → HTTP 500 | ✅ Fixed via `truncateUtf16Safe` in `api.js` and `zipBackup.ts` + backend unit test |
| 6 | High | ZIP reader LFH vs CD `extraLen`, bit-3 Data Descriptor, spoofed EOCD in comments, ZIP64/multi-disk, deflate-bomb single write, fatal UTF-8 | ✅ Fixed: CD sizes, LFH offsets, EOCD commentLen + CDH sig verification, 64 KiB streaming deflate caps, fatal `TextDecoder`, CRC-32 check |
| 7 | High | `"Personal/"` folder collision, `._*` AppleDouble self-skip, NFD/NFC mismatch, `deleteMode: "delete"` workspace, prototype pollution | ✅ Fixed: reserved folder dedup, strip leading dots, Windows reserved names, NFC normalization, `deleteMode` fallback, `Map`/`Set` everywhere |
| 8 | High | Inline rename `Escape` closes `<Dialog>`, `draggable` blocks selection, `Enter` + `onBlur` double-PATCHes | ✅ Fixed in `DrawingRow.tsx` (`draggable={!busy && !isEditing}`, `settledRef`, `stopImmediatePropagation` + `escapeSuppressedRef`) |
| 9 | Medium | `FileDropActionDialog` vs Excalidraw loading overlay; redundant second `window.confirm` when unlinked | ✅ Fixed: z-index above overlay (visually verified), unlinked warning shown in dialog |
| 10 | Medium | ZIP export `versionMadeBy = 20`, Blob assembly, deferred `revokeObjectURL`, flush before export/duplicate, close guard during backup | ✅ Fixed |
| 11 | Medium | Standalone file bounds, intra-import collisions, 50-workspace cap policy, `409` race, manifest/unlisted entries | ✅ Fixed in `zipBackup.ts` |
| 12 | Medium | Search selection pruning, auto-expand collapsed groups on search, mobile row layout, omit summary while loading | ✅ Fixed |
| 13 | Medium | Verify `DecompressionStream` TS lib and split `CloudDrawingsDialog.tsx` | ✅ Fixed: verified `dom` lib in `tsconfig.json`; extracted `DrawingRow`, `BackupImportPreview`, `FileDropActionDialog` |
| 14 | Low | Update E2E step #6 for inline rename and add unit tests for ZIP binary/security edge cases | ✅ Fixed in `e2e/drawings.mjs`, `zipBackup.test.ts`, `appendScene.test.ts` |
| 15 | Low | Deterministic `Name (A–Z)` sort tiebreak and docs/review updates | ✅ Fixed |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `duplicateDrawing` `finally` removed `noopError` listener before calling `blob.stream.destroy()` (async error crash risk) | ✅ Fixed: keeps `noopError` attached when `!consumed` + regression test |
| 2 | High | `appendScene.ts` fell back to raw imported IDs for dangling `boundElements`, `startBinding`, `endBinding`, and `fileId` | ✅ Fixed: filters/nulls dangling references + regression test |
| 3 | High | Final `FilledButton` `disabled` cleanup in `BackupImportPreview.tsx` needed rebuild/typecheck/E2E verification | ✅ Verified `disabled?: boolean` in `FilledButton.tsx` and re-ran full build/lint/test/E2E |
| 4 | Medium | Missing `'close'` handler on `blob.stream` in `duplicateDrawing` could leak `UploadBudget` | ✅ Fixed: rejects on premature `'close'` + regression test |
| 5 | Medium | `maxTotalBytes` was not aggregated across multiple selected ZIP archives/files | ✅ Fixed: single running `totalDecodedBytes` budget + unit test |
| 6 | Medium | Inflate cap omitted `cd.uncompressedSize`, inflating lying headers up to 32 MiB | ✅ Fixed: `Math.min(uncompressedSize, entryLimit, remaining)` + unit test |
| 7 | Medium | `flushActiveIfPending()` resolved silently when active drawing was blocked/unsaved before duplicate or ZIP export | ✅ Fixed: returns sync boolean and prompts before duplicating/exporting a stale server copy |
| 8 | Medium | E2E step #22 comment claimed pending-edit flush coverage without opening `alphaDoc` | ✅ Fixed: opens `alphaDoc`, draws mid-debounce, duplicates, asserts flushed element |
| 9 | Low | Duplicate `item.path` in `manifest.json` produced duplicate import candidates | ✅ Fixed: checks `consumed.has(item.path)` + unit test |
| 10 | Low | `executeBackupImport` swallowed non-409 `createWorkspace` errors | ✅ Fixed: tracks per-workspace error details and short-circuits on `401` |
| 11 | Low | Concurrent file drop during async `confirmLeavingCanvas()` in `handleFileDropReplace` | ✅ Fixed: guarded with `fileDropBusyRef` |
| 12 | Low | `appendScene.ts` copied unreferenced image files from `importedFiles` | ✅ Fixed: filters by referenced `fileId`s + regression test |
| 13 | Low | Pre-existing `normalizeName` NFC note & `req.resume()` on `/duplicate` | 📝 Accepted (nginx enforces 64 MiB body ceiling; pre-existing `normalizeName`) |
| 14 | Low | UI/a11y polish (`setNotice` after `refresh()`, `…and N more`, `role="status"`, row `aria-label`/`title`, cancel rename on Delete `onMouseDown`, NFC search, `760px` wrap breakpoint) | ✅ Fixed |
| 15 | Low | `docs/architecture.md` `Future work` still listed `search` | ✅ Fixed |
| 16 | Low | Regression tests for async destroy error, premature close, `assignNew` failure cleanup, lying CDH, aggregate ZIP cap, duplicate manifest path, dangling refs | ✅ Fixed |

## Round 14 — In-app version history and trash restore (2026-12-31)

Implemented GitHub Issue #7: extended `backend/src/blobStore.js` (Azure +
in-memory store matching Blob versioning + soft-delete semantics),
`workspaces.js` (`restoreDrawing` under `withUserLock`), and `api.js`
(5 endpoints under `/api/v2/me` with strict calendar-validated `versionId`,
normalized ETag fast-fail + canonical `If-Match`, `UploadBudget` reuse),
added Azurite `--accountConfigAsJson '{"isBlobVersioningEnabled":true}'`
in CI/docs, built modular frontend views (`versionHistoryHelpers.ts`,
`VersionPreviewCanvas.tsx`, `VersionHistoryView.tsx`, `TrashView.tsx`,
3-tab toolbar in `CloudDrawingsDialog.tsx`), added Vitest + backend +
Azurite + E2E coverage (sections 25–27), and left
`web/cloud-drawings/app-integration.patch` untouched.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `assignmentForRestore` must persist cleanup of stale/deleting workspace assignments, not just return `null` | ✅ Fixed: persists deletion inside `updateIndex` / `withUserLock` |
| 2 | High | Active-drawing version restore: stale ETag after flush, conflict deadlock, and autosave race | ✅ Fixed in `useCloudAutosave.ts` (`restoreVersion` holds `savingRef`, picks post-flush or fresh ETag, reloads & clears `resaveRef`) |
| 3 | High | `deletedAt` nullability mismatch between `createMemoryStore()` and real Azure/Azurite versioned deletes | ✅ Fixed: `deletedAt: string | null`, memory store demotes with `deleted: false, deletedAt: null`, `TrashView` falls back to `Last edited` |
| 4 | High | "Open as new copy" double `confirmLeavingCanvas()` prompt and deleting-workspace `409` | ✅ Fixed: single confirm, checks active non-deleting workspace, loads blob directly |
| 5 | High | `VersionPreviewCanvas` passing raw `JSON.parse` to `exportToCanvas` without `restore()` or error fallback | ✅ Fixed: validates & runs `restoreElements`/`restoreAppState`, handles errors, zeroes canvas on cleanup |
| 6 | High | Unbounded memory in `listDeleted` & `listVersions` and eager Trash fetch | ✅ Fixed: single-pass O(distinct blobs) `listDeleted`, bounded top-50 `listVersions`, lazy Trash fetch on tab open |
| 7 | Medium | `VERSION_ID_RE` accepted invalid calendar dates; lexicographical sorting broke on varying fractional digits | ✅ Fixed: `Date.UTC` round-trip check in `parseVersionId` + `normalizeVersionIdKey` |
| 8 | Medium | Restore/undelete edge cases (normalized `If-Match`, null guard on expiring version, memory-store `readBuffer`, testing `client.undelete()`) | ✅ Fixed + mocked Azure container unit tests |
| 9 | Medium | CI Vitest file list hardcoded; E2E Trash must locate drawing by ID | ✅ Fixed in `.github/workflows/ci.yml` and `e2e/drawings.mjs` |
| 10 | Medium | Generic 404 rewritten to `"The drawing no longer exists."` | ✅ Fixed: returns `"Version not found"` / `"Deleted drawing not found"` |
| 11 | Medium | `AbortError` can reject `res.text()`; list requests need cancellation too | ✅ Fixed in `data/cloudDrawings.ts` and views |
| 12 | Medium | Dialog vertical budget, close guard during mutation, disable Restore on current version, mobile check | ✅ Fixed: hides intro/save form in History, `size="wide"`, blocks close during `mutationInFlight`, E2E 375×812 |
| 13 | Low | Redundant `exists()` + `listVersions()` round-trip | ✅ Fixed: `listVersions` returns `{ exists, versions }` |
| 14 | Low | Trailing-slash parity on collection routes and `X-Drawing-Name` hygiene | ✅ Fixed |
| 15 | Low | Retention & workspace copy accuracy (`at least 30 days`) | ✅ Fixed |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `restoreTrashDrawing` ran `store.undelete` outside `withUserLock`, risking re-deletion by a concurrent workspace delete retry | ✅ Fixed: added `workspaces.restoreDrawing(userId, id, undeleteFn)` under `withUserLock` + gated concurrency test |
| 2 | High | `VersionHistoryView` burst toggle `|| group.older.some(...)` prevented collapsing the burst containing the selected version | ✅ Fixed: auto-expands initial burst in load effect instead of overriding toggle + E2E collapse/re-expand check |
| 3 | Medium | Partial-failure state desync and dropped `resaveRef` in `restoreVersion` if reload fails after server restore succeeds | ✅ Fixed: surfaces conflict/toast on reload failure and drains `resaveRef` when restore failed before commit |
| 4 | Medium | `openVersionAsCopy` created server copy before validating/loading `sceneText` | ✅ Fixed: runs `loadFromBlob` before `createCloudDrawing` |
| 5 | Medium | `restoreDrawingVersion` passed unnormalized `If-Match` to Azure Blob Storage | ✅ Fixed: forwards canonical `current.etag` (or `"*"`) + unit test |
| 6 | Medium | `undelete` called `client.undelete()` before checking `drawingLimitBytes` | ✅ Fixed: added `assertAllowed(contentLength)` guard before `client.undelete()` |
| 7 | Medium | Docs drift (`docs/architecture.md` `Future work` still listed `version history`; `CONTRIBUTING.md` omitted Azurite versioning flag) | ✅ Fixed |
| 8 | Low | `TrashView` dropped keyboard focus when a restored row unmounted | ✅ Fixed: focuses `role="status"` notice after restore |
| 9 | Low | `VersionHistoryView` / `VersionPreviewCanvas` minor a11y (`aria-label`, `role="alert"` on error, clear dialog notice/error on Back) | ✅ Fixed |
| 10 | Low | Dark-mode `#fff` on `--color-primary` contrast & pre-existing `button:disabled { cursor: wait; }` | 📝 Noted as pre-existing / visual check clean |
| 11 | Low | `localDayKey` fallback order mismatch (`updatedAt \|\| versionId` vs `versionId \|\| updatedAt`) | ✅ Fixed |
| 12 | Low | Document why `!candidate.deleted` wins over `versionId` in `isBetterDeletedCandidate` | ✅ Fixed |
| 13 | Low | Extra test coverage: weak/unquoted `If-Match`, `restoreDrawing` lock serialization, `formatDayLabel` & invalid dates, E2E burst collapse/expand | ✅ Fixed |

## Round 15 — Cloud-synced Excalidraw shape libraries per user (2026-12-31)

Implemented GitHub Issue #8: added `GET`/`PUT /api/v2/me/library` backed by
`users/<oid>/library.json` (≤10 MiB via `LIBRARY_LIMIT_BYTES`, ≤5,000 items,
`UploadBudget`, `If-Match` / `If-None-Match: *` concurrency), pure sync/merge
module (`data/cloudLibrary.ts` + Vitest tests in CI), stateful
`CloudLibraryAdapter` + `useCloudLibrarySync` replacing
`LibraryIndexedDBAdapter` (with minimal `app-integration.patch` removing
`syncData`'s direct IDB overwrite and `LibraryLocalStorageMigrationAdapter`),
fail-closed `web/Dockerfile` grep gate, sign-out cleanup in
`useCloudAutosave.ts`, and E2E scenarios 28–31.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Multi-tab `localStorage` `syncMeta` + IDB race wipes sibling-tab edits or overwrites cloud | ✅ Fixed: `load({ source: "save" })` always reads IDB; monotonic `seq` + Web Locks (`navigator.locks`) |
| 2 | Critical | Upstream `App.tsx` `syncData` (~line 555) bypasses `CloudLibraryAdapter` and pushes raw IDB | ✅ Fixed via `app-integration.patch` removing `syncData`'s IDB load block |
| 3 | High | Async `suppressSave` flag races with `AdapterTransaction.queue` (loop or cloud wipe on sign-out) | ✅ Fixed: empty-delta no-op suppression + terminal `signedOut = true` gate |
| 4 | High | `firstSync` `If-None-Match: *` `412` race or interrupted initial PUT drops local items | ✅ Fixed: persists `contributedIds` (`dirty: true`) before PUT; `firstSync: true` merge when `etag === null` |
| 5 | High | Startup race between `#addLibrary=` URL import and `load({ source: "load" })` | ✅ Fixed: `initialLoadPromise` gate + early `pendingUrlImport` capture |
| 6 | High | Shared-browser user-switch & sign-out privacy/data-loss gaps (`excalidraw-library`, offline switch, IDB await) | ✅ Fixed: persists `userId` immediately, wipes legacy key, prompts unsaved & awaits IDB wipe before logout |
| 7 | High | Unacknowledged `keepalive` unload PUT replays stale deltas + 64 KiB quota contention | ✅ Fixed: `pendingKeepalive` payload-hash reconciliation + visible-online non-keepalive retry |
| 8 | Medium | `ifNotExists` returns `false`, hardcoded 412 message, `req.resume()` on early throws, `limits.library` default | ✅ Fixed in `blobStore.js`, `api.js`, `server.js` |
| 9 | Medium | Drawing-specific error copy, `adapter.load` never throws, no 15s retry on 4xx | ✅ Fixed in `cloudLibrary.ts` and `cloudLibraryAdapter.ts` |
| 10 | Medium | Separate state fingerprint from content-equivalence deduplication | ✅ Fixed: `libraryItemFingerprint` + origin-normalized `libraryItemContentKey` |
| 11 | Medium | `412` retry exhaustion & cross-device visibility refresh | ✅ Fixed: preserves `dirty` + 30s throttled `visibilitychange` check |
| 12 | Low | `web/Dockerfile` grep gate, docs, and expanded test plan | ✅ Fixed |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | First-sync local library wiped if `GET /api/v2/me/library` fails once on startup | ✅ Fixed: added `initialized: boolean` to `LibrarySyncMeta` (preserved `false` on error, set `true` only after clean reconcile) |
| 2 | High | In-flight cloud responses after sign-out could re-populate `localStorage`/IDB | ✅ Fixed: added `if (signedOut) return` after every async boundary before writing storage |
| 3 | High | Cross-tab races in `reconcileOnStartup`, `checkRemoteLibraryIfVisible`, and 412 merge branch | ✅ Fixed: Web Lock around commit phases, re-read `syncMeta` before writing, preserve `seq`, bump revision on visibility sync |
| 4 | High | Legacy `LibraryLocalStorageMigrationAdapter` could leak `excalidraw-library` across users before wipe | ✅ Fixed: removed `migrationAdapter` from `app-integration.patch` + non-empty legacy seed in E2E #31 |
| 5 | Medium | Expired sign-in (`401`) on startup exposed previous local IDB shapes | ✅ Fixed: returns `[]` when `getCurrentUser()` fails with `401` |
| 6 | Medium | `getCloudLibrary()` coerced malformed non-array `libraryItems` JSON to `[]` | ✅ Fixed: throws `CloudLibraryError` (and rejects missing `ETag`) |
| 7 | Medium | `flushCloudLibraryNow({ keepalive: true })` dropped `keepalive` on queued reflush; `signOut()` could falsely prompt during follow-up flush | ✅ Fixed: tracks `reflushKeepalive`; `signOut()` loops flush while `hasPendingLibraryChanges()` |
| 8 | Medium | `libraryItemContentKey` omitted `name` for non-empty items | ✅ Fixed: includes `name: item.name ?? ""` + unit test |
| 9 | Medium | `putLibrary` extra `getProperties` round-trip for strong ETags & buffering 10 MiB before stale 412 | ✅ Fixed: pre-checks `ifNoneMatch`/non-strong `ifMatch` and forwards strong quoted ETags directly |
| 10 | Low | Unused `markPendingLibraryUrlImport` export | ✅ Removed |
| 11 | Low | `pendingKeepalive` not cleared on `400`/`413`/`401` | ✅ Fixed |
| 12 | Low | `pendingUrlImport` sticky on failed/cancelled `#addLibrary=` | 📝 Noted (clears on next save) |
| 13 | Low | `onStorage` did not await `initialLoadPromise` or check `signedOut` | ✅ Fixed |
| 14 | Low | `stableJson` CPU note for near-5,000-item libraries | 📝 Noted as acceptable for typical personal libraries |
| 15 | Low | Missing/empty `ETag` header in `getCloudLibrary()` | ✅ Fixed (throws `CloudLibraryError`) |
| 16 | Low | E2E cleanup: no-op `evaluate`, assert IDB empty after sign-out, non-empty legacy `excalidraw-library` seed | ✅ Fixed in `e2e/drawings.mjs` |
| 17 | Low | Additional unit test coverage | ✅ Added `name` in `libraryItemContentKey` test (backend 45/45, Azurite OK, Vitest 26/26) |
| 18 | Low | `README.md` `How it works → My drawings` omitted version history & cloud shape libraries | ✅ Fixed |

## Round 16 — Drawing thumbnails in My drawings (2027-01-01)

Implemented GitHub Issue #9: added `GET`/`PUT /api/v2/me/drawings/<id>/thumbnail`
backed by `users/<oid>/thumbnails/<id>` (optional PNG/WebP ≤256 KiB via
`THUMBNAIL_LIMIT_BYTES`, magic-byte + dimension validation, `ETag` +
`If-None-Match` → `304`, `nosniff`, sandbox CSP, best-effort copy on
duplicate and cleanup on delete/workspace delete/version restore),
preserved `contentType` across `blobStore.js`, added pure
`thumbnailCache.ts` (shared ref-counted `BlobHandle`, LRU, `304` reuse,
concurrency limit, `subscribe()`, `ThumbnailUploadScheduler` with
`AbortSignal`), `thumbnailGenerator.ts`, `DrawingThumbnail.tsx` (shared
`IntersectionObserver` strictly scoped to the dialog scroll container),
List / Grid toggle in `CloudDrawingsDialog.tsx` + `DrawingRow.tsx`,
unit/Azurite/Vitest/E2E coverage (scenarios 32–33), and left
`web/cloud-drawings/app-integration.patch` untouched.

Decision review (before implementation):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `exportToBlob` inherits `appState.exportEmbedScene` and `appState.exportScale` | ✅ Fixed: explicitly passes `exportEmbedScene: false` and `exportScale: 1` |
| 2 | High | `ThumbnailCache` lacked change subscriptions and `seed()` raced with in-flight `load()` | ✅ Fixed: added `subscribe(drawingId, listener)`, per-`drawingId` generation counter, and in-flight abort in `seed()` |
| 3 | High | `304 Not Modified` promotion had use-after-revoke & `refCount` ownership bug | ✅ Fixed: shared ref-counted `BlobHandle` retained by cache entries, UI, and conditional `304` fetches |
| 4 | High | `fetchDrawingThumbnail` mixed `cache: "no-cache"` with manual `If-None-Match` | ✅ Fixed: uses `cache: opts?.ifNoneMatch ? "no-store" : "no-cache"` |
| 5 | High | Unload/keepalive guard checked `!useKeepalive` instead of `!opts.keepalive`, and `signOut` could schedule a thumbnail | ✅ Fixed: gates on `!opts.keepalive && !signingOutRef.current && !document.hidden` and cancels/clears in `signOut()` |
| 6 | High | Missing upload cancellation (`AbortSignal`) before destructive mutations (`restoreVersion`, `remove`, `removeWorkspace`) | ✅ Fixed: `AbortSignal` threaded through `ThumbnailUploadScheduler` -> `uploadDrawingThumbnail`; cancels before mutations and clears in `finally` |
| 7 | High | `IntersectionObserver` `scrollRoot === null` race on tab switch & permanent latch on ETag change | ✅ Fixed: never observes/loads when `scrollRoot === null`; tracks live intersection and disconnects empty observers |
| 8 | Medium | Magic-byte sniffing allowed truncated headers / decompression bombs; `store.exists` ran before `Content-Type` check | ✅ Fixed: validates `Content-Type` synchronously first; checks PNG 33-byte IHDR + `[1, 4096]` dims and WebP 20-byte RIFF size |
| 9 | Medium | `matchesIfNoneMatch` empty-header edge case & defense-in-depth CSP header | ✅ Fixed: skips empty tokens / empty target; emits `Content-Security-Policy: default-src 'none'; sandbox` on 200 and 304 |
| 10 | Medium | Permanent caching of `404` and unspecified transient error handling | ✅ Fixed: 60 s TTL on `"missing"` entries; transient errors never cached as `"missing"` |
| 11 | Medium | Transparent `viewBackgroundColor` breaks dark-mode legibility | ✅ Fixed: maps `!rawBg \|\| rawBg === "transparent"` to `"#ffffff"` + bordered neutral thumbnail frame |
| 12 | Medium | Grid layout wrapper, `<img>` native drag hijack, clickable preview, `TrashView` class collision, and mobile 375×812 overflow | ✅ Fixed: `.CloudDrawingsDialog__group-items--grid`, thumbnail inside `.CloudDrawingsDialog__item-open` with `draggable={false}`, scoped `--scroll` modifier, and mobile CSS rules |
| 13 | Medium | Concurrency queue cancellation on unmount & React 18 StrictMode reusability | ✅ Fixed: drops cancelled queued tasks immediately; `clear()`/`cancelAll()` leave instances reusable |
| 14 | Low | Main-thread yield before `exportToBlob` & narrow server-side TOCTOU orphan window | ✅ Fixed: macrotask yield on `immediate` schedules; TOCTOU note documented in `docs/architecture.md` |
| 15 | Low | Test coverage gaps across backend, frontend unit, and E2E suites | ✅ Fixed across `server.test.js`, `azurite.integration.mjs`, `thumbnailCache.test.ts`, and `e2e/drawings.mjs` |

Code review (before pushing PR):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `detectThumbnailMime` in `backend/src/api.js` validated PNG IHDR dimensions (`[1, 4096]`) but did not validate WebP bitstream headers or dimensions | ✅ Fixed: validates `chunkSize` + dimensions `[1, 4096]` for `VP8 ` (keyframe + `0x9d 0x01 0x2a`), `VP8L` (`0x2f` + 14-bit w/h), and `VP8X` (24-bit w/h), plus unit tests |
| 2 | Medium | `DrawingThumbnail.tsx` microtask race could render a revoked `BlobHandle` URL if eviction/`seed()`/`clear()` ran before `.then()` executed | ✅ Fixed: `retainHandle()` and `setHeldHandle()` return `boolean`; `DrawingThumbnail` skips `setRenderState("ready")` if handle is revoked |
| 3 | Medium | Post-cancel `immediate: true` schedule in `ThumbnailUploadScheduler` lost `immediate` while `state.running === true` and got throttled ~10 s | ✅ Fixed: tracks `pendingImmediate` and resets `lastStartedAt = 0` inside `cancel()`, with regression test |
| 4 | Low | `signOut()` called `cancelAll()` after library flush rather than before; `resetSignedOut()` was never invoked | ✅ Fixed: calls `cancelAll()` right after `confirmLeavingCanvas("signout")` succeeds and `resetSignedOut()` inside `retry()` |
| 5 | Low | Transient fetch errors mapped to `data-thumbnail-state="missing"` and dropped previously held handle | ✅ Fixed: keeps valid held handle on transient `"error"` and exposes `"error"` state while rendering placeholder |
| 6 | Low | Grid-view checkbox lacked a backing surface over dark thumbnail corners | ✅ Fixed: added `--island-bg-color` backing and subtle shadow on `.CloudDrawingsDialog__item--grid .CloudDrawingsDialog__item-select` |
| 7 | Low | Targeted test gaps (WebP dimension rejections, `UploadBudget` 503 on `PUT /thumbnail`, workspace thumbnail delete fault injection, `cancel()` + immediate, `resetSignedOut()`, scrolled-in `naturalWidth > 0`) | ✅ Fixed across `server.test.js`, `thumbnailCache.test.ts`, and `e2e/drawings.mjs` |
| 8 | Low | `docs/architecture.md` described `cache: "no-store"` unconditionally instead of `"no-store"` with `If-None-Match` and `"no-cache"` on uncached fetches | ✅ Fixed |

## Round 17 — Wave 0: Node 26 upgrade, dev CVE overrides, and roadmap tracker (2027-01-01)

Tagged and released `v1.1.0` (`ccc0a90`), synced GitHub Project #20 (`#1`–`#9`
Done, `#10`/`#19`/`#20`/`#21` Ready, `#11` Backlog), added `tasks/plan.md` and
`tasks/todo.md`, upgraded `backend/Dockerfile` (`node:26-alpine`),
`web/Dockerfile` (`node:26-bookworm` + pinned `yarn@1.22.22`), and
`.github/workflows/ci.yml` (`node-version: 26`), and added dev-only overrides
for Dependabot alerts `#1` (`uuid`) and `#2`
(`@opentelemetry/instrumentation-http`) in `backend/package.json` /
`backend/package-lock.json`.

Code review (before committing):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `backend/package-lock.json` resolved 5 overridden packages through host `~/.npmrc` proxy (`ms-feed-25.pkgs.visualstudio.com`) with `sha1-` hashes instead of `https://registry.npmjs.org/` with `sha512-` | ✅ Fixed: regenerated cleanly inside `node:26-alpine` (npm 11) with `--registry=https://registry.npmjs.org` and verified 0 non-`npmjs.org` URLs and 0 `sha1-` hashes |
| 2 | High | `tasks/plan.md` and `tasks/todo.md` included live deployment identifiers (`draw.zebrowski.ai`, `ca-excalidraw-vfmxxw`), contradicting `CONTRIBUTING.md` public-repo hygiene | ✅ Fixed: replaced with placeholders (`draw.example.com`, `<container-app>`) |
| 3 | Medium | Stale `Node 24` references remained in `docs/architecture.md` (Mermaid diagram and Components table) and `CONTRIBUTING.md` | ✅ Fixed: updated to Node 26 (keeping `Node.js 22+` compatibility note) |
| 4 | Medium | Global unscoped `overrides` in `backend/package.json` would silently apply to future production deps; `uuid@11` / `instrumentation-http@0.222` needed clean dev-only scoping | ✅ Fixed: deeply scoped under `overrides.azurite.{@azure/ms-rest-js,sequelize,applicationinsights.@azure/monitor-opentelemetry}` and re-verified with npm 11, `npm audit`, 48/48 tests, and Azurite integration |
| 5 | Low | `web/Dockerfile` `npm install -g yarn@1.22.22` did not pass `--ignore-scripts` | ✅ Fixed: added `--ignore-scripts` (verified `yarn@1.22.22` only has a silenced `preinstall.js` check) |
| 6 | Low | `backend/package.json` `engines.node` remained `">=22"` | 📝 Kept intentionally for local Node 22/24 dev compatibility; documented in `CONTRIBUTING.md` |
| 7 | Low | `tasks/todo.md` clarity gaps: clarify `PRs #17, #18, #22–#25`, list `CONTRIBUTING.md` in Slice 0.2, add lockfile `registry.npmjs.org`/`sha512-` verification | ✅ Fixed |
| 8 | Low | Historical Round 1 references in `docs/design-review.md` and `-ImageTag v1.0.0` examples in `README.md` / `docs/deployment.md` | 📝 Historical Round 1 left as-is (superseded by Round 17); `v1.0.0` examples noted for follow-up |

## Round 18 — Passwordless Easy Auth via Federated Identity Credentials, Issue #10 (2027-01-01)

Default Easy Auth now uses Managed Identity as a Federated Identity Credential
(MI-as-FIC): a Container App secret `override-use-mi-fic-assertion-client-id`
holds the user-assigned identity's client ID, `authConfig` points
`clientSecretSettingName` at it, and script 2 idempotently reconciles an Entra
FIC (`aca-easyauth-uami-<suffix>`) right after Stage 1. Legacy client-secret
mode remains available via `-UseClientSecret`; existing stacks keep their mode
on bare reruns and migrate only with an explicit `-UseClientSecret:$false`.

Decision review (before implementation, independent):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Silent mode switch and local `clientSecret` wipe on existing deployments | ✅ Fixed: `Resolve-EntraAuthMode` infers legacy `clientSecret` mode, inherits saved mode, and never wipes the local secret |
| 2 | High | Secret replacement ordering risks an auth outage during a live mode switch | ✅ Fixed: script 2 adds the target secret and switches `authConfig/current` before `app.bicep` prunes the old secret |
| 3 | High | Hardcoded commercial issuer and audience break sovereign clouds | ✅ Fixed: issuer from `az cloud show` login endpoint; audience mapped per cloud; unknown clouds rejected |
| 4 | High | FIC matching: `(issuer, subject)` collision, immutable `name`, case sensitivity, array serialization | ✅ Fixed: `Get-FederatedCredentialAction` uses `-ceq`, checks `(issuer, subject)` before `name`, omits `name` on update, and `audiences` is `[string[]]` |
| 5 | High | Health gate does not exercise the FIC token exchange | ✅ Mitigated: FIC reconciled before image builds with read-back; post-deploy `authConfig` and identity checks; script 2 instructs a fresh incognito sign-in before deleting legacy secrets |
| 6 | Medium | `@secure()` parameter placed in a Bicep `var` | ✅ Fixed: only the secret name is a `var`; value inlined; zero-stderr `az bicep build` |
| 7 | Medium | Conflicting flags, early persistence, `deploy-all` forwarding | ✅ Fixed in `Resolve-EntraAuthMode` and `deploy-all.ps1` |
| 8 | Medium | Live migration snapshot and `authConfig` update hazards | ✅ Addressed in the live-migration runbook (full `authConfig` PUT, mode-600 snapshots, no identifiers in repo) |
| 9 | Medium | FIC temp-file hygiene, output validation, error diagnostics | ✅ Fixed: `Write-LocalJson` temp file deleted in `finally`, JSON-array validation, `Format-FederatedCredentialError` |
| 10 | Low | Duplicate Graph reads and `keyId` validation for cleanup hints | ✅ Fixed: single `az ad app show`; `Format-LegacySecretCleanupHints` validates GUIDs |
| 11 | Low | CI Bicep assertions and test matrix coverage | ✅ Fixed in `ci.yml` and `scripts/test-scripts.ps1` |

Code review (independent review of merged PR `#27` / `89dd980`, closing pending #6):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | `scripts/2-deploy-infra.ps1`: rollback `PATCH` (`fic -> clientSecret`) is an async ARM LRO (`202`) not waited on before `PUT authConfig` and `app.bicep`, risking a race or `409 ContainerAppOperationInProgress` mid-rollback | ✅ Fixed: polls `GET $appArmUrl` until `properties.provisioningState` leaves `InProgress` and asserts `Succeeded` |
| 2 | High | `scripts/2-deploy-infra.ps1`: `GET authConfigs/current` failed hard on HTTP 404 when a Container App exists without an `authConfig` yet; redundant whitespace branch | ✅ Fixed: uses `Invoke-AzRestWithOutput`, treats genuine `404`/`ResourceNotFound`/`NotFound` as absent `authConfig`, fails closed on all other errors, and removes redundant check |
| 3 | Medium | `scripts/2-deploy-infra.ps1`: rollback `PATCH` replaced `configuration.secrets` with a hardcoded 2-secret list, risking deleting an unrecognized `$liveSecretName` | ✅ Fixed: fails closed unless `$liveSecretName -ceq 'override-use-mi-fic-assertion-client-id'` |
| 4 | Medium | `scripts/2-deploy-infra.ps1`: single immediate FIC read-back could flake on Microsoft Graph eventual consistency | ✅ Fixed: retries up to 5 attempts with 2 s sleep |
| 5 | Medium | `scripts/2-deploy-infra.ps1`: `$PSNativeCommandUseErrorActionPreference = $false` leaked at script scope | ✅ Fixed: moved into `Invoke-AzWithOutput` in `scripts/common.ps1` |
| 6 | Medium | `scripts/1-register-entra-app.ps1`: mid-script checkpoint persisted new `authMode` before role assignments and secret creation succeeded | ✅ Fixed: preserves prior `$state.authMode` in checkpoint and writes `$authConfig.authMode` only at final `Write-LocalJson` |
| 7 | Medium | `scripts/2-deploy-infra.ps1`: unguarded `.PSObject.Properties` dereference on `$liveAuth.properties...registration` | ✅ Fixed: uses PowerShell 7 null-conditional navigation (`?.`) |
| 8 | Low | `scripts/1-register-entra-app.ps1`, `scripts/2-deploy-infra.ps1`: `@($null)` yields `.Count -eq 1` if Graph returns `"passwordCredentials": null` | ✅ Fixed: filters nulls with `Where-Object { $_ }` |
| 9 | Low | `scripts/common.ps1`: `Resolve-FederatedCredentialSpec` did not lowercase `LoginEndpoint` or map `AzureChinaCloud` legacy `login.chinacloudapi.cn` to Entra v2 `login.partner.microsoftonline.cn` | ✅ Fixed |
| 10 | Low | `docs/deployment.md`, `README.md`, `scripts/common.ps1`, `scripts/2-deploy-infra.ps1`, `scripts/test-scripts.ps1`: missing rollback steps, missing `-UseClientSecret` in README rotate row, unstripped `\r`/`\n` & unvalidated `$AppId` in cleanup hints, duplicate `az cloud show`, case-sensitive FIC `name` match, post-deploy secret pruning assertion, `[OutputType]` mismatch, and unit-test gaps | ✅ Fixed |
| 10a | Critical | Re-review: `scripts/2-deploy-infra.ps1` `$liveAuth?.properties...` parsed `$liveAuth?` as an undefined variable in PowerShell (silently skipping the zero-downtime transition), and `?.` is not GA in PS 7.0 | ✅ Fixed: removed all `?.` usage, added PS 7.0-safe `Get-AuthConfigRegistration` helper and explicit property checks with unit tests |
| 10b | Medium | Re-review: bare `404` regex could false-match correlation IDs on `GET authConfigs/current`, and `2>&1` warnings could break `ConvertFrom-Json` | ✅ Fixed: added `Test-ArmNotFoundError` helper (with negative correlation-ID tests) and passed `--only-show-errors` to `Invoke-AzRestWithOutput` |
| 11 | High | **Live migration of the production app and a fresh-incognito sign-in test** | ⏳ Pending: execute after these review fixes are re-reviewed and merged |

## Round 19 — Cloud-synced editor preferences, Issue #21 (2027-01-02)

Adds `GET`/`PUT /api/v2/me/preferences` backed by per-user
`users/<oid>/preferences.json` (`META_LIMIT` 8 KiB, `UploadBudget`, strict
allowlist, canonical JSON, conditional `If-Match`/`If-None-Match: *`) and a
frontend `useCloudPreferences` sync engine wired via a 2-line prop addition
(`appTheme`, `setAppTheme`) in `app-integration.patch`.

Decision review (before implementation, independent):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | Critical | Startup race with Excalidraw async `initializeScene()` (`excalidraw-state`) and shared-browser user-switch leak on `404` | ✅ Fixed: gates startup apply/tracking on `!isLoading`, clears theme/meta/rev on user switch, resets defaults on switched-user `404` without uploading stale state |
| 2 | Critical | Programmatic scene loads & `resetScene()` could overwrite cloud preferences, or applying cloud `gridSize`/`gridStep` could override loaded drawings | ✅ Fixed: programmatic suppression bridge around `openDrawing`, `restoreVersion`, `openVersionAsCopy`, `newDrawingIn`, `startBlank`; skips `gridSize`/`gridStep` when a scene is active; re-applies prefs after `resetScene()` |
| 3 | High | Excalidraw UI toggles `gridModeEnabled`, not `gridSize`/`gridStep` | ✅ Fixed: added optional boolean `gridModeEnabled` to backend allowlist and frontend sync model |
| 4 | High | Sign-out race: `setAppTheme()` `useLayoutEffect` re-writes `excalidraw-theme` after `removeItem`, and `resetScene()` can trigger preference `PUT`s | ✅ Fixed: flushes prefs first, trips terminal `signedOut`, resets `DEFAULT_RESET_APP_STATE` in `updateScene`, skips `setAppTheme()`, removes preference keys before navigation |
| 5 | High | Unload `keepalive` flush lacked serialization, persisted dirty state, and status-`0` fallback retry | ✅ Fixed: mirrors `cloudLibraryAdapter.ts` (`inFlightFlush` + `reflushRequested`, persisted `pendingPatch`/`pendingKeepalive`, visible-online retry) |
| 6 | High | Async `suppressRef` ping-pong across tabs, dirty-field clobbering, and in-flight edit loss | ✅ Fixed: updates `lastObserved` before `setAppTheme`, merges remote underneath `pendingPatch`, subtracts only unchanged sent fields on `200`, uses Web Locks |
| 7 | Medium | Sparse payload semantics, `412` + refetch `404` switching to `If-None-Match: *`, non-retryable `400`/`401`/`413` | ✅ Fixed |
| 8 | Medium | Backend validator hardening (`Object.keys` allowlist against `Set`, `__proto__` safety, `-0` normalization, canonical `size`, `PreconditionFailedError` message, `FONT_FAMILY` check) | ✅ Fixed |
| 9 | Medium | `focus` retry storming & cross-device open-tab sync | ✅ Fixed: deduplicated `inFlightReconcile` + 30 s cooldown on `visibilitychange`/`focus` |
| 10 | Medium | CI Vitest allowlist, Dockerfile fail-closed grep, Azurite integration, docs & E2E coverage | ✅ Fixed |
| 11 | Low | Quiet background error UX & `allowSystemTheme` verification | ✅ Fixed: silent transient retries on offline/5xx |

Code review (before committing):

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | High | Non-canonical `defaultElementStyles` key order broke `keepalive` hash matching in `doesPendingPreferencesKeepaliveMatch` / `putCloudPreferences` | ✅ Fixed: canonicalized top-level + `STYLE_KEYS` order in `serializeEditorPreferences` and hashed canonicalized `remote.preferences` (with out-of-order regression test) |
| 2 | High | `appThemeRef.current = appTheme` on every render could revert remote theme updates, and 150 ms blanket `programmaticDepthRef` could swallow quick user edits | ✅ Fixed: added `expectedRemoteThemeRef`, decoupled `themeMode` tracking from `recordAppStateChange`, and switched suppression release to `rAF + setTimeout(0)` |
| 3 | High | File-open / file-drop / `#room=` loads bypassed suppression (`isLoading: true → false` never re-baselined; file drops didn't notify bridge) | ✅ Fixed: tracks `wasLoadingRef` transition to re-baseline without diffing, and invokes bridge in `onFileLoaded` / `handleFileDropReplace` |
| 4 | Medium | Startup `pendingKeepalive` match wiped live edits made while initial `GET` was in flight | ✅ Fixed: only merges `meta.pendingPatch` after `GET` when `pendingKeepalive` did not match, never wiping live `pendingPatchRef` |
| 5 | Medium | Cross-tab `storage` event dropped during in-flight reconcile, and clean tab could overwrite sibling's persisted `pendingPatch` | ✅ Fixed: added `reconcileAgainRef` follow-up and preserved higher-`seq` same-user `pendingPatch` in `persistMeta()` |
| 6 | Medium | Redundant storage round-trips & precondition-before-validation in `putPreferences` (`412` instead of `400` on malformed JSON) | ✅ Fixed: validates `META_LIMIT` JSON (`readPreferences`) before a single conditional `store.put` |
| 7 | Medium | `401` on startup/reconcile did not halt 30 s `focus`/`visibilitychange` polling | ✅ Fixed: sets `nonRetryableErrorRef = true` on `401` and guards `checkIfVisible` / `onOnline` |
| 8 | Medium | E2E Step 34 lacked frontend `412` merge, shared-browser user-switch isolation, and `excalidraw-state` sign-out checks | ✅ Fixed in `e2e/drawings.mjs` Step 34 |
| 9 | Low | `pagehide` right after `visibilitychange(hidden)` queued redundant `reflushRequested` for the same `seq` | ✅ Fixed: skips duplicate keepalive flush when same-`seq` keepalive flush is already in flight |
| 10 | Low | Leftover no-op `await pB.evaluate(() => null);` in E2E Step 34 | ✅ Fixed |
