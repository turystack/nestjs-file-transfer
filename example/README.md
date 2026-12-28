# Reference worker — Data Transfer on SQS → Lambda

A worker built on `@turystack/nestjs-file-transfer`, in the shape of a Turystack monorepo: the Data Transfer domain reduced to its two tables, one resource (`contact`), one Lambda per event, and the sweep that requeues a stalled job. It is not published: `files` ships `dist` only, and the lib's build, typecheck and tests read `src` only.

```text
apps/workers/src/
  data-transfer/import-requested.handler.ts      @Handler + closure module + Serverless.create
  data-transfer/export-requested.handler.ts
  data-transfer/requeue-stalled-jobs.handler.ts  schedule: requeues jobs nobody wrote for too long
  data-transfer/data-transfer.delivery.ts        deadline (budget) · last delivery (SQS receive count) · resource catalogue
  workers.infra.ts · workers.module.ts · config.schema.ts · storage.contexts.ts
domains/data-transfer/src/
  entities/            job + record
  ports/               trail (records, one upsertMany per batch), upload port (storage multipart), the resource port
  use-cases/           run-import · run-export · requeue-stalled-jobs
domains/contact/src/   the resource: sink upserting by <job>:<row>, a source frozen at the request and narrowed by the job's filters
packages/database · packages/events             tables and event contracts
test/                                           end to end, no AWS
```

## How it runs

1. The API writes the job and publishes `data_transfer.import_requested` (or `export_requested`) with ids only.
2. The handler gives the use-case a deadline (`DATA_TRANSFER_INVOCATION_BUDGET_MILLISECONDS`, 13 of the 15 minutes) and whether this is the queue's last delivery.
3. The use-case reads the job's position and runs one invocation of the lib. It then keeps the new position on the job and publishes the same event again, or closes the job with counts from the records and publishes `import_finished` / `export_ready` — in both cases only if the job is still as it found it (`updated_at`). A delivery that finds the job moved on stops quietly.
4. A terminal failure, or any failure on the last delivery, closes the job `failed` and aborts the export's upload; anything else is rethrown for SQS, after aborting an upload nothing on the job points at.
5. Every 5 minutes the sweep requeues `queued`/`running` jobs not written for `DATA_TRANSFER_STALLED_AFTER_MILLISECONDS` (20 min) — a lost publish, or an invocation killed at the timeout — and adds 1 to `requeue_count`. Past 3 in a row it fails the job with `processing_error` and aborts the export's upload; any move by an invocation resets the count.

`updated_at` is written when an invocation starts, stops and closes the job, never per batch: it is the version each move is guarded by, and an invocation lasts at most 15 minutes, under the sweep's 20.

## Run it

The `@turystack/*` libs and `drizzle-orm`/`pg` come from npm, except this lib, linked (`link:..`) and read from its `dist`. Everything else (`@nestjs/*`, `zod`, `vitest`, `typescript`, `@biomejs/biome`) resolves from the lib's own `node_modules`. From the lib's root — the steps the CI runs:

```bash
pnpm install && pnpm build
pnpm install --dir example --ignore-workspace
cd example
../node_modules/.bin/tsc -p tsconfig.json
../node_modules/.bin/biome check apps domains packages test vitest.config.ts package.json tsconfig.json biome.json
../node_modules/.bin/vitest run test/import-requested.test.ts test/export-requested.test.ts test/requeue-stalled-jobs.test.ts test/postgres-schema.test.ts
```

The tests boot each handler's own module through `Serverless.create` under a test root: tables in memory (`test/support/memory-table.ts`) — or real Postgres, below — a storage that signs against local `node:http` servers (`fake-storage.ts`, `source-server.ts`, the lib's `startObjectUploadServer`), and EventBridge recorded (`eventbridge.fake.ts`, aliased in `vitest.config.ts`). The lambda is invoked with raw SQS and Scheduler events, and every continuation it publishes is delivered back the same way. The production root (`workers.infra.ts`) reaches Postgres and S3, so it is typechecked, not booted.

### Against a real Postgres

With `E2E_DATABASE_URL` set, the same end-to-end tests run on the real `DatabaseModule` (PostgreSQL adapter, the domains' entities and soft delete) instead of the tables in memory; S3, SQS and EventBridge stay faked. Each test file drops and creates the three tables, and every worker starts with them empty — point it at a throwaway database. The DDL is rendered from the Drizzle tables in `packages/database` (`test/support/postgres-schema.ts`): there are no migrations here and no drizzle-kit, and anything it cannot render (a foreign key, an identity column, a partial index) throws; `test/postgres-schema.test.ts` holds it to that. The files run one after another.

```bash
docker run --rm -d --name data-transfer-e2e -p 55499:5432 -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=data_transfer_e2e postgres:14
E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55499/data_transfer_e2e pnpm test:e2e:pg
docker stop data-transfer-e2e
```

Any Postgres 14+ will do, a local `initdb`/`pg_ctl` one included. `test:e2e:pg` refuses to run without the variable. `test:e2e` reads it too: set, it runs on Postgres; unset, in memory.

`example/biome.json` extends the lib's config and turns `useImportType` off: a class injected by its constructor type has to stay a value import, or Nest loses it.
