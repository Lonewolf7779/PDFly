# PDFly

A self-hostable, SEO-ready PDF SaaS platform with **30 tools** and a **Sejda-class In-Place PDF Editor**:

- **Edit & Sign (5):** **Edit PDF** *(hover & click existing PDF text to edit in place, global Find & Replace, clickable `/Link` annotations, forms, stamps, shapes, whiteout, sticky notes, zoom, undo/redo, Unicode fallback)*, **Sign PDF** *(draw, type or upload ink signatures with auto background removal)*, **Page Numbers**, **Header & Footer / Bates**, **Crop PDF**
- **Convert (8):** **PDF to Word (`.docx`)**, **PDF to Excel (`.xlsx`)**, **PDF to PowerPoint (`.pptx`)**, **Word / Excel / CSV / TXT to PDF**, **PDF to JPG / PNG**, **JPG to PDF**, **HTML to PDF**, **PDF to Text**
- **Organize (6):** **Merge PDF**, **Split PDF**, **Organize PDF** *(custom order, reverse & blank separators)*, **Remove Pages**, **Extract Pages**, **Rotate PDF**
- **Optimize & OCR (5):** **Compress PDF** *(`light` / `balanced` / `strong` / `extreme` + exact **Target KB** limit)*, **OCR PDF** *(`tesseract.js` searchable PDF & text in 5 languages)*, **Compare PDF** *(page-by-page diff report)*, **Repair PDF**, **PDF to PDF/A** *(ISO 19005-1 XMP archival)*
- **PDF Security (6):** **Protect PDF** *(128-bit Standard PDF encryption)*, **Unlock PDF** *(40/128/AES-256 decryption)*, **Redact PDF** *(permanent text-stream destruction + email/phone/ID pattern redaction)*, **Watermark PDF**, **Flatten & Grayscale**, **Edit / Strip Metadata**

All batch/document tools run through an **async job pipeline** (`POST /api/jobs` → worker → storage) as well as synchronous compatibility endpoints, with one-click post-processing tool chaining, 30 dedicated SEO URLs (`/merge-pdf`, `/pdf-to-word`, etc.), `/sitemap.xml`, `/robots.txt`, `/ads.txt`, and optional Google AdSense monetization (`ADSENSE_PUBLISHER_ID`).

No signup, no watermarks, no database. Jobs are anonymous and protected by a per-job owner token.
Inputs are deleted as soon as processing finishes; outputs are deleted after the configured
retention window.

## Architecture

```
Browser
  │  POST /api/jobs (multipart)
  ▼
Web API ──► Storage (local disk or S3-compatible)
  │           inputs/<job>/...
  └──► Queue (Redis/BullMQ, or in-memory for dev)
          │
          ▼
       Worker ──► PDF engine ──► Storage outputs/<job>/...
          │
          └──► Job record (Redis or in-memory)
```

- **Queue:** Redis + BullMQ in production; in-memory queue for local development and tests.
- **Storage:** local filesystem for development and single-host demos; S3-compatible object storage
  for production (AWS S3, Cloudflare R2, MinIO, Backblaze B2, etc.).
- **Worker:** `server/src/worker.ts`; run it as a separate process/container. It never serves HTTP.
- **Ownership:** `POST /api/jobs` returns a one-time `ownerToken`; only its SHA-256 hash is stored.
  Status and download requests must send `x-job-token`.
- **Retention:** inputs are deleted on completion/failure. A cleanup loop removes orphaned inputs
  and expired outputs older than `JOB_TTL_MIN`. Configure an S3 lifecycle rule as a backstop.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, TypeScript, Vite 6, custom CSS |
| Backend | Node 20, Express 5, TypeScript |
| PDF engine | pdf-lib, pdfjs-dist, @napi-rs/canvas, sharp, yazl |
| Jobs | BullMQ + Redis (in-memory driver for dev/tests) |
| Storage | Local filesystem or S3-compatible object storage |
| Safety | helmet, cors, express-rate-limit, zod, multer validation |

## Local development

```bash
npm install
npm run dev
```

- Web app: http://localhost:5173
- API: http://localhost:3001
- Vite proxies `/api` to the Express server.
- Defaults to `QUEUE_DRIVER=memory`, `WORKER_INLINE=true`, `STORAGE_DRIVER=local`, so the API and
  worker run in one process and no Redis/S3 is required.

