import {
	DataTransferExportFailed,
	DataTransferExportReady,
	DataTransferExportRequested,
} from '@acme/events'
import { Inject, Injectable } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import { PublisherService } from '@turystack/nestjs-events/workers'
import {
	type ExportJob,
	type ExportResult,
	FileTransferService,
	FileUploadAbortFailedError,
	failureCodeOf,
	isTerminalFailure,
} from '@turystack/nestjs-file-transfer'

import type { RunExportInput } from './run-export.types.js'

import type { DataTransferJob } from '../../entities/data-transfer-job/data-transfer-job.entity.js'
import {
	DATA_TRANSFER_RESOURCES,
	type DataTransferResources,
} from '../../ports/data-transfer.resources.js'
import { DataTransferRecordTrail } from '../../ports/data-transfer-record.trail.js'
import {
	type JobObjectUploadPort,
	StorageObjectUploads,
} from '../../ports/storage-object-uploads.js'
import { dataTransferCatalogue } from '../../support/data-transfer.catalogue.js'
import { dataTransferExceptions } from '../../support/data-transfer.exceptions.js'

type JobWrite = Parameters<
	Repository<'data_transfer_job'>['updateMany']
>[0]['data']

type Upload = {
	key: string
	upload_id: string
}

/**
 * One invocation of an export: streams the resource's rows from where the
 * upload stopped, records every row, and either keeps the open upload on the
 * job for the next invocation or completes the file and closes the job.
 *
 * The multipart upload spans invocations: its `upload_id` and the parts'
 * ETags live on the job (`result_upload`, the lib's `UploadState` as is),
 * never in the event. As in the import, the job is moved only if it is still
 * as this invocation found it (`updated_at`), and an upload is never left
 * open with nothing on the job pointing at it.
 */
@Injectable()
export class RunExportUseCase {
	constructor(
		@InjectRepository('data_transfer_job')
		private readonly data_transfer_job: Repository<'data_transfer_job'>,
		@Inject(DATA_TRANSFER_RESOURCES)
		private readonly resources: DataTransferResources,
		private readonly fileTransfer: FileTransferService,
		private readonly objectUploads: StorageObjectUploads,
		private readonly trail: DataTransferRecordTrail,
		private readonly publisher: PublisherService,
		private readonly clock: ClockService,
	) {}

	async execute(input: RunExportInput) {
		const job = await this.findJob(input)

		job.checkIfBelongsTo(input.organization_id)
		job.checkIfDirection('export')

		if (job.isFinal()) {
			return
		}

		const found = await this.start(job)

		if (!found) {
			return
		}

		const uploads = this.objectUploads.for(job)

		try {
			await this.run(job, found, input, uploads)
		} catch (error) {
			await this.handleFailure(job, found, input, uploads, error)
			throw error
		}
	}

	private findJob(input: RunExportInput) {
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

	private async run(
		job: DataTransferJob,
		found: Date,
		input: RunExportInput,
		uploads: JobObjectUploadPort,
	) {
		const result = await this.fileTransfer.export(
			this.configure.bind(this, job, input, uploads),
		)

		if (!result.completed) {
			await this.continueLater(job, found, result)
			return
		}

		await this.finish(job, found, result)
	}

	private configure(
		job: DataTransferJob,
		input: RunExportInput,
		uploads: JobObjectUploadPort,
		transfer: ExportJob,
	) {
		this.resources[job.resource]
			.configureExport(transfer, job)
			.toUpload(uploads, {
				columns: job.columns,
				format: job.format,
				...(job.file_name !== null && {
					file_name: job.file_name,
				}),
			})
			.resumeFrom(job.exportUpload())
			.maxFileSize(dataTransferCatalogue[job.resource].max_file_size)
			.trail(this.trail.for(job))
			.deadline(input.deadline)
	}

	private async continueLater(
		job: DataTransferJob,
		found: Date,
		result: ExportResult,
	) {
		job.stopExportAt(result.upload)

		const moved = await this.moveOn(job, found, {
			requeue_count: job.requeue_count,
			result_upload: job.result_upload,
		})

		if (!moved) {
			return
		}

		this.publisher.publish(DataTransferExportRequested, {
			data_transfer_job_id: job.data_transfer_job_id,
			organization_id: job.organization_id,
			resource: job.resource,
		})
	}

	private async finish(
		job: DataTransferJob,
		found: Date,
		result: ExportResult,
	) {
		const counts = await this.trail.counts(job)

		job.finishExport(result.upload, counts.succeeded, this.clock.now())

		const moved = await this.moveOn(job, found, {
			finished_at: job.finished_at,
			requeue_count: job.requeue_count,
			result_storage_key: job.result_storage_key,
			result_upload: job.result_upload,
			row_count: job.row_count,
			status: job.status,
		})

		if (!moved) {
			return
		}

		this.publisher.publish(DataTransferExportReady, {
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
	 * A terminal failure was already aborted by the lib, and ends the job.
	 * On the queue's last attempt any failure ends it, and the open upload is
	 * aborted here. Before that the failure is rethrown for the queue — but an
	 * upload this invocation opened with nothing on the job pointing at it is
	 * aborted now: the retry opens its own, and this one would be orphaned.
	 */
	private async handleFailure(
		job: DataTransferJob,
		found: Date,
		input: RunExportInput,
		uploads: JobObjectUploadPort,
		error: unknown,
	) {
		const terminal = isTerminalFailure(error)

		if (!terminal && !input.last_attempt) {
			await this.abort(
				job.exportUpload() ? undefined : uploads.opened(),
				uploads,
				error,
			)
			return
		}

		const failed = await this.fail(found, input, error)

		if (failed && !terminal) {
			await this.abort(
				failed.exportUpload() ?? uploads.opened(),
				uploads,
				error,
			)
		}
	}

	/** Closes the job `failed` — read again, and only if no other invocation moved it. */
	private async fail(found: Date, input: RunExportInput, error: unknown) {
		const job = await this.findJob(input)

		if (job.isFinal()) {
			return undefined
		}

		job.fail(failureCodeOf(error), this.clock.now())

		const moved = await this.moveOn(job, found, {
			failure_code: job.failure_code,
			finished_at: job.finished_at,
			requeue_count: job.requeue_count,
			status: job.status,
		})

		if (!moved) {
			return undefined
		}

		this.publisher.publish(DataTransferExportFailed, {
			data_transfer_job_id: job.data_transfer_job_id,
			failure_code: failureCodeOf(error),
			organization_id: job.organization_id,
			user_id: job.user_id,
		})

		return job
	}

	private async abort(
		upload: Upload | undefined,
		uploads: JobObjectUploadPort,
		error: unknown,
	) {
		if (!upload) {
			return
		}

		try {
			await uploads.abort({
				key: upload.key,
				upload_id: upload.upload_id,
			})
		} catch (abortError) {
			throw new FileUploadAbortFailedError(error, abortError)
		}
	}
}
