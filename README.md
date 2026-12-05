# PDFly

A full-stack, self-hostable PDF SaaS platform featuring **30 PDF tools**, a **Sejda-class In-Place Visual PDF Editor**, multi-language OCR, Office conversions, SEO landing routes, GDPR-aware Google AdSense integration, and hardened worker isolation.

---

## Complete 30-Tool Suite

### Edit & Sign (5)
- **Edit PDF (`/edit-pdf`)** — Hover & click existing PDF text to visually mask & replace words in place, **Global Find & Replace** across pages, clickable external/internal `/Link` annotations, fillable forms & quick marks (`✓`, `✗`, `•`), rubber stamps, shapes (rectangle, ellipse, line, arrow), highlights/underline/strikeout, visual whiteout masking (with direct handoff to `/redact-pdf` for permanent stream removal), sticky notes, zoom (`50%–225%`), undo/redo, page rotation/duplication, and **high-DPI canvas fallback for Unicode / Indic scripts (`₹`, Hindi, etc.)**.
- **Sign PDF (`/sign-pdf`)** — Draw, type, or upload handwritten ink signatures (with automatic white-background removal) and stamp, resize, or copy them across all pages.
- **Page Numbers (`/page-numbers`)** — Header/footer numbering (`Page 1 of N`, `1 / N`, etc.) with custom start number and margins.
- **Header & Footer (`/header-footer`)** — Bates-style running headers & footers supporting `{page}`, `{total}`, and `{date}` variables.
- **Crop PDF (`/crop-pdf`)** — Batch-trim top, bottom, left, and right whitespace margins in points.

### Convert (8)
- **PDF to Word (`/pdf-to-word`)** — Extracts headings, paragraphs, and scanned pages into editable `.docx` documents.
- **PDF to Excel (`/pdf-to-excel`)** — Clusters X/Y text coordinates into structured multi-sheet `.xlsx` spreadsheets.
- **PDF to PowerPoint (`/pdf-to-powerpoint`)** — Renders PDF pages into widescreen `.pptx` presentation decks.
- **Word & Excel to PDF (`/word-to-pdf`)** — Converts `.docx`, `.xlsx`, `.csv`, `.md`, and `.txt` files into paginated PDFs.
- **PDF to JPG / PNG (`/pdf-to-jpg`)** — Exports single images or multi-page `.zip` archives at `96`–`200` DPI.
- **JPG to PDF (`/jpg-to-pdf`)** — Converts JPG, PNG, and WebP images to A4, Letter, or fit-size PDFs.
- **HTML to PDF (`/html-to-pdf`)** — Converts `.html`/`.htm` documents into formatted multi-page PDFs.
- **PDF to Text (`/pdf-to-text`)** — Extracts UTF-8 plain text separated page-by-page.

### Organize (6)
- **Merge PDF (`/merge-pdf`)** — Combine multiple PDFs in custom order.
- **Split PDF (`/split-pdf`)** — Split every page or custom page ranges into separate PDFs (`.zip`).
- **Organize PDF (`/organize-pdf`)** — Custom page sequences (e.g. `3, 1-2, blank, 4`) or 1-click reverse order.
- **Remove Pages (`/remove-pages`)** — Delete unwanted pages/ranges and output a single clean PDF.
- **Extract Pages (`/extract-pages`)** — Extract selected pages in custom order into one PDF.
- **Rotate PDF (`/rotate-pdf`)** — Rotate all or selected pages by 90°/180°/270°.

### Optimize & OCR (5)
- **Compress PDF (`/compress-pdf`)** — Re-encode `/DCTDecode` & `/FlateDecode` image streams (`light`, `balanced`, `strong`, `extreme`) or hit an **exact Target KB limit** (`100 KB`, `200 KB`, `500 KB`, or custom KB).
- **OCR PDF (`/ocr-pdf`)** — `tesseract.js` Optical Character Recognition (`eng`, `hin`, `guj`, `mar`, `tam`, `tel`, `ben`, `spa`, `fra`, `deu`) outputting searchable PDFs (invisible selectable text layer) or `.txt`.
- **Compare PDF (`/compare-pdf`)** — Compares two PDFs page-by-page and generates a color-coded diff report.
- **Repair PDF (`/repair-pdf`)** — Salvages readable page streams from damaged or corrupt-XRef PDFs.
- **PDF to PDF/A (`/pdf-to-pdfa`)** — Route preserved; output generation is **temporarily gated (`503 PDFA_TEMPORARILY_DISABLED`)** pending full font embedding, ICC `/OutputIntents`, and automated `veraPDF` validation.

### PDF Security (6)
- **Protect PDF (`/protect-pdf`)** — Standard 128-bit RC4 (`V=2, R=3`) PDF encryption with open/owner passwords and print/copy permission flags (AES-256 `R=6` planned via QPDF).
- **Unlock PDF (`/unlock-pdf`)** — Preserves lossless vector output on unencrypted PDFs and validates passwords; **blocks silent lossy rasterization (`422 LOSSY_UNLOCK_BLOCKED`)** on encrypted streams pending lossless QPDF integration.
- **Redact PDF (`/redact-pdf`)** — **Hardened permanent redaction** for digital PDFs: reconstructs baselines across split spans & adjacent elements, transforms rotated glyph/form quads via viewport matrices, flattens pages to destroy underlying text streams/metadata/forms, and fails safely (`422`) when targets cannot be located or pages are un-OCRed scans.
- **Watermark PDF (`/watermark-pdf`)** — Diagonal, centered, header/footer, or tiled watermarks with opacity and color controls.
- **Flatten & Grayscale (`/flatten-pdf`)** — Flattens interactive AcroForm fields or locks entire pages as scan-style / grayscale PDFs.
- **Edit / Strip Metadata (`/edit-pdf-metadata`)** — Set Title, Author, Subject & Keywords, or wipe all metadata for privacy.

