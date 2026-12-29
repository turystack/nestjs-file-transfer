import { mockContact } from '@acme/contact/entities/contact/contact.mock.js'
import { mockDataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.mock.js'
import { DataTransferExportRequested } from '@acme/events'
import { generateId, type PrefixedId } from '@turystack/fields/id'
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

import { ExportRequestedModule } from '../apps/workers/src/data-transfer/export-requested.handler.js'

const MiB = 1024 * 1024

/** S3's smallest part: an invocation must upload one to make progress. */
const PART_SIZE = 5 * MiB

/** About 6 MB of CSV per batch: every stopped invocation uploads one part. */
const BATCH_SIZE = 6000

const CONTACTS = 14_001

/** Row 7000 holds an address an old import let through; the export refuses it. */
const BAD_ROW = 7000

const PADDING = 'x'.repeat(940)

const workers: Worker[] = []

afterEach(async () => {
	await Promise.all(workers.splice(0).map((worker) => worker.stop()))
})

async function exportWorker(options: { budgetMilliseconds: number }) {
	const worker = await startWorker({
		batchSize: BATCH_SIZE,
		budgetMilliseconds: options.budgetMilliseconds,
		closure: ExportRequestedModule,
		partSize: PART_SIZE,
	})

	workers.push(worker)

	const job = mockDataTransferJob({
		direction: 'export',
		file_name: 'contacts.csv',
		filters: {},
		format: 'csv',
		mapping: null,
	})

	await worker.tables.data_transfer_job.seed([
		{
			...job,
		},
	])
	await worker.tables.contact.seed([
		...Array.from(
			{
				length: CONTACTS,
			},
			(_, index) => contactRow(job.organization_id, index + 1),
		),
		// outside the job's scope: another organization, and a contact newer than the job
		{
			...mockContact({
				contact_id: idOf(CONTACTS + 1),
			}),
		},
		{
			...mockContact({
				contact_id: idOf(CONTACTS + 2),
				created_at: new Date('2026-10-26T00:00:00.000Z'),
				organization_id: job.organization_id,
			}),
		},
	])

	return {
		job,
		request: requestOf(DataTransferExportRequested, {
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: 'contact',
		}),
		worker,
	}
}

const CONTACTS_MADE_AT = Date.UTC(2026, 9, 1)

/**
 * The n-th contact's id, the same every time it is asked for (no randomness):
 * made n milliseconds after the first, so the ids sort by n.
 */
function idOf(n: number): PrefixedId<'cnt'> {
	return generateId('cnt', {
		now: CONTACTS_MADE_AT + n,
		randomBytes: (length) => new Uint8Array(length),
	})
}

function contactRow(organization_id: PrefixedId<'org'>, n: number) {
	return {
		...mockContact({
			company: `Company ${n} ${PADDING}`,
			contact_id: idOf(n),
			email: n === BAD_ROW ? `contact-${n}@` : `contact-${n}@example.com`,
			name: `Contact ${n}`,
			organization_id,
		}),
	}
}

function fileOf(worker: Worker): string {
	const [object] = [
		...worker.uploads.objects.values(),
	]

	// ignoreBOM keeps the BOM in the text: the test checks the writer put it there
	return new TextDecoder('utf-8', {
		ignoreBOM: true,
	}).decode(object?.bytes)
}

describe('export_requested', () => {
	it('writes the file across invocations, the upload kept on the job between them, to the same bytes as one invocation', async () => {
		const single = await exportWorker({
			budgetMilliseconds: 60_000,
		})
		const once = await runToEnd(single.worker, single.request)

		expect(once.invocations).toBe(1)

		const { job, request, worker } = await exportWorker({
			budgetMilliseconds: 0,
		})

		const first = await worker.lambda(sqsEventOf(request), {})

		expect(first).toBeUndefined()

		const paused = await worker.tables.data_transfer_job.findById(
			job.data_transfer_job_id,
		)

		// Only what reached the storage counts: one 5 MiB part went up, the
		// rows buffered after it were dropped and are read again next time.
		const kept = paused?.result_upload

		expect(paused?.status).toBe('running')
		expect(kept?.completed).toBe(false)
		expect(kept?.parts.map((part) => part.part_number)).toEqual([
			1,
		])
		expect(kept?.rows_written).toBe(kept?.last_row_number)
		expect(kept?.last_row_number).toBeGreaterThan(0)
		expect(kept?.last_row_number).toBeLessThan(BATCH_SIZE)
		expect(payloadOf(worker.events()[0]!)).toEqual({
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: 'contact',
		})

		const rest = await runToEnd(worker, worker.events()[0]!)

		expect(rest.invocations).toBe(2)

		const file = fileOf(worker)

		expect(file).toBe(fileOf(single.worker))
		expect(file.startsWith('﻿name,email,company\r\n')).toBe(true)
		expect(file.split('\r\n').filter(Boolean)).toHaveLength(CONTACTS)
		expect(file).not.toContain(`contact-${BAD_ROW}@`)
		expect(file).not.toContain('rafael@northwind.example')

		const records = await worker.tables.data_transfer_record.all()
		const failed = records.filter((record) => record.status === 'failed')

		expect(records).toHaveLength(CONTACTS)
		expect(
			failed.map((record) => ({
				errors: record.errors,
				row_number: record.row_number,
				row_values: record.row_values,
			})),
		).toEqual([
			{
				errors: [
					{
						code: 'invalid_email',
						column: 'email',
					},
				],
				row_number: BAD_ROW,
				row_values: {
					company: `Company ${BAD_ROW} ${PADDING}`,
					email: `contact-${BAD_ROW}@`,
					name: `Contact ${BAD_ROW}`,
				},
			},
		])

		const stored = await worker.tables.data_transfer_job.findById(
			job.data_transfer_job_id,
		)
		const [upload] = [
			...worker.uploads.uploads.values(),
		]

		expect(stored).toMatchObject({
			failure_code: null,
			result_storage_key: upload?.key,
			row_count: CONTACTS - 1,
			status: 'succeeded',
		})
		expect(stored?.result_upload?.completed).toBe(true)
		expect(
			stored?.result_upload?.parts.map((part) => part.part_number),
		).toEqual([
			1,
			2,
			3,
		])
		expect(worker.events().map((entry) => entry.DetailType)).toEqual([
			'data_transfer.export_requested',
			'data_transfer.export_requested',
			'data_transfer.export_ready',
		])
		expect(payloadOf(worker.events()[2]!)).toEqual({
			counts: {
				failed: 1,
				succeeded: CONTACTS - 1,
				total: CONTACTS,
			},
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			user_id: job.user_id,
		})

		// one upload for the whole export, every call under the job's context and targets
		expect(
			worker.storage.calls.filter(
				(call) => call.method === 'createMultipartUpload',
			),
		).toHaveLength(1)
		expect(worker.storage.calls.map((call) => call.input)).toEqual(
			worker.storage.calls.map(() =>
				expect.objectContaining({
					context: 'DATA_TRANSFER_RESULT_CONTACT',
					secondaryTargetId: job.data_transfer_job_id,
					targetId: job.organization_id,
				}),
			),
		)
	})

	it('on the last delivery a failure gives the job up and aborts the upload kept on it', async () => {
		const { job, request, worker } = await exportWorker({
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		const continuation = worker.events()[0]!

		worker.storage.failNext('signUploadPart', new Error('storage unavailable'))

		const answer = await worker.lambda(sqsEventOf(continuation, 3), {})

		expect(answer).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: expect.any(String),
				},
			],
		})

		const stored = await worker.tables.data_transfer_job.findById(
			job.data_transfer_job_id,
		)
		const [upload] = [
			...worker.uploads.uploads.values(),
		]

		expect(stored).toMatchObject({
			failure_code: 'processing_error',
			status: 'failed',
		})
		expect(upload?.aborted).toBe(true)
		expect(worker.uploads.objects.size).toBe(0)
		expect(
			worker.storage.calls.filter(
				(call) => call.method === 'abortMultipartUpload',
			),
		).toHaveLength(1)
		expect(worker.events().map((entry) => entry.DetailType)).toEqual([
			'data_transfer.export_requested',
			'data_transfer.export_failed',
		])
		expect(payloadOf(worker.events()[1]!)).toEqual({
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: 'processing_error',
			organization_id: job.organization_id,
			user_id: job.user_id,
		})

		// the queue's redrive finds the job closed: nothing runs again
		const calls = worker.storage.calls.length

		expect(await worker.lambda(sqsEventOf(continuation), {})).toBeUndefined()
		expect(worker.storage.calls).toHaveLength(calls)
	})

	it('the same failure before the last delivery leaves the job running and the upload open, for the retry to resume', async () => {
		const { job, request, worker } = await exportWorker({
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		const continuation = worker.events()[0]!

		worker.storage.failNext('signUploadPart', new Error('storage unavailable'))

		await worker.lambda(sqsEventOf(continuation, 1), {})

		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: null,
			status: 'running',
		})
		expect(
			[
				...worker.uploads.uploads.values(),
			][0]?.aborted,
		).toBe(false)

		const retried = await runToEnd(worker, continuation)

		expect(retried.invocations).toBe(2)
		expect(fileOf(worker).split('\r\n').filter(Boolean)).toHaveLength(CONTACTS)
		expect(await worker.tables.data_transfer_record.size()).toBe(CONTACTS)
	})

	it('a contact removed between invocations moves no row: the file is the one of the moment the job was requested', async () => {
		const single = await exportWorker({
			budgetMilliseconds: 60_000,
		})

		await runToEnd(single.worker, single.request)

		const { request, worker } = await exportWorker({
			budgetMilliseconds: 0,
		})

		await worker.lambda(sqsEventOf(request), {})

		// already written, and one still to come: both stay in the file
		await worker.tables.contact.softDeleteById(idOf(10))
		await worker.tables.contact.softDeleteById(idOf(CONTACTS - 1))

		await runToEnd(worker, worker.events()[0]!)

		expect(fileOf(worker)).toBe(fileOf(single.worker))
		expect(fileOf(worker).split('\r\n').filter(Boolean)).toHaveLength(CONTACTS)
	})

	it('a first invocation that fails before its retry aborts the upload it opened: no upload is left open', async () => {
		const { job, request, worker } = await exportWorker({
			budgetMilliseconds: 60_000,
		})

		worker.storage.failNext('signUploadPart', new Error('storage unavailable'))

		const failed = await worker.lambda(sqsEventOf(request, 1), {})

		expect(failed).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: expect.any(String),
				},
			],
		})
		expect(
			[
				...worker.uploads.uploads.values(),
			].map((upload) => upload.aborted),
		).toEqual([
			true,
		])

		await runToEnd(worker, request)

		const uploads = [
			...worker.uploads.uploads.values(),
		]

		expect(
			uploads.map((upload) => ({
				aborted: upload.aborted,
				completed: upload.completed,
			})),
		).toEqual([
			{
				aborted: true,
				completed: false,
			},
			{
				aborted: false,
				completed: true,
			},
		])
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			result_storage_key: uploads[1]?.key,
			status: 'succeeded',
		})
	})

	it('two copies of a continuation running at once: one keeps the upload state, the other gives way, and the file is unchanged', async () => {
		const single = await exportWorker({
			budgetMilliseconds: 60_000,
		})

		await runToEnd(single.worker, single.request)

		const { job, request, worker } = await exportWorker({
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
		expect(
			worker
				.events()
				.filter(
					(entry) => entry.DetailType === 'data_transfer.export_requested',
				),
		).toHaveLength(2)

		await runToEnd(worker, worker.events()[1]!)

		expect(fileOf(worker)).toBe(fileOf(single.worker))
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: null,
			status: 'succeeded',
		})
		expect(
			worker
				.events()
				.filter((entry) => entry.DetailType === 'data_transfer.export_ready'),
		).toHaveLength(1)
	})

	it("exports only the rows the job's frozen filters select, and refuses a filter the resource does not declare", async () => {
		const { job, request, worker } = await exportWorker({
			budgetMilliseconds: 60_000,
		})
		const company = `Company 42 ${PADDING}`

		await worker.tables.data_transfer_job.seed([
			{
				...job,
				filters: {
					company,
				},
			},
		])

		await runToEnd(worker, request)

		expect(fileOf(worker).split('\r\n').filter(Boolean)).toEqual([
			'\uFEFFname,email,company',
			`Contact 42,contact-42@example.com,${company}`,
		])
		expect(
			(await worker.tables.data_transfer_record.all()).map(
				(record) => record.row_number,
			),
		).toEqual([
			1,
		])
		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			row_count: 1,
			status: 'succeeded',
		})

		const refused = await exportWorker({
			budgetMilliseconds: 60_000,
		})

		await refused.worker.tables.data_transfer_job.seed([
			{
				...refused.job,
				filters: {
					stage: 'qualified',
				},
			},
		])
		await refused.worker.lambda(sqsEventOf(refused.request, 3), {})

		expect(
			await refused.worker.tables.data_transfer_job.findById(
				refused.job.data_transfer_job_id,
			),
		).toMatchObject({
			failure_code: 'processing_error',
			status: 'failed',
		})
		expect(await refused.worker.tables.data_transfer_record.size()).toBe(0)
	})
})
