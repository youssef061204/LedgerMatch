# Local preview and deployment

The supported local preview is `http://127.0.0.1:3000`. A hosted deployment requires three running components: the web application, a persistent Node.js worker, and PostgreSQL. A serverless request handler cannot replace the worker. The server version has no public URL. The public demo is a static, browser-only build described in the README; Vercel builds it from `main` using `vercel.json`.

## Reproducible local containers

Install Docker with Compose. Copy `.env.example` to `.env`, set a unique `SESSION_PASSWORD` of at least 32 characters, and retain the local origin/cookie settings. Generate a secret with:

```sh
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 migrate app worker
```

Compose starts PostgreSQL, applies checksum-tracked SQL migrations, then starts the built app and worker. PostgreSQL data persists in the `ledger-data` volume. The local database binds to `127.0.0.1:54329`; the app binds to `127.0.0.1:3000`. `docker compose down` stops the services without removing that volume. Do not add `--volumes` unless discarding all local data is intentional.

To use host Node.js instead, start only the database with `docker compose up -d db`, then follow README install/migrate/build/start instructions and run `npm run worker` in a second terminal. Web and worker processes must use the same `.env` database URL. Browser tests expect the web app and worker to already be running.

## Public demo on Railway

Prices were read from the vendors' own pages on 2026-12-24 for one web service, one always-on worker and PostgreSQL.

| Host | Estimated monthly cost | Notes |
|---|---:|---|
| Railway Hobby | US$5 to US$6.50 | US$5 fee includes US$5 of usage. All three parts in one project. |
| Fly.io | US$5 to US$10 | Cheapest managed PostgreSQL is US$4. |
| Hetzner | from EUR 5.49 | One server you maintain yourself, database included. The cheapest size was unavailable. |
| Render | US$20 | US$7 web, US$7 worker, US$6 PostgreSQL. |

Vercel can host the web part, but its Hobby plan cannot keep a worker running all month. The earlier Vercel and Render plan (commit `0b4229d`) was reverted five minutes after it was made. The commit gives no reason and no deployment logs remain, so the cause is unknown. That plan also used a free Render database that expires, open to every IP address.

1. Create a Railway project with PostgreSQL and two services from this repository, `web` and `worker`.
2. Set the config file path of `web` to `/deploy/railway.web.json` and of `worker` to `/deploy/railway.worker.json`. The web service applies migrations before each release.
3. Generate a domain for `web` only. Set these variables on both services: `DATABASE_URL` (the private URL), a new `SESSION_PASSWORD`, `APP_ORIGIN` (the public https address), `COOKIE_SECURE=true`, `ML_ENABLED=true`, `ML_MODEL_FILE=matcher-v2.json`, `DEMO_SESSION_HOURS=24`, `DEMO_RETENTION_HOURS=24`, `MAX_CSV_MB=1` and `CLIENT_IP_HEADER`.
4. `CLIENT_IP_HEADER` must be a header that the host's proxy overwrites. Confirm that a request sending its own value does not change the visitor being limited.
5. Set a usage limit, then run the browser suite with `PLAYWRIGHT_BASE_URL` set to the public address.

| Protection | Behaviour |
|---|---|
| Isolation | Every visitor gets a separate workspace. |
| Expiry | Sessions end after `DEMO_SESSION_HOURS`. The worker deletes the whole workspace `DEMO_RETENTION_HOURS` later. With that variable unset, nothing is ever deleted. |
| Rate limits | Per visitor: 30 new demos an hour, 60 changes a minute, 300 reads a minute. Overall: 500 new demos an hour. Per workspace: 20 runs an hour. Addresses are stored only as keyed hashes, for about two hours. |
| Health | `/api/health` checks the web service and database. `/api/health/worker` returns 503 when the worker has been silent for a minute or a run has waited over two minutes. |
| Errors | JSON logs with stack traces. A visitor who sees an error also gets a request ID that appears in the log. |

## Hosting checklist

1. Choose hosting that supports a web container, an always-running worker container and PostgreSQL. No paid resources are provisioned by these instructions.
2. Build the repository Docker image. Set the web command to `npm start` and the worker command to `npx tsx src/worker.ts`.
3. Configure `DATABASE_URL` for the hosted PostgreSQL connection. Use the provider's documented TLS configuration and trusted certificates. Set a unique strong `SESSION_PASSWORD`, `APP_ORIGIN=https://your-domain.example` and `COOKIE_SECURE=true` on web and worker. Keep secrets in the hosting secret store.
4. Run `npx tsx scripts/migrate.ts` as a release task before starting the new app/worker version. Migrations use an advisory lock and stored checksums; applied migration files must not be edited.
5. Expose only the web port behind HTTPS. Keep PostgreSQL private. Scale workers only after validating queue locking and database capacity; begin with one worker for this demo.
6. Check application/worker logs, then use an incognito browser to enter the demo, load data, run reconciliation, resolve `PAY-1001`, inspect audit history and download CSV. Confirm a second fresh browser context gets an independent empty workspace. A successful image build alone is not deployment verification.
7. Run the browser suite against the public app by setting `PLAYWRIGHT_BASE_URL` to its HTTPS origin. Record the verified URL and date in the handoff only after the workflow passes there.

## Operational limits

Use synthetic records only. The default Compose database credentials are for loopback-only local development. The demo has no invitation UI or identity recovery. Expired workspaces are deleted only when `DEMO_RETENTION_HOURS` is set. Use a disposable database for integration/benchmark runs; the tests intentionally preserve immutable evidence. Set hosting resource and database-connection limits, backups and access controls appropriate to the intended demo lifetime. CSV exports are bounded by application limits; this is not a streaming accounting archive.

Monitor queue failures and logs when a run is slow or remains queued. The worker must stay running; restarting only the website does not process pending jobs. Queue recovery may repeat work after interruption and must not be described as exactly-once delivery.
