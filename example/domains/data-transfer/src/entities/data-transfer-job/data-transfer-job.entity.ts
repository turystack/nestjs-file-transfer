import { Entity } from '@turystack/entity'
import {
	type DataTransferFailureCode,
	dataTransferFailureCodeSchema,
	dataTransferFormatSchema,
	dataTransferJobStatusSchema,
	type ResumePosition,
	type UploadState,
} from '@turystack/nestjs-file-transfer'
import type { z } from 'zod'

import {
	dataTransferAudienceSchema,
	dataTransferDirectionSchema,
	type dataTransferJobSchema,
	dataTransferResourceSchema,
} from './data-transfer-job.schema.js'
import type { DataTransferDirection } from './data-transfer-job.types.js'

import { dataTransferExceptions } from '../../support/data-transfer.exceptions.js'

type Job = z.infer<typeof dataTransferJobSchema>

type ClosedSets =
	| 'audience'
	| 'direction'
	| 'failure_code'
	| 'format'
	| 'resource'
	| 'status'

type Row = Omit<Job, ClosedSets> & {
	audience: string
	direction: string
	failure_code: string | null
	format: string
	resource: string
	status: string
}

@Entity('data_transfer.data_transfer_job')
export class DataTransferJob {
	/** Requests in a row the recovery sweep makes before it fails the job (`DTR-4`). */
	static readonly MAX_REQUEUES = 3

	data_transfer_job_id!: Job['data_transfer_job_id']

	organization_id!: Job['organization_id']
	workspace_id!: Job['workspace_id']
	user_id!: Job['user_id']

	audience!: Job['audience']
	direction!: Job['direction']
	resource!: Job['resource']
	format!: Job['format']
	columns!: Job['columns']
	mapping!: Job['mapping']
	filters!: Job['filters']
	file_name!: Job['file_name']
	source_storage_key!: Job['source_storage_key']
	result_storage_key!: Job['result_storage_key']
	row_count!: Job['row_count']
	idempotency_key!: Job['idempotency_key']
	failure_code!: Job['failure_code']

	result_upload!: Job['result_upload']
	resume_from!: Job['resume_from']
	resume_offset!: Job['resume_offset']
	requeue_count!: Job['requeue_count']

	status!: Job['status']

	started_at!: Job['started_at']
	finished_at!: Job['finished_at']
	created_at!: Job['created_at']
	updated_at!: Job['updated_at']

	constructor(row: Row) {
		Object.assign(this, row)
		this.audience = dataTransferAudienceSchema.parse(row.audience)
		this.direction = dataTransferDirectionSchema.parse(row.direction)
		this.resource = dataTransferResourceSchema.parse(row.resource)
		this.format = dataTransferFormatSchema.parse(row.format)
		this.failure_code = dataTransferFailureCodeSchema
			.nullable()
			.parse(row.failure_code)
		this.status = dataTransferJobStatusSchema.parse(row.status)
	}

	isFinal(): boolean {
		return this.status === 'succeeded' || this.status === 'failed'
	}

	/** The sweep asked for it `MAX_REQUEUES` times in a row and nothing moved it. */
	requeuesExhausted(): boolean {
		return this.requeue_count >= DataTransferJob.MAX_REQUEUES
	}

	isQueued(): boolean {
		return this.status === 'queued'
	}

	belongsTo(organization_id: string): boolean {
		return this.organization_id === organization_id
	}

	checkIfBelongsTo(organization_id: string): void {
		if (!this.belongsTo(organization_id)) {
			throw new dataTransferExceptions.outOfScope()
		}
	}

	checkIfDirection(direction: DataTransferDirection): void {
		if (this.direction !== direction) {
			throw new dataTransferExceptions.directionMismatch({
				direction,
			})
		}
	}

	checkIfNotFinal(): void {
		if (this.isFinal()) {
			throw new dataTransferExceptions.jobAlreadyFinal()
		}
	}

	/** `{ column: file header }` — required of an import. */
	importMapping(): Record<string, string> {
		if (!this.mapping) {
			throw new dataTransferExceptions.mappingMissing()
		}

		return this.mapping
	}

	importSourceKey(): string {
		if (!this.source_storage_key) {
			throw new dataTransferExceptions.sourceMissing()
		}

		return this.source_storage_key
	}

	/** Where the pending continuation starts; `undefined` on the first invocation. */
	importResume(): ResumePosition | undefined {
		if (this.resume_from === null) {
			return undefined
		}

		return {
			row_number: this.resume_from,
			...(this.resume_offset !== null && {
				byte_offset: this.resume_offset,
			}),
		}
	}

	exportUpload(): UploadState | undefined {
		return this.result_upload ?? undefined
	}

	/** `queued → running` on the first invocation; continuations stay `running`. */
	start(now: Date): void {
		this.checkIfNotFinal()
		this.status = 'running'
		this.started_at = now
		this.requeue_count = 0
	}

	stopImportAt(resume: ResumePosition): void {
		this.checkIfNotFinal()
		this.resume_from = resume.row_number
		this.resume_offset = resume.byte_offset ?? null
		this.requeue_count = 0
	}

	stopExportAt(upload: UploadState): void {
		this.checkIfNotFinal()
		this.result_upload = upload
		this.requeue_count = 0
	}

	finishImport(row_count: number, now: Date): void {
		this.checkIfNotFinal()
		this.status = 'succeeded'
		this.row_count = row_count
		this.resume_from = null
		this.resume_offset = null
		this.finished_at = now
		this.requeue_count = 0
	}

	finishExport(upload: UploadState, row_count: number, now: Date): void {
		this.checkIfNotFinal()
		this.status = 'succeeded'
		this.result_upload = upload
		this.result_storage_key = upload.key
		this.row_count = row_count
		this.finished_at = now
		this.requeue_count = 0
	}

	/** The sweep asks for the job again: one more request with nothing moving it. */
	requeue(): void {
		this.checkIfNotFinal()
		this.requeue_count += 1
	}

	fail(failure_code: DataTransferFailureCode, now: Date): void {
		this.checkIfNotFinal()
		this.status = 'failed'
		this.failure_code = failure_code
		this.resume_from = null
		this.resume_offset = null
		this.finished_at = now
	}
}