For a Redis-backed local setup, run `docker compose up --build` instead.

## Production build

Run the web tier and worker as separate processes:

```bash
npm install
npm run build

# Web
NODE_ENV=production PORT=3001 npm start

# Worker (separate process/container)
NODE_ENV=production npm run worker
```

Production requires durable infrastructure:

- `QUEUE_DRIVER=redis`, `REDIS_URL=...`, `WORKER_INLINE=false`
- `STORAGE_DRIVER=s3` plus the `S3_*` variables
- `DATABASE_URL` pointing at Postgres for accounts and usage quotas.
- `REQUIRE_DURABLE_INFRA=true` (default in production) makes `/api/ready` fail unless the queue is
  Redis, storage is S3, and accounts use Postgres.
- Configure `CLAMAV_HOST` and `CLAMAV_REQUIRED=true` so uploads are malware-scanned and readiness
  fails if scanning is unavailable.

## Docker Compose

```bash
docker compose up --build -d
```

This starts the web app, a worker and Redis, with local storage on a shared volume. Optional
profiles add ClamAV (`--profile av`) and Postgres (`--profile db`):

```bash
DATABASE_URL=postgres://pdfly:pdfly@postgres:5432/pdfly \
  docker compose --profile db up --build -d
```

For a real public deployment, use S3-compatible storage and managed Redis/Postgres instead of the
local volumes.

## Malware scanning

Uploads are scanned with ClamAV when `CLAMAV_HOST` is configured. The scanner is fail-closed: infected
files are rejected with `422`, and scanner failures return `503`. Set `CLAMAV_REQUIRED=true` in
production so `/api/ready` fails when scanning is not configured.

An optional ClamAV container is included:

```bash
CLAMAV_HOST=clamav CLAMAV_REQUIRED=true docker compose --profile av up --build -d
```

On Render or other platforms, point `CLAMAV_HOST`/`CLAMAV_PORT` at a managed ClamAV daemon or a
private sidecar.

## Render

The included `render.yaml` defines a web service, a background worker, and Redis. Set the S3
variables (`S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`), `DATABASE_URL`,
`METRICS_TOKEN`, ClamAV settings and `CLIENT_ORIGIN` in the Render dashboard. The web health check is `/api/health`; readiness is
`/api/ready`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | Set to `production` for origin checks and durable-infra checks |
| `PORT` | `3001` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Comma-separated allowed CORS origins in production |
| `TRUST_PROXY` | `1` in production, `false` in development | Trusted reverse-proxy hops |
| `MAX_FILE_SIZE_MB` | `30` | Per-file upload limit |
| `MAX_FILES` | `20` | Maximum files per request |
| `MAX_TOTAL_UPLOAD_MB` | `200` | Total upload limit |
| `RATE_LIMIT_WINDOW_MIN` | `15` | Sync/editor rate-limit window |
| `RATE_LIMIT_MAX` | `40` | Sync/editor requests per IP per window |
| `JOB_CREATE_RATE_LIMIT_MAX` | `30` | Job creations per IP per window |
| `JOB_STATUS_RATE_LIMIT_MAX` | `600` | Status/download requests per IP per window |
| `QUEUE_DRIVER` | `memory` in dev, `redis` in production | Job queue backend |
| `REDIS_URL` | — | Redis connection string |
| `WORKER_INLINE` | `true` when queue is memory | Run the worker inside the web process |
| `WORKER_CONCURRENCY` | `2` | Jobs processed concurrently per worker |
| `JOB_TTL_MIN` | `60` | Job/output retention in minutes |
| `CLEANUP_INTERVAL_MIN` | `10` | Orphan/expired storage cleanup interval |
| `REQUIRE_DURABLE_INFRA` | `true` in production | Readiness fails unless queue=Redis and storage=S3 |
| `STORAGE_DRIVER` | `local` | `local` or `s3` |
| `STORAGE_DIR` | `.data/storage` | Local storage root |
| `S3_BUCKET` | — | Bucket name |
| `S3_REGION` | `auto` | Region (`auto` for R2) |
| `S3_ENDPOINT` | — | Custom endpoint for R2/MinIO/B2 |
| `S3_ACCESS_KEY_ID` | — | Access key |
| `S3_SECRET_ACCESS_KEY` | — | Secret key |
| `S3_FORCE_PATH_STYLE` | `false` | Enable for MinIO-style endpoints |
| `CLAMAV_HOST` | - | ClamAV daemon host; empty disables scanning |
| `CLAMAV_PORT` | `3310` | ClamAV daemon port |
| `CLAMAV_REQUIRED` | `false` | Fail readiness when ClamAV is not configured |
| `CLAMAV_TIMEOUT_MS` | `30000` | ClamAV connect/scan timeout |
| `MAX_CONCURRENT_JOBS` | `2` | Legacy sync-route concurrency |
| `MAX_QUEUED_JOBS` | `20` | Legacy sync-route queue depth |
| `REQUEST_TIMEOUT_MS` | `120000` | Node request timeout |
| `HEADERS_TIMEOUT_MS` | `65000` | Node headers timeout |
| `KEEP_ALIVE_TIMEOUT_MS` | `62000` | Node keep-alive timeout |
| `SHUTDOWN_TIMEOUT_MS` | `15000` | Graceful-shutdown drain timeout |
| `METRICS_ENABLED` | `true` | Expose `/api/metrics` |
| `METRICS_TOKEN` | - | Bearer/`x-metrics-token` token required in production |
| `DATABASE_URL` | - | Postgres connection string; empty uses in-memory accounts |
| `AUTH_SESSION_TTL_HOURS` | `168` | Session lifetime |
| `FREE_MONTHLY_JOB_QUOTA` | `100` | Jobs per subject per calendar month |
| `FREE_MONTHLY_BYTES_QUOTA_MB` | `1000` | Uploaded bytes per subject per calendar month |
| `REQUIRE_AUTH_FOR_JOBS` | `false` | Require a session to create jobs |

