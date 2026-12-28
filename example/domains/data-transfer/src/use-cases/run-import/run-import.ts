import {
	DataTransferImportFailed,
	DataTransferImportFinished,
	DataTransferImportRequested,
} from '@acme/events'
import { Inject, Injectable } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import { PublisherService } from '@turystack/nestjs-events/workers'
import {
	FileMalformedError,
	FileRangeNotSupportedError,
	FileTransferService,
	failureCodeOf,
	type ImportJob,
	type ImportResult,
	isTerminalFailure,
	type ResumePosition,
} from '@turystack/nestjs-file-transfer'
import { StorageService } from '@turystack/nestjs-storage'

import type { RunImportInput } from './run-import.types.js'

import type { DataTransferJob } from '../../entities/data-transfer-job/data-transfer-job.entity.js'
import {
	DATA_TRANSFER_RESOURCES,
	type DataTransferResources,
} from '../../ports/data-transfer.resources.js'
import { DataTransferRecordTrail } from '../../ports/data-transfer-record.trail.js'
import { dataTransferCatalogue } from '../../support/data-transfer.catalogue.js'
import { dataTransferExceptions } from '../../support/data-transfer.exceptions.js'

type JobWrite = Parameters<
	Repository<'data_transfer_job'>['updateMany']
>[0]['data']

/**
 * One invocation of an import: reads the file from where the job says the
 * last one stopped, records every row, and either keeps the position for the
 * next invocation or closes the job.
 *
 * Nothing here runs in a transaction. A batch run twice lands the same rows —
 * records upsert on `(data_transfer_job_id, row_number)` and the resource's
 * create is keyed by `<data_transfer_job_id>:<row_number>` — so a crash
 * anywhere is repaired by running again. What must happen once — moving the
 * job, asking for the next invocation, failing it — is written only if the
 * job is still as this invocation found it (`updated_at`). A delivery that
 * finds it moved by another invocation stops there: that one carries the job.
 */
@Injectable()
export class RunImportUseCase {
	constructor(
		@InjectRepository('data_transfer_job')
		private readonly data_transfer_job: Repository<'data_transfer_job'>,
		@Inject(DATA_TRANSFER_RESOURCES)
		private readonly resources: DataTransferResources,
		private readonly fileTransfer: FileTransferService,
		private readonly storage: StorageService,
		private readonly trail: DataTransferRecordTrail,
		private readonly publisher: PublisherService,
		private readonly clock: ClockService,
	) {}

	async execute(input: RunImportInput) {
		const job = await this.findJob(input)

		job.checkIfBelongsTo(input.organization_id)
		job.checkIfDirection('import')

		if (job.isFinal()) {
			return
		}

		const found = await this.start(job)

		if (!found) {
			return
		}

		try {
			await this.run(job, found, input)
		} catch (error) {
			await this.giveUpWhenFinal(found, input, error)
			throw error
		}
	}

	private findJob(input: RunImportInput) {
		return this.data_transfer_job.findByIdOrThrow(
			input.data_transfer_job_id,
			() =>
				new dataTransferExceptions.notFound({
					resource_id: input.data_transfer_job_id,
				}),
		)
	}

	/**
	 * The job's version as this invocation found it — `undefined` when another
	 * delivery of the first request started it in the meantime.
	 */
	private async start(job: DataTransferJob): Promise<Date | undefined> {
		if (!job.isQueued()) {
			return job.updated_at
		}

		job.start(this.clock.now())

		const [started] = await this.data_transfer_job.updateMany({
			data: {
				requeue_count: job.requeue_count,
				started_at: job.started_at,
				status: job.status,
			},
			returning: {
				updated_at: true,
			},
			where: (fields, { and, eq }) =>
				and(
					eq(fields.data_transfer_job_id, job.data_transfer_job_id),
					eq(fields.status, 'queued'),
				),
		})

		return started?.updated_at
	}

	private async run(job: DataTransferJob, found: Date, input: RunImportInput) {
		const { downloadUrl } = await this.storage.signDownload({
			key: job.importSourceKey(),
		})

		const result = await this.fileTransfer.import(
			this.configure.bind(this, job, downloadUrl, input),
		)

		if (!result.completed) {
			await this.continueLater(job, found, result)
			return
		}

		await this.finish(job, found)
	}

