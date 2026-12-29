import { mockDataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.mock.js'
import type { DataTransferRecord } from '@acme/data-transfer/entities/data-transfer-record/data-transfer-record.entity.js'
import { DataTransferImportRequested } from '@acme/events'
import { generateId } from '@turystack/fields/id'
import { afterEach, describe, expect, it } from 'vitest'

import { overlapReads } from './support/overlap.js'
import {
	payloadOf,
	requestOf,
	runToEnd,
	sqsEventOf,
	startWorker,
	type Worker,
} from './support/worker.js'

import { ImportRequestedModule } from '../apps/workers/src/data-transfer/import-requested.handler.js'

/** The roadmap's file: `;`, four rows, three of them refused. */
const CONTACTS_CSV = [
	'nome;email;empresa',
	'Rafael;rafael@northwind.example;Northwind',
	'Ana;ana@;Acme',
	';bia@contoso.example;Contoso',
	'Rafael Silva;rafael@northwind.example;Northwind',
	'',
].join('\r\n')

const SOURCE_KEY = 'organizations/org/data-transfer-source/job/contacts.csv'

/** What the worker recorded for each row — the trail's view, without ids or instants. */
const EXPECTED_RECORDS = [
	{
		errors: [],
		row_number: 1,
		row_values: {
			company: 'Northwind',
			email: 'rafael@northwind.example',
			name: 'Rafael',
		},
		status: 'succeeded',
	},
	{
		errors: [
			{
				code: 'invalid_email',
				column: 'email',
			},
		],
		row_number: 2,
		row_values: {
			company: 'Acme',
			email: 'ana@',
			name: 'Ana',
		},
		status: 'failed',
	},
	{
		errors: [
			{
				code: 'required',
				column: 'name',
			},
		],
		row_number: 3,
		row_values: {
			company: 'Contoso',
			email: 'bia@contoso.example',
			name: '',
		},
		status: 'failed',
	},
	{
		errors: [
			{
				code: 'contact_email_taken',
				column: 'email',
			},
		],
		row_number: 4,
		row_values: {
			company: 'Northwind',
			email: 'rafael@northwind.example',
			name: 'Rafael Silva',
		},
		status: 'failed',
	},
]

let worker: Worker | undefined

afterEach(async () => {
	await worker?.stop()
	worker = undefined
})

async function importWorker(options: {
	batchSize: number
	budgetMilliseconds: number
}) {
	worker = await startWorker({
		...options,
		closure: ImportRequestedModule,
	})
	worker.source.files.set(SOURCE_KEY, new TextEncoder().encode(CONTACTS_CSV))

	const job = mockDataTransferJob({
		direction: 'import',
		file_name: 'contacts.csv',
		format: 'csv',
		mapping: {
			company: 'empresa',
			email: 'email',
			name: 'nome',
		},
		// the sweep requested it twice before: any move by an invocation resets that
		requeue_count: 2,
		source_storage_key: SOURCE_KEY,
	})

	await worker.tables.data_transfer_job.seed([
		{
			...job,
		},
	])

	return {
		job,
		request: requestOf(DataTransferImportRequested, {
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: 'contact',
		}),
		worker,
	}
}

async function recordsOf(worker: Worker) {
	return (await worker.tables.data_transfer_record.all())
		.sort((a, b) => a.row_number - b.row_number)
		.map(trailView)
}

function trailView(record: DataTransferRecord) {
	return {
		errors: record.errors,
		row_number: record.row_number,
		row_values: record.row_values,
		status: record.status,
	}
}

function eventNames(worker: Worker): string[] {
	return worker.events().map((entry) => entry.DetailType)
}

describe('import_requested', () => {
	it('imports the whole file in one invocation: a record for every row, one contact, the job closed with counts from the records', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
		})

		const { answers, invocations } = await runToEnd(worker, request)

		expect(invocations).toBe(1)
		expect(answers).toEqual([
			undefined,
		])
		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS)
		expect(
			(await worker.tables.contact.all()).map((contact) => ({
				company: contact.company,
				data_transfer_row_key: contact.data_transfer_row_key,
				email: contact.email,
				name: contact.name,
				organization_id: contact.organization_id,
			})),
		).toEqual([
			{
				company: 'Northwind',
				data_transfer_row_key: `${job.data_transfer_job_id}:1`,
				email: 'rafael@northwind.example',
				name: 'Rafael',
				organization_id: job.organization_id,
			},
		])

		const stored = await worker.tables.data_transfer_job.findById(
			job.data_transfer_job_id,
		)

		expect(stored).toMatchObject({
			failure_code: null,
			resume_from: null,
			resume_offset: null,
			row_count: 4,
			status: 'succeeded',
		})
		expect(stored?.started_at).toBeInstanceOf(Date)
		expect(stored?.finished_at).toBeInstanceOf(Date)

		expect(eventNames(worker)).toEqual([
			'data_transfer.import_finished',
		])
		expect(payloadOf(worker.events()[0]!)).toEqual({
			counts: {
				failed: 3,
				succeeded: 1,
				total: 4,
			},
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			user_id: job.user_id,
		})
		expect(worker.storage.calls).toEqual([
			{
				input: {
					key: SOURCE_KEY,
				},
				method: 'signDownload',
			},
		])
	})

	it('stops at the deadline, keeps the position on the job, and the continuation reads on by byte range to the same result', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 3,
			budgetMilliseconds: 0,
		})

		const first = await worker.lambda(sqsEventOf(request), {})

		expect(first).toBeUndefined()

		const paused = await worker.tables.data_transfer_job.findById(
			job.data_transfer_job_id,
		)
		const offset = CONTACTS_CSV.indexOf('Rafael Silva')

		expect(paused).toMatchObject({
			requeue_count: 0,
			resume_from: 4,
			resume_offset: offset,
			status: 'running',
		})
		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS.slice(0, 3))
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_requested',
		])
		expect(payloadOf(worker.events()[0]!)).toEqual({
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: 'contact',
		})

		const rest = await runToEnd(worker, worker.events()[0]!)

		expect(rest.invocations).toBe(1)
		expect(worker.source.ranges).toEqual([
			null,
			// a CSV resume reads the header first, then from the row's byte
			null,
			`bytes=${offset}-`,
		])
		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS)
		expect(await worker.tables.contact.size()).toBe(1)
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			resume_from: null,
			resume_offset: null,
			row_count: 4,
			status: 'succeeded',
		})
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_requested',
			'data_transfer.import_finished',
		])
	})

	it("every move of a running job resets the sweep's count: stopping for a continuation and closing alike", async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 1,
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		for (const close of [
			false,
			true,
		]) {
			// the sweep requested the job twice since its last move
			const stored = await worker.tables.data_transfer_job.findById(
				job.data_transfer_job_id,
			)

			await worker.tables.data_transfer_job.seed([
				{
					...stored,
					requeue_count: 2,
				},
			])

			if (close) {
				await runToEnd(worker, worker.events().at(-1)!)
			} else {
				await worker.lambda(sqsEventOf(worker.events().at(-1)!), {})
			}

			expect(
				await worker.tables.data_transfer_job.findById(
					job.data_transfer_job_id,
				),
			).toMatchObject({
				requeue_count: 0,
				status: close ? 'succeeded' : 'running',
			})
		}
	})

	it('a batch run again after a crash writes no second record and no second contact', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 3,
			budgetMilliseconds: 0,
		})

		// The first invocation starts the job, records rows 1–3 and creates the
		// contact, then dies before it can keep its position (the second write).
		worker.tables.data_transfer_job.failNext(
			'updateMany',
			new Error('connection lost'),
			1,
		)

		const crashed = await worker.lambda(sqsEventOf(request), {})

		expect(crashed).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: expect.any(String),
				},
			],
		})
		// one statement for the batch's three records
		expect(worker.tables.data_transfer_record.writes.upsertMany).toBe(1)
		expect(worker.tables.data_transfer_record.upsertedRows).toBe(3)
		expect(worker.tables.contact.writes.upsert).toBe(1)
		expect(eventNames(worker)).toEqual([])

		// SQS delivers the same message again: rows 1–3 run a second time.
		const redelivered = await runToEnd(worker, request)

		expect(redelivered.answers).toEqual([
			undefined,
			undefined,
		])
		// rows 1–3 again, then row 4: two more statements, the same records
		expect(worker.tables.data_transfer_record.writes.upsertMany).toBe(3)
		expect(worker.tables.data_transfer_record.upsertedRows).toBe(7)
		expect(worker.tables.contact.writes.upsert).toBe(2)
		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS)
		expect(await worker.tables.contact.size()).toBe(1)
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_requested',
			'data_transfer.import_finished',
		])
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			row_count: 4,
			status: 'succeeded',
		})
	})

	it('a continuation delivered again mid-chain, late, joins the chain without forking it or failing anything', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 1,
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		const first = worker.events()[0]!

		// first runs (row 2) and asks for the next; then the same first comes
		// back, after the job moved on, while the next is still queued
		await worker.lambda(sqsEventOf(first), {})

		const next = worker.events()[1]!
		const run = await runToEnd(worker, first, next)

		expect(run.answers.every((answer) => answer === undefined)).toBe(true)
		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS)
		expect(await worker.tables.contact.size()).toBe(1)
		expect(
			eventNames(worker).filter(
				(name) => name === 'data_transfer.import_finished',
			),
		).toHaveLength(1)
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: null,
			row_count: 4,
			status: 'succeeded',
		})
	})

	it('two copies of a continuation running at once: one moves the job, the other gives way quietly — on its last attempt too', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 1,
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		const continuation = worker.events()[0]!

		overlapReads(worker.tables.data_transfer_job, 2)

		const answers = await Promise.all([
			worker.lambda(sqsEventOf(continuation), {}),
			worker.lambda(sqsEventOf(continuation, 3), {}),
		])

		expect(answers).toEqual([
			undefined,
			undefined,
		])
		// one continuation for the pair, not two
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_requested',
			'data_transfer.import_requested',
		])
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: null,
			resume_from: 3,
			status: 'running',
		})

		await runToEnd(worker, worker.events()[1]!)

		expect(await recordsOf(worker)).toEqual(EXPECTED_RECORDS)
		expect(await worker.tables.contact.size()).toBe(1)
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			status: 'succeeded',
		})
	})

	it('a file above the resource limit fails the job at once with file_too_large, before any row', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
		})
		const huge = new Uint8Array(51 * 1024 * 1024)

		huge.set(new TextEncoder().encode(CONTACTS_CSV))
		worker.source.files.set(SOURCE_KEY, huge)

		await worker.lambda(sqsEventOf(request), {})

		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: 'file_too_large',
			status: 'failed',
		})
		expect(await worker.tables.data_transfer_record.size()).toBe(0)
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_failed',
		])
		expect(payloadOf(worker.events()[0]!)).toEqual({
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: 'file_too_large',
			organization_id: job.organization_id,
			user_id: job.user_id,
		})

		// the queue's retry finds the job closed and reads nothing
		const reads = worker.source.ranges.length

		expect(await worker.lambda(sqsEventOf(request, 2), {})).toBeUndefined()
		expect(worker.source.ranges).toHaveLength(reads)
	})

	it('a passing failure is left for the queue to retry; on the last attempt it fails the job with processing_error', async () => {
		const { job, request, worker } = await importWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
		})

		worker.storage.failNext('signDownload', new Error('storage unavailable'))
		await worker.lambda(sqsEventOf(request, 1), {})

		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: null,
			status: 'running',
		})
		expect(eventNames(worker)).toEqual([])

		worker.storage.failNext('signDownload', new Error('storage unavailable'))
		await worker.lambda(sqsEventOf(request, 3), {})

		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: 'processing_error',
			status: 'failed',
		})
		expect(eventNames(worker)).toEqual([
			'data_transfer.import_failed',
		])
	})

	it('a delivery for another organization is refused before any row is read', async () => {
		const { job, worker } = await importWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
		})

		const answer = await worker.lambda(
			sqsEventOf(
				requestOf(DataTransferImportRequested, {
					data_transfer_job_id: job.data_transfer_job_id,
					organization_id: generateId('org'),
					resource: 'contact',
				}),
			),
			{},
		)

		expect(answer).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: expect.any(String),
				},
			],
		})
		expect(worker.source.ranges).toEqual([])
		expect(await worker.tables.data_transfer_record.size()).toBe(0)
	})
})
