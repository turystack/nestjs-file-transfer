import { randomUUID } from 'node:crypto'

import { Contact } from '@acme/contact/entities/contact/contact.entity.js'
import { DataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.entity.js'
import { DataTransferRecord } from '@acme/data-transfer/entities/data-transfer-record/data-transfer-record.entity.js'
import { Global, Module, type Type } from '@nestjs/common'
import { ConfigService } from '@turystack/nestjs-config'
import { ContextModule } from '@turystack/nestjs-context'
import { getRepositoryToken } from '@turystack/nestjs-database'
import { type EventContract, encodePayload } from '@turystack/nestjs-events'
import { Serverless } from '@turystack/nestjs-events/workers'
import { FileTransferModule } from '@turystack/nestjs-file-transfer'
import { csvFormat } from '@turystack/nestjs-file-transfer/csv'
import {
	LOCAL_HTTP_OPTIONS,
	type ObjectUploadServer,
	startObjectUploadServer,
} from '@turystack/nestjs-file-transfer/testing'
import { StorageService } from '@turystack/nestjs-storage'
import type { z } from 'zod'

import { type SentEntry, sentEntries } from './eventbridge.fake.js'
import { FakeStorage } from './fake-storage.js'
import { MemoryTable } from './memory-table.js'
import { E2E_DATABASE_URL, startPostgresTables } from './postgres-tables.js'
import { type SourceServer, startSourceServer } from './source-server.js'
import type { TestTable } from './test-table.js'

import { AcmeWorkersModule } from '../../apps/workers/src/workers.module.js'

export type WorkerOptions = {
	/** Rows per batch: the deadline is checked between batches. */
	batchSize: number
	/** The invocation's budget — 0 stops after the first batch. */
	budgetMilliseconds: number
	/** The handler's closure module, exactly as its lambda imports it. */
	closure: Type
	partSize?: number
	/** How long a job may go unwritten before the sweep requeues it. */
	stalledAfterMilliseconds?: number
}

/**
 * The handler's lambda, booted by `Serverless.create` like the production
 * entry, around the handler's own closure module — handler, use-case, trail,
 * resources. The root is the test's: it registers the same global modules
 * except the three that reach AWS or Postgres, which become tables in memory —
 * or, with `E2E_DATABASE_URL` set, the real database module on
 * that Postgres — a storage that signs against local servers, and EventBridge
 * recorded. The production root (`workers.infra.ts`) is only typechecked here.
 */
export async function startWorker(options: WorkerOptions) {
	const source = await startSourceServer()
	const uploads = await startObjectUploadServer()
	const storage = new FakeStorage(source, uploads)
	const database = E2E_DATABASE_URL
		? await startPostgresTables(E2E_DATABASE_URL)
		: {
				stop: async () => undefined,
				tables: memoryTables(),
			}
	const tables: {
		contact: TestTable<Contact>
		data_transfer_job: TestTable<DataTransferJob>
		data_transfer_record: TestTable<DataTransferRecord>
	} = database.tables

	const infra = [
		{
			provide: ConfigService,
			useValue: new ConfigService({
				DATA_TRANSFER_INVOCATION_BUDGET_MILLISECONDS:
					options.budgetMilliseconds,
				DATA_TRANSFER_STALLED_AFTER_MILLISECONDS:
					options.stalledAfterMilliseconds ?? 20 * 60_000,
			}),
		},
		{
			provide: StorageService,
			useValue: storage,
		},
		...Object.entries(tables).map(([name, table]) => ({
			provide: getRepositoryToken(name),
			useValue: table,
		})),
	]

	@Global()
	@Module({
		exports: infra.map((provider) => provider.provide),
		providers: infra,
	})
	class TestInfraModule {}

	@Module({
		imports: [
			AcmeWorkersModule,
			ContextModule.register(),
			FileTransferModule.register({
				batchSize: options.batchSize,
				formats: [
					csvFormat(),
				],
				http: LOCAL_HTTP_OPTIONS,
				...(options.partSize !== undefined && {
					partSize: options.partSize,
				}),
			}),
			TestInfraModule,
			options.closure,
		],
	})
	class TestLambda {}

	const lambda = Serverless.create(TestLambda)
	const published = sentEntries.length

	return {
		/** Every event this worker published, in order. */
		events: () => sentEntries.slice(published),
		lambda,
		source,
		stop: () =>
			Promise.all([
				stop(source, uploads),
				database.stop(),
			]),
		storage,
		tables,
		uploads,
	}
}

export type Worker = Awaited<ReturnType<typeof startWorker>>

/** A worker's own tables, empty: what every worker gets without a database. */
function memoryTables() {
	return {
		contact: new MemoryTable({
			hydrate: (row: ConstructorParameters<typeof Contact>[0]) =>
				new Contact(row),
			idPrefix: 'cnt',
			name: 'contact',
			primaryKey: 'contact_id',
			softDelete: 'deleted_at',
			unique: [
				[
					'organization_id',
					'email',
				],
				[
					'data_transfer_row_key',
				],
			],
		}),
		data_transfer_job: new MemoryTable({
			hydrate: (row: ConstructorParameters<typeof DataTransferJob>[0]) =>
				new DataTransferJob(row),
			idPrefix: 'dtj',
			name: 'data_transfer_job',
			primaryKey: 'data_transfer_job_id',
			unique: [],
		}),
		data_transfer_record: new MemoryTable({
			hydrate: (row: ConstructorParameters<typeof DataTransferRecord>[0]) =>
				new DataTransferRecord(row),
			idPrefix: 'dtr',
			name: 'data_transfer_record',
			primaryKey: 'data_transfer_record_id',
			unique: [
				[
					'data_transfer_job_id',
					'row_number',
				],
			],
		}),
	}
}

async function stop(source: SourceServer, uploads: ObjectUploadServer) {
	await Promise.all([
		source.close(),
		uploads.close(),
	])
}

/** The bus entry the API publishes when it writes a job. */
export function requestOf<S extends z.ZodType>(
	event: EventContract<string, S>,
	data: z.input<S>,
): SentEntry {
	return {
		Detail: encodePayload(data),
		DetailType: event.name,
		EventBusName: 'test-acme-events',
		Source: 'acme',
	}
}

/** The raw event Lambda receives from the handler's queue: an SQS record holding the bus entry. */
export function sqsEventOf(entry: SentEntry, attempt = 1) {
	return {
		Records: [
			{
				attributes: {
					ApproximateReceiveCount: String(attempt),
				},
				awsRegion: 'us-east-1',
				body: JSON.stringify({
					account: '000000000000',
					detail: JSON.parse(entry.Detail),
					'detail-type': entry.DetailType,
					id: randomUUID(),
					region: 'us-east-1',
					source: entry.Source,
					time: '2026-10-25T12:00:00Z',
					version: '0',
				}),
				eventSource: 'aws:sqs',
				messageId: randomUUID(),
			},
		],
	}
}

/**
 * Delivers `entries` as the handler's queue would, first in first out: every
 * entry the worker publishes for the same event joins the queue, one
 * invocation each, until it is empty. Returns what each invocation answered.
 */
export async function runToEnd(worker: Worker, ...entries: SentEntry[]) {
	const answers: unknown[] = []
	const queue = [
		...entries,
	]

	for (let next = queue.shift(); next; next = queue.shift()) {
		const type = next.DetailType
		const before = worker.events().length

		answers.push(await worker.lambda(sqsEventOf(next), {}))

		queue.push(
			...worker
				.events()
				.slice(before)
				.filter((sent) => sent.DetailType === type),
		)
	}

	return {
		answers,
		invocations: answers.length,
	}
}

/** The payload of a published entry, unwrapped from the envelope. */
export function payloadOf(entry: SentEntry): unknown {
	return (
		JSON.parse(entry.Detail) as {
			json: {
				data: unknown
			}
		}
	).json.data
}

/** The raw event EventBridge Scheduler invokes a `schedule` handler with. */
export function scheduledEvent() {
	return {
		account: '000000000000',
		detail: {},
		'detail-type': 'Scheduled Event',
		id: randomUUID(),
		region: 'us-east-1',
		source: 'aws.scheduler',
		time: '2026-10-25T12:00:00Z',
		version: '0',
	}
}