	private configure(
		job: DataTransferJob,
		sourceUrl: string,
		input: RunImportInput,
		transfer: ImportJob,
	) {
		this.resources[job.resource]
			.configureImport(
				transfer
					.fromUrl(sourceUrl, {
						format: job.format,
					})
					.columns(job.importMapping()),
				job,
			)
			.trail(this.trail.for(job))
			.resumeFrom(job.importResume())
			.deadline(input.deadline)
			.maxFileSize(dataTransferCatalogue[job.resource].max_file_size)
	}

	private async continueLater(
		job: DataTransferJob,
		found: Date,
		result: ImportResult,
	) {
		job.stopImportAt(resumeOf(result))

		const moved = await this.moveOn(job, found, {
			requeue_count: job.requeue_count,
			resume_from: job.resume_from,
			resume_offset: job.resume_offset,
		})

		if (!moved) {
			return
		}

		this.publisher.publish(DataTransferImportRequested, {
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: job.resource,
		})
	}

	private async finish(job: DataTransferJob, found: Date) {
		const counts = await this.trail.counts(job)

		job.finishImport(counts.total, this.clock.now())

		const moved = await this.moveOn(job, found, {
			finished_at: job.finished_at,
			requeue_count: job.requeue_count,
			resume_from: job.resume_from,
			resume_offset: job.resume_offset,
			row_count: job.row_count,
			status: job.status,
		})

		if (!moved) {
			return
		}

		this.publisher.publish(DataTransferImportFinished, {
			counts,
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			user_id: job.user_id,
		})
	}

	/**
	 * Writes only over the job this invocation found. `false`: another
	 * invocation moved it first — it carries the job, this one stops.
	 */
	private async moveOn(
		job: DataTransferJob,
		found: Date,
		data: JobWrite,
	): Promise<boolean> {
		const moved = await this.data_transfer_job.updateMany({
			data,
			returning: {
				data_transfer_job_id: true,
			},
			where: (fields, { and, eq }) =>
				and(
					eq(fields.data_transfer_job_id, job.data_transfer_job_id),
					eq(fields.updated_at, found),
				),
		})

		return moved.length > 0
	}

	/**
	 * A failure the next delivery cannot fix — the file itself, or the
	 * queue's last attempt — closes the job `failed` (`file_too_large` or
	 * `processing_error`). Anything else is rethrown untouched, so the queue
	 * delivers the invocation again. The job is read again, never the copy in
	 * hand, and failed only if no other invocation moved it since.
	 */
	private async giveUpWhenFinal(
		found: Date,
		input: RunImportInput,
		error: unknown,
	) {
		if (!endsTheImport(error) && !input.last_attempt) {
			return
		}

		const job = await this.findJob(input)

		if (job.isFinal()) {
			return
		}

		job.fail(failureCodeOf(error), this.clock.now())

		const moved = await this.moveOn(job, found, {
			failure_code: job.failure_code,
			finished_at: job.finished_at,
			requeue_count: job.requeue_count,
			resume_from: job.resume_from,
			resume_offset: job.resume_offset,
			status: job.status,
		})

		if (!moved) {
			return
		}

		this.publisher.publish(DataTransferImportFailed, {
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: failureCodeOf(error),
			organization_id: job.organization_id,
			user_id: job.user_id,
		})
	}
}

/**
 * The lib's terminal failures, plus the two an import cannot outlive: a file
 * that cannot be read further, and a file that changed between invocations.
 */
function endsTheImport(error: unknown): boolean {
	return (
		isTerminalFailure(error) ||
		error instanceof FileMalformedError ||
		error instanceof FileRangeNotSupportedError
	)
}

function resumeOf(result: ImportResult): ResumePosition {
	if (result.resume_from === undefined) {
		throw new dataTransferExceptions.resumeMissing()
	}

	return {
		row_number: result.resume_from,
		...(result.resume_offset !== undefined && {
			byte_offset: result.resume_offset,
		}),
	}
}
