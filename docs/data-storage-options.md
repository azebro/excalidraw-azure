# Data storage options

> **Decision (2026-10-20): Azure Blob Storage with a custom backend.**
> Implemented in `backend/` and `infra/modules/storage.bicep`, and tested
> end-to-end (unit tests, Azurite integration, browser E2E). The
> investigation below is kept for context.

Investigation into what can store Excalidraw data instead of (or as well as)
PostgreSQL. Researched 2026-10-20; prices are UK South retail list prices
(USD, 730 h/month).

## What actually gets stored

Excalidraw encrypts everything **in the browser** before upload. The
decryption key stays in the URL fragment (`#json=<id>,<key>` /
`#room=<id>,<key>`) and is never sent to the server. So the storage
backend only ever handles opaque binary blobs, keyed by ID:

| Namespace | What | Written when |
|---|---|---|
| `SCENES` | Snapshot of a drawing | User clicks **Share → Export to link** |
| `ROOMS` | Latest state of a live-collaboration room | Periodically during a collab session |
| `FILES` | Images embedded in a scene/room (≤ 3 MiB pre-encoding) | Image added to a shared scene / room |

> **Important scope note.** Drawings are auto-saved only in the browser's
> local storage (upstream Excalidraw behaviour) unless they're saved to
> **My drawings**. The tables above cover share links, collaboration rooms
> and their images. My drawings are stored under `users/<oid>/drawings/`
> as plain JSON, with workspaces in `users/<oid>/workspaces.json`; see
> [architecture.md](architecture.md#my-drawings-per-user-cloud-library)
> for their API and security model.

## Storage-backend HTTP API (what any backend must implement)

All bodies are raw bytes (no `Content-Type`), prefix `/api/v2`:

| Method & path | Body | Response |
|---|---|---|
| `POST /scenes/` | IV + ciphertext | `{"id":"<numeric>"}` — **ID must be numeric** |
| `GET /scenes/:id` | – | bytes or 404 |
| `GET /rooms/:roomId` | – | bytes; **404 = new room** |
| `PUT /rooms/:roomId` | IV + ciphertext | `{"id": ...}` (last write wins) |
| `GET /files/:fileId` | – | bytes or 404 |
| `PUT /files/:fileId` | compressed + encrypted image | `{"id": ...}` |
| *kitsteam only:* `GET/PUT /files/{rooms\|shareLinks}/:prefix/:id`, `PATCH …/:id/timestamp`, `GET /health` | | |

## Which databases do the existing backend images support?

| Image | Last published | Runtime | Keyv adapters actually wired | Honours `STORAGE_TTL` |
|---|---|---|---|---|
| `kiliandeca/excalidraw-storage-backend` (original scaffold) | **2022-02-07** | Node 16 (EOL) | mongo, mysql, postgres, redis, sqlite (Keyv 4.0.4) | **No** — data never expires |
| `ghcr.io/kitsteam/excalidraw-storage-backend` | ~2026-10-05 (v0.2.4) | Node 24 | **Postgres only** (README out of date) | Yes — **default 24 h!** Set e.g. `315360000000` |
| `alswl/excalidraw-storage-backend` | 2023-11 | Node | same 5 as kiliandeca (sqlite fixed) | No |

Gotchas for the kiliandeca/Keyv 4 image: URI schemes `rediss://` and
`mongodb+srv://` are **not recognised** (crash at start-up).
Use `redis://host:port?tls=true` / plain `mongodb://` seed lists instead.

Frontends: `kiliandeca/excalidraw` is from **2021-12** (≈5 years behind
upstream). The maintained `ghcr.io/kitsteam/excalidraw` (v0.28.0) is only
compatible with the **kitsteam** backend and bakes URLs in at build time —
its prebuilt image expects sibling hostnames `draw-backend.<domain>` and
`draw-room.<domain>`, so a single-hostname deployment needs a rebuild.

## Azure options compared

| Option | Works with | ~Monthly cost | Scales to zero? | Verdict |
|---|---|---|---|---|
| **Custom backend → Azure Blob Storage** (managed identity) | own code (~100 lines Node), any frontend | **cents** ($0.019/GB + ops) | **Yes** | ✅ Cheapest durable + most robust. Versioning & soft delete. Needs an image build. |
| **Cosmos DB for MongoDB (RU) — free tier** (1000 RU/s + 25 GB free for life, 1 account/subscription) | kiliandeca | **$0** | n/a (free) | ✅ Simplest $0 swap — only `STORAGE_URI` changes. Must enable `EnableMongo16MBDocumentSupport` (images base64 → >2 MB). Server v4.2. Keeps 2021/22 images. |
| Cosmos DB for MongoDB (RU) — serverless | kiliandeca | ~$1–2 | Pay-per-request | ✅ If free tier already used in the subscription. Same caveats. |
| PostgreSQL Flexible B1ms (original scaffold) | kiliandeca, kitsteam | ~$18 (compute $13.87 + 32 GB) | ❌ (stop ≤7 days, start takes minutes) | ⚠️ Works, robust, but the only fixed cost in the stack. |
| Azure Managed Redis Balanced B0 (non-HA) | kiliandeca (`redis://…:10000?tls=true`) | ~$13 | ❌ | ⚠️ No cheaper than Postgres; use Enterprise/non-clustered policy. |
| MySQL Flexible B1s | kiliandeca | ~$9.60 | ❌ | ❌ Keyv creates `value TEXT` (64 KB max) → images/large scenes fail unless you pre-create the table as `LONGTEXT`. |
| Redis (AOF) or SQLite sidecar on Azure Files SMB | kiliandeca (redis) / alswl (sqlite) | pennies | Yes | ⚠️ Hacky: single replica only, SMB locking (`nobrl`, no WAL), ~1 s data-loss window; Microsoft advises against DBs on Azure Files. |
| Azure Cache for Redis Basic C0 | kiliandeca | ~$20 | ❌ | ❌ No persistence; blocked for new customers since 2026-04; retiring 2028. |
| Azure DocumentDB (ex-Cosmos Mongo vCore) free tier | kiliandeca (+ SRV workaround) | $0 | n/a | ❌ Not offered in UK South, `mongodb+srv` breaks Keyv 4, no backups, pauses after 60 days idle. |
| Azure SQL Database free offer | none (no Keyv adapter) | $0 | auto-pause | ❌ Only with a custom backend — and Blob is simpler then. |

Community full-stack alternatives (own frontend + auth, not drop-in):
`BetterAndBetterII/excalidraw-full` (Go; S3/sqlite/filesystem; GitHub
OAuth), **ExcaliDash** (active, dashboard with saved drawings — no confirmed
Blob/S3 support). None write to Azure Blob natively.

## Recommendation

| Goal | Pick |
|---|---|
| **Cheapest durable + most robust (recommended)** | Small custom storage backend on **Azure Blob Storage** with managed identity, paired with a **current** frontend (rebuilt `kitsteam/excalidraw` with single-hostname URLs). Built in GitHub Actions or `az acr build`. Total stack ≈ **$0–5/mo**, fully scale-to-zero, no DB passwords, no stale images. |
| Simplest, no code, $0 | Keep the kiliandeca images, swap Postgres for **Cosmos DB for MongoDB (RU) free tier**. Accepts running 2021/22 images on EOL Node 16. |
| Maintained images, no custom code | **kitsteam backend + kitsteam frontend on Postgres B1ms** (~$18/mo, no scale-to-zero for data). |

Avoid: MySQL, Azure Cache for Redis Basic, DocumentDB free tier, and
Postgres stop/start as a cost-saving trick.

## Migrating existing data out of Postgres/Keyv later

Each Keyv row is `key = "SCENES:<id>"` (or `ROOMS:` / `FILES:`), `value =
{"value":":base64:<b64>","expires":null}`. Strip `:base64:`, base64-decode
and upload as a blob named `<namespace>/<id>`.

## Sources

- kiliandeca backend `package.json`, `src/storage/storage.service.ts`, controllers — gitlab.com/kiliandeca/excalidraw-storage-backend
- kitsteam backend `package.json`, `src/app.module.ts`, `src/storage/storage.service.ts` — github.com/kitsteam/excalidraw-storage-backend
- kitsteam frontend `.env.production`, `excalidraw-app/data/httpStorage.ts` — github.com/kitsteam/excalidraw
- Keyv 4.0.4 adapter map — unpkg.com/keyv@4.0.4/src/index.js
- Cosmos DB Mongo capabilities — learn.microsoft.com/azure/cosmos-db/mongodb/how-to-configure-capabilities
- DocumentDB free tier — learn.microsoft.com/azure/documentdb/free-tier
- Azure Managed Redis — learn.microsoft.com/azure/redis/overview
- Prices — Azure Retail Prices API (prices.azure.com), queried 2026-10-20