---

## Architecture & Deployment Modes

PDFly supports **two deployment modes** from the same codebase:

1. **Lite Single-Container Mode (`render.yaml` / Local Dev):**
   - Runs Express API + static React SPA + inline job worker in one process (`QUEUE_DRIVER=memory`, `WORKER_INLINE=true`, `STORAGE_DRIVER=local`, in-memory quotas).
   - Ideal for local development (`npm run dev`) and \$0/low-cost single-container cloud hosts.
2. **Hardened Multi-Container SaaS Mode (`docker-compose.yml`):**
   - Splits `pdfly` (HTTP edge) and `worker` (BullMQ consumer) across **Redis**, **S3-compatible object storage**, **PostgreSQL** (optional accounts & persistent monthly quotas; anonymous usage is always allowed unless `REQUIRE_AUTH_FOR_JOBS=true`), and **ClamAV** (`CLAMAV_REQUIRED=true`).
   - Set `REQUIRE_DURABLE_INFRA=true` so `/api/ready` enforces Redis + S3 + Postgres durability in multi-node production.

---

## Security, Privacy & Compliance

- **Isolated Non-Root Worker:** In `docker-compose.yml`, `worker` runs as UID `1000:1000` with `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, `pids_limit: 256`, and attaches **only** to an `internal: true` Docker network with zero outbound internet access.
- **Hostile File & Decompression-Bomb Defenses:** Enforces central-directory ZIP-bomb inspection on `.docx`/`.xlsx` archives (`413 ARCHIVE_BOMB_DETECTED` on `>600` entries, `>60 MB` uncompressed size, ZIP64 headers, or `>80:1` compression ratios), `sharp` pixel-dimension caps (`36 MP`), PDF page-count ceilings (`300` pages), canvas MediaBox clamps (`4096 px`), and SSRF-free local-only HTML-to-PDF parsing (never executes Office macros or fetches remote URLs).
- **Upload Memory Backpressure & Job Timeouts:** Enforces magic-byte signature validation, per-file (`25 MB`) and total-request (`75 MB`) caps, global concurrent upload byte backpressure (`MAX_INFLIGHT_UPLOAD_MB=180` → `503 Retry-After`), and per-job execution timeouts (`JOB_TIMEOUT_MS=90000`).
- **Fail-Closed Malware Scanning:** When `CLAMAV_HOST` and `CLAMAV_REQUIRED=true` are set, every upload is streamed over `zINSTREAM` to ClamAV; infected files return `422 MALWARE_DETECTED` and scanner outages fail closed (`503`).
- **XSS-Safe Auth, CSRF Guard & Per-Job Tokens:** Account sessions use **`httpOnly; SameSite=Lax` cookies** (`pdfly_session`, `Secure` in production) protected by `Origin` / `Sec-Fetch-Site` CSRF validation on state-mutating cookie requests, plus Argon2-class `scrypt` password hashing (`N=16384`) and login rate limiting. Anonymous jobs use SHA-256 hashed one-time `x-job-token` headers checked via `timingSafeEqual`.
- **1-Click "Delete Now" & Auto-Purge:** Input files are deleted immediately after processing finishes or fails; outputs are purged automatically every `CLEANUP_INTERVAL_MIN` (`JOB_TTL_MIN` retention) **or immediately on user demand via `DELETE /api/jobs/:id` ("Delete from server now")**.
- **CI/CD, SAST & Supply-Chain Security:** Automated GitHub Actions workflow (`.github/workflows/ci.yml` running lint, typecheck, build, test, and Docker build), CodeQL SAST (`.github/workflows/codeql.yml`), Dependabot (`.github/dependabot.yml`), and RFC 9116 `/.well-known/security.txt`.
- **SEO, PWA, Legal (GDPR + India DPDP Act 2023) & AdSense Support:** Installable mobile-first PWA (`manifest.webmanifest`), live 4-stage progress bar, anonymous satisfaction telemetry (`pdfly_tool_feedback_total`), `/privacy` (covering EEA/UK GDPR & India's DPDP Act 2023), `/terms`, `/about`, `/contact`, `/sitemap.xml`, `/robots.txt`, `/ads.txt`, and a GDPR cookie consent banner (`CookieBanner.tsx`) that defaults AdSense slots to non-personalized mode (`data-npa="1"`).

See [RUNBOOK.md](./RUNBOOK.md) for Cloudflare WAF/TLS setup, ClamAV activation, monitoring, and incident response.

---

## Quick Start

```bash
npm install
npm run dev          # Starts API (http://localhost:3001) + Vite web app (http://localhost:5173)
```

### Production Multi-Container Stack (with ClamAV + Postgres + Redis)

```bash
CLAMAV_HOST=clamav CLAMAV_REQUIRED=true \
DATABASE_URL=postgres://pdfly:pdfly@postgres:5432/pdfly \
docker compose --profile av --profile db up --build -d
```

### Verification Scripts

```bash
npm run lint         # ESLint across client & server
npm run typecheck    # Strict TypeScript checks for both workspaces
npm run build        # Production server & Vite client build
npm test             # 50+ Vitest & Supertest integration, security, encryption & redaction tests
```

---

## License

[MIT](./LICENSE)
