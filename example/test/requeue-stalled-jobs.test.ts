import { DataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.entity.js'
import { mockDataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.mock.js'
import { afterEach, describe, expect, it } from 'vitest'

import {
	payloadOf,
	scheduledEvent,
	startWorker,
	type Worker,
} from './support/worker.js'

import { RequeueStalledJobsModule } from '../apps/workers/src/data-transfer/requeue-stalled-jobs.handler.js'

const MINUTE = 60_000

let worker: Worker | undefined

afterEach(async () => {
	await worker?.stop()
	worker = undefined
})

function minutesAgo(minutes: number): Date {
	return new Date(Date.now() - minutes * MINUTE)
}

describe('requeue stalled jobs (schedule)', () => {
	it('asks again for the jobs nobody has written for too long, once even when two runs overlap, and leaves the others alone', async () => {
		worker = await startWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
			closure: RequeueStalledJobsModule,
			stalledAfterMilliseconds: 20 * MINUTE,
		})

		// a continuation whose publish was lost, and a request the API never got out
		const lostContinuation = mockDataTransferJob({
			resume_from: 3,
			resume_offset: 120,
			status: 'running',
			updated_at: minutesAgo(30),
		})
		const lostRequest = mockDataTransferJob({
			direction: 'export',
			filters: {},
			mapping: null,
			status: 'queued',
			updated_at: minutesAgo(25),
		})
		// an invocation still within its 15 minutes, and jobs already closed
		const alive = mockDataTransferJob({
			status: 'running',
			updated_at: minutesAgo(10),
		})
		const done = mockDataTransferJob({
			row_count: 4,
			status: 'succeeded',
			updated_at: minutesAgo(60),
		})
		const failed = mockDataTransferJob({
			failure_code: 'processing_error',
			status: 'failed',
			updated_at: minutesAgo(60),
		})

		await worker.tables.data_transfer_job.seed(
			[
				lostContinuation,
				lostRequest,
				alive,
				done,
				failed,
			].map((job) => ({
				...job,
			})),
		)

		// two runs overlap: each job is claimed by one of them only
		await Promise.all([
			worker.lambda(scheduledEvent(), {}),
			worker.lambda(scheduledEvent(), {}),
		])

		expect(
			worker.events().map((entry) => ({
				payload: payloadOf(entry),
				type: entry.DetailType,
			})),
		).toEqual([
			{
				payload: {
					data_transfer_job_id: lostContinuation.data_transfer_job_id,
					organization_id: lostContinuation.organization_id,
					resource: 'contact',
				},
				type: 'data_transfer.import_requested',
			},
			{
				payload: {
					data_transfer_job_id: lostRequest.data_transfer_job_id,
					organization_id: lostRequest.organization_id,
					resource: 'contact',
				},
				type: 'data_transfer.export_requested',
			},
		])

		// the position is the job's, untouched; only updated_at moved (the claim)
		const requeued = await worker.tables.data_transfer_job.findById(
			lostContinuation.data_transfer_job_id,
		)

		expect(requeued).toMatchObject({
			requeue_count: 1,
			resume_from: 3,
			resume_offset: 120,
			status: 'running',
		})
		expect(requeued?.updated_at.getTime()).toBeGreaterThan(
			minutesAgo(1).getTime(),
		)

		// the next run finds them claimed: nothing is requested twice
		await worker.lambda(scheduledEvent(), {})

		expect(worker.events()).toHaveLength(2)
	})

	it('counts the requests in a row and, past the ceiling, fails the job and aborts its upload instead of requeuing it forever', async () => {
		worker = await startWorker({
			batchSize: 500,
			budgetMilliseconds: 60_000,
			closure: RequeueStalledJobsModule,
			stalledAfterMilliseconds: 20 * MINUTE,
		})

		const upload = await worker.uploads.port.create({
			content_type: 'text/csv',
			file_name: 'contacts.csv',
		})
		const job = mockDataTransferJob({
			direction: 'export',
			filters: {},
			mapping: null,
			result_upload: {
				completed: false,
				key: upload.key,
				last_row_number: 5284,
				parts: [
					{
						etag: '"5d41402abc4b2a76b9719d911017c592"',
						part_number: 1,
					},
				],
				rows_written: 5284,
				size_bytes: 5_242_880,
				stalls: 0,
				upload_id: upload.upload_id,
			},
			status: 'running',
			updated_at: minutesAgo(30),
		})

		await worker.tables.data_transfer_job.seed([
			{
				...job,
			},
		])

		// the invocation it asks for dies at the timeout every time: nothing moves the job
		for (let run = 1; run <= DataTransferJob.MAX_REQUEUES; run += 1) {
			await worker.lambda(scheduledEvent(), {})

			const stalled = await worker.tables.data_transfer_job.findById(
				job.data_transfer_job_id,
			)

			expect(stalled).toMatchObject({
				requeue_count: run,
				status: 'running',
			})
			await worker.tables.data_transfer_job.seed([
				{
					...stalled,
					updated_at: minutesAgo(30),
				},
			])
		}

		await worker.lambda(scheduledEvent(), {})

		expect(
			await worker.tables.data_transfer_job.findById(job.data_transfer_job_id),
		).toMatchObject({
			failure_code: 'processing_error',
			requeue_count: DataTransferJob.MAX_REQUEUES,
			status: 'failed',
		})
		expect(worker.events().map((entry) => entry.DetailType)).toEqual([
			'data_transfer.export_requested',
			'data_transfer.export_requested',
			'data_transfer.export_requested',
			'data_transfer.export_failed',
		])
		expect(payloadOf(worker.events()[3]!)).toEqual({
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: 'processing_error',
			organization_id: job.organization_id,
			user_id: job.user_id,
		})
		expect(worker.uploads.uploads.get(upload.upload_id)?.aborted).toBe(true)

		// closed: later runs leave it alone
		await worker.lambda(scheduledEvent(), {})

		expect(worker.events()).toHaveLength(4)
	})
})
