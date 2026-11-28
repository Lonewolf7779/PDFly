# PDFly Production Operations & Security Runbook

## 1. Edge TLS, CDN & WAF (Required Before Public Launch)
Place **Cloudflare (Free or Pro)** or an equivalent WAF/CDN in front of your origin:
1. Enable **Full (Strict) SSL/TLS** and **Always Use HTTPS**.
2. Enable **Bot Fight Mode** and rate-limit `/api/jobs` and `/api/edit/*` at the edge.
3. Set `TRUST_PROXY=1` on the web container so IP rate limiters and hashed anonymous quotas read the true client IP rather than the proxy IP.
4. Set `SITE_URL=https://yourdomain.com` and `CLIENT_ORIGIN=https://yourdomain.com`.

## 2. Worker Sandboxing & Malware Scanning
For high-traffic public deployments using `docker-compose.yml`:
- **Network Isolation:** `worker` attaches exclusively to the `internal-backend` bridge network (`internal: true`), preventing any outbound internet egress if a PDF parser is ever targeted.
- **Container Hardening:** Both `pdfly` and `worker` run as non-root UID `1000:1000`, `read_only: true` root filesystem, `cap_drop: [ALL]`, `no-new-privileges:true`, `pids_limit: 256`, and `mem_limit: 2g`.
- **Mandatory Malware Scanning:** Start the ClamAV profile and enforce fail-closed scanning:
  ```bash
  CLAMAV_HOST=clamav CLAMAV_REQUIRED=true docker compose --profile av --profile db up --build -d
  ```
  When `CLAMAV_REQUIRED=true`, `/api/ready` returns `503` and uploads fail closed (`503 SCAN_UNAVAILABLE`) if `clamd` is unreachable.

## 3. Health Checks, Prometheus Metrics & Uptime Alerts
- **Liveness Probe:** `GET /api/health` → `200 { "status": "ok" }` (configure UptimeRobot / BetterStack every 1–5 min with email/SMS/Slack alerts).
- **Readiness Probe:** `GET /api/ready` → verifies memory RSS, queue connectivity, storage write health, ClamAV `PONG`, and Postgres account store health.
- **Metrics:** Set `METRICS_TOKEN=<random-32-byte-secret>` and scrape `GET /api/metrics` (`Authorization: Bearer <token>`) with Prometheus / Grafana Cloud Free Tier.

## 4. Incident Response
- **Memory Spike / Upload Flood:** Lower `MAX_INFLIGHT_UPLOAD_MB` (default `180`), `MAX_FILE_SIZE_MB` (default `25`), and `JOB_CREATE_RATE_LIMIT_MAX`, and enable Cloudflare "Under Attack Mode".
- **Stuck Worker Queue:** Check `GET /api/ready` and `docker logs pdfly-worker`. Jobs automatically abort after `JOB_TIMEOUT_MS` (`90000` ms) and delete temporary input keys. Restart workers safely with `docker compose restart worker`.
- **Storage Cleanup:** Inputs are deleted immediately upon job completion or failure. Expired outputs are purged every `CLEANUP_INTERVAL_MIN` (`10` min). When using S3/R2, also set a bucket lifecycle rule to expire `inputs/` and `outputs/` after 1 day as a secondary backstop.