## API

### Async jobs (core tools)

`POST /api/jobs` accepts `multipart/form-data`:

| Field | Value |
| --- | --- |
| `tool` | `merge`, `split`, `compress`, `rotate`, `images-to-pdf` |
| `files` | One or more files (`files` field for every tool) |
| options | `mode`, `selection`, `degrees`, `level`, `pageSize`, `orientation`, `margin`, `quality` |

Response `202`:

```json
{
  "job": { "id": "...", "status": "queued", "tool": "merge", "..." : "..." },
  "ownerToken": "one-time-owner-token"
}
```

`GET /api/jobs/:id` and `GET /api/jobs/:id/download` require `x-job-token`. Status is one of
`queued`, `processing`, `completed`, `failed`. Completed jobs include output metadata and a
download URL. Errors are JSON: `{ "error": "message", "code": "BAD_REQUEST" }`.

### Accounts and quotas

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /api/auth/register` | `email`, `password` | `{ user, token }` |
| `POST /api/auth/login` | `email`, `password` | `{ user, token }` |
| `GET /api/auth/me` | `Authorization: Bearer <token>` | `{ user }` |
| `POST /api/auth/logout` | `Authorization: Bearer <token>` | `204` |

Send the session token as `Authorization: Bearer <token>` when creating jobs to associate usage with
your account. Without a token, quotas are keyed by a hash of the client IP. Returning the session
token is required if `REQUIRE_AUTH_FOR_JOBS=true`. The bundled web client stores the token in
`localStorage`, exposes sign-in/register/sign-out in the header, and sends it with job creation.

### Synchronous endpoints

The original endpoints remain available for the editor and compatibility:

| Endpoint | Fields | Response |
| --- | --- | --- |
| `POST /api/edit/render` | `file`, `dpi` (72-150), optional `pages` JSON | JSON with page images, sizes and form fields |
| `POST /api/edit/apply` | `file`, `operations` JSON | `application/pdf` |
| `POST /api/merge` | `files` (2+) | `application/pdf` |
| `POST /api/split` | `file`, `mode=pages\|ranges`, `selection` | `application/zip` |
| `POST /api/compress` | `file`, `level=light\|balanced\|strong` | `application/pdf` |
| `POST /api/rotate` | `file`, `degrees=90\|180\|270`, `selection` | `application/pdf` |
| `POST /api/images-to-pdf` | `files` (1+), `pageSize`, `orientation`, `margin`, `quality` | `application/pdf` |
| `GET /api/health` | — | `{ "status": "ok" }` |
| `GET /api/ready` | — | Readiness JSON with memory, queue, storage, scanner and durability checks |
| `GET /api/metrics` | — | Prometheus text metrics (hidden in production without `METRICS_TOKEN`) |

Page selection syntax: `1`, `1-5`, `8-` (through the last page), or combinations such as
`1-3,5,8-10`. For `ranges` mode, put one range per line; each line becomes its own PDF.

Compression response headers: `X-PDFly-Original-Size`, `X-PDFly-Images-Optimized` and
`X-PDFly-Optimized`. If optimization cannot reduce the size, the original file is returned.

## Editor notes

- Pages are rendered server-side at 72–150 DPI (up to 30 pages per render request); an edited
  document can contain up to 60 pages.
- Annotations, form values and signatures are **flattened** onto the page content, so the output
  is a normal PDF that any viewer can open.
- Form fields are detected from existing AcroForm widgets. Values are drawn with the standard PDF
  fonts (WinAnsi), so non-Latin scripts may not render correctly.
- Cropping uses the PDF CropBox and is non-destructive; the original page content is preserved.

## Security and limits

- File type is checked by MIME/extension **and** magic bytes.
- Uploads are scanned with ClamAV when `CLAMAV_HOST` is set. A configured scanner is fail-closed:
  infected files return `422 MALWARE_DETECTED`; scanner errors return `503 SCAN_UNAVAILABLE`.
- Uploads are buffered in memory with strict per-file, per-request, total-body and field limits.
- IP-based rate limiting, Helmet security headers (including CSP), and restrictive CORS in production.
- Request IDs are returned as `X-Request-Id`; structured JSON logs include request ID, method, path, status and duration.
- Job ownership uses a random token; only its SHA-256 hash is stored. Status/download require the token.
- `/api/metrics` exposes Prometheus counters/histograms and is hidden in production unless a token is
  configured; send `Authorization: Bearer <token>` or `x-metrics-token`.
- Sync PDF work is bounded by a concurrency queue; overload returns `503` with `Retry-After`.
- Node request/headers/keep-alive timeouts and graceful shutdown are configured by environment variables.
- Uploaded PDFs are parsed with password-protected/encrypted documents rejected clearly.
- Output filenames are sanitized; API responses are `no-store`.
- `/api/health` is a liveness probe; `/api/ready` checks memory, queue connectivity, storage health,
  ClamAV health and durable-infrastructure requirements.
- Add a reverse proxy with TLS and, for public deployments, a CDN/WAF in front of the service.

### Public SaaS hardening still required

This repository now has the async queue, object-storage and worker split needed for a SaaS backend,
but it is **not yet a public iLovePDF competitor**. Before opening it to anonymous public traffic:

- Run the worker inside a real sandbox (container/microVM with no network, non-root, CPU/memory/time
  limits). A separate worker process is not a security sandbox by itself.
- Add CDR (content disarm/reconstruction), a hostile-PDF corpus, and fuzz/load test suites.
- Add Stripe billing, API keys, WAF and global abuse controls.
- Add tracing/alerts/SLOs, dashboards, incident runbooks, backups and a status page.
- Add ToS, privacy policy, GDPR/DPA, retention/deletion guarantees and support processes.
- Add OCR, conversions, protect/unlock, redact, watermark, compare, repair, batch and real e-sign
  before claiming feature parity.

## Scripts

```bash
npm run dev          # API + Vite dev server (inline worker)
npm run dev:worker   # Worker only, for Redis-backed development
npm run build        # Compile server and client
npm start            # Serve built app + API
npm run worker       # Run the compiled worker
npm test             # 35 API, accounts, queue, metrics, storage, scan and async-job tests
npm run typecheck    # TypeScript checks for both workspaces
npm run lint         # ESLint
```

## Project layout

```
client/   React + Vite frontend
server/
  src/
    pipeline/   Async jobs: options, store, queue, processor, cleanup
    routes/     Upload validation and HTTP handlers
    services/   PDF operations and compression
    utils/      Filename, signature, page-range and ZIP helpers
    storage.ts  Local/S3 storage abstraction
    worker.ts   Background worker entrypoint
    logger.ts   Structured JSON logging
  tests/        Supertest integration tests
```
