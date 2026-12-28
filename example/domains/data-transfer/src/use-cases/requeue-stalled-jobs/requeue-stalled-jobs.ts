import {
	DataTransferExportFailed,
	DataTransferExportRequested,
	DataTransferImportFailed,
	DataTransferImportRequested,
} from '@acme/events'
import { Injectable } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import { PublisherService } from '@turystack/nestjs-events/workers'

import type { RequeueStalledJobsInput } from './requeue-stalled-jobs.types.js'

import type { DataTransferJob } from '../../entities/data-transfer-job/data-transfer-job.entity.js'
import { StorageObjectUploads } from '../../ports/storage-object-uploads.js'

/** Jobs taken per run; the next run takes the rest. */
const PAGE_SIZE = 100

const REQUESTED = {
	export: DataTransferExportRequested,
	import: DataTransferImportRequested,
} as const

const FAILED = {
	export: DataTransferExportFailed,
	import: DataTransferImportFailed,
} as const

type JobWrite = Parameters<
	Repository<'data_transfer_job'>['updateMany']
>[0]['data']

/**
 * The recovery sweep (`DTR-4`). A job is moved on by the invocation that runs
 * it, and the next one is asked for by an event published after that write —
 * at most once. A lost publish, a request the API never got out, or an
 * invocation killed at the function's timeout leaves a job `queued` or
 * `running` with nobody to run it. This finds them by `updated_at` and asks
 * again — `MAX_REQUEUES` times in a row at most, then fails the job, so a job
 * that always dies is not requeued forever.
 *
 * Each job is claimed by its own write: it lands only where `updated_at` is
 * still stale, so two overlapping sweeps never take one job, and the event
 * goes out only after the claim.
 */
@Injectable()
export class RequeueStalledJobsUseCase {
	constructor(
		@InjectRepository('data_transfer_job')
		private readonly data_transfer_job: Repository<'data_transfer_job'>,
		private readonly objectUploads: StorageObjectUploads,
		private readonly publisher: PublisherService,
		private readonly clock: ClockService,
	) {}

	async execute(input: RequeueStalledJobsInput) {
		const stalled = await this.data_transfer_job.findMany({
			limit: PAGE_SIZE,
			orderBy: (fields, { asc }) => [
				asc(fields.updated_at),
			],
			where: (fields, { and, eq, lte, or }) =>
				and(
					or(eq(fields.status, 'queued'), eq(fields.status, 'running')),
					lte(fields.updated_at, input.stalled_before),
				),
		})

		// one job's failure does not stop the others (ARC-DEL-4); the run
		// still fails, so the scheduler retries it (ARC-DEL-5)
		const failures: unknown[] = []

		for (const job of stalled) {
			try {
				await this.recover(job, input)
			} catch (error) {
				failures.push(error)
			}
		}

		if (failures.length > 0) {
			throw new AggregateError(
				failures,
				`${failures.length} stalled job(s) could not be recovered`,
			)
		}
	}

	private async recover(job: DataTransferJob, input: RequeueStalledJobsInput) {
		if (job.requeuesExhausted()) {
			await this.giveUp(job, input)
			return
		}

		job.requeue()

		const claimed = await this.claim(job, input, {
			requeue_count: job.requeue_count,
		})

		if (!claimed) {
			return
		}

		this.publisher.publish(REQUESTED[job.direction], {
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: job.resource,
		})
	}

	private async giveUp(job: DataTransferJob, input: RequeueStalledJobsInput) {
		job.fail('processing_error', this.clock.now())

		const claimed = await this.claim(job, input, {
			failure_code: job.failure_code,
			finished_at: job.finished_at,
			resume_from: job.resume_from,
			resume_offset: job.resume_offset,
			status: job.status,
		})

		if (!claimed) {
			return
		}

		this.publisher.publish(FAILED[job.direction], {
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: 'processing_error',
			organization_id: job.organization_id,
			user_id: job.user_id,
		})

		const upload = job.exportUpload()

		if (upload && !upload.completed) {
			await this.objectUploads.for(job).abort({
				key: upload.key,
				upload_id: upload.upload_id,
			})
		}
	}

	/** Writes only where the job is still open and still stale: `false` when another took it. */
	private async claim(
		job: DataTransferJob,
		input: RequeueStalledJobsInput,
		data: JobWrite,
	): Promise<boolean> {
		const claimed = await this.data_transfer_job.updateMany({
			data,
			returning: {
				data_transfer_job_id: true,
			},
			where: (fields, { and, eq, lte, or }) =>
				and(
					eq(fields.data_transfer_job_id, job.data_transfer_job_id),
					or(eq(fields.status, 'queued'), eq(fields.status, 'running')),
					lte(fields.updated_at, input.stalled_before),
				),
		})

		return claimed.length > 0
	}
}
