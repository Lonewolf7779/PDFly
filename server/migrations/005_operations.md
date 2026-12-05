# Directive 005 accounting migration

The PostgreSQL ledger is used when `DATABASE_URL` is configured. The in-memory account and queue drivers support single-process development. Production and external worker startup validate the accounting prerequisites and fail closed.

## Applying locally

1. Drain the old API and workers before cutover. Allow old queued/active jobs to finish or cancel them with the old version. Preserve the existing account, session, usage and artifact stores. Mixing old and new writers leaves their idempotency state independent.
2. Apply `server/migrations/005_operations_up.sql` once to the intended database. The transaction adds tables and indexes. It leaves existing usage totals in place. The existing account startup initializes the usage table for a fresh installation. Start the API before admitting work to a fresh database.
3. Give the API and workers the same `DATABASE_URL`, `REDIS_URL`, `QUEUE_DRIVER=redis`, and `OPERATION_REPLAY_KEY` (32 random bytes encoded as 64 hex characters). Use shared artifact storage. The operation key derives owner capabilities and keys request fingerprints. Rotating it during the replay period invalidates retries. Manage it independently of `JOB_SECRET_KEY`, which protects password transfer. Production requires Redis; a local PostgreSQL development process can use an inline memory queue.
4. Start the new processes and verify health, claim, completion, authorized download, retry at quota and cancellation against the intended services. Old job IDs fall back to the legacy store when no durable operation exists.

## Accounting and delivery

An operation ID also identifies its reservation and async job. Subject, scope and the hash of a bounded idempotency key identify retries. A keyed fingerprint covers ordered file bytes, names and options. An absent key denotes a new request. Submission stages private inputs under a unique candidate ID. A transaction resolves duplicates, checks capacity and quota, increments monthly jobs/bytes, inserts the reservation and records async dispatch intent. An ambiguous commit leaves candidate inputs to expiry cleanup. The dispatcher periodically retries sending stable IDs; a queue acknowledgement alone does not settle anything.

Workers claim a queued row with a fresh attempt ID. A renewable lease fences result publication. Artifacts are written under the attempt ID before a conditional completion transaction publishes a reference. A stale worker can leave a private orphan until cleanup; it cannot publish the reference. Normal completion retains the reserved units. Failure, expiry and cancellation before completion refund the original period's units once. Deleting a completed job removes access and retains the charge. Uncertain database outcomes are reconciled by persisted state. The dispatcher reserves at most eight sends per pending dispatch with bounded backoff. Expired async worker leases can be retried up to three claims. A lost password-bearing claim fails and refunds because password transfer is single-use.

## Synchronous replay

Authenticated replay requires the same user, idempotency key and fingerprint. Anonymous synchronous replay also requires the returned `X-Operation-Token`; anonymous async replay requires the original `X-Job-Token` (the creation response calls it `ownerToken`). IP ownership alone is insufficient. A client that loses the first anonymous response cannot recover its token via a retry. The retry cannot charge twice. An in-progress durable synchronous retry returns 409. An authorized completed retry reads a private response artifact, up to 16 MiB for 15 minutes. Larger completed responses remain chargeable and return 409 on replay. The first successful request still receives its original output. Disconnected synchronous requests propagate cancellation; whether a refund wins is decided by the terminal transaction. Charges or replay state in the development memory driver end when the process exits.

## Rollback

Stop new submissions, drain pending reservations and allow retained rows to expire. Run the reconciler through settlement before shutting it down. Back up the database and artifact storage. The down migration locks both new tables and refuses to drop them while a live operation or replay window remains. It preserves settled usage aggregates. Removing the ledger removes durable job history and replay protection. Restoring the older application reintroduces its process-local accounting limitations. No production migration was executed during development.
