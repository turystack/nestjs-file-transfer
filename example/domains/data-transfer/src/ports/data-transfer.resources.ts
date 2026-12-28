import type {
	ExportJob,
	ExportRow,
	ImportJob,
} from '@turystack/nestjs-file-transfer'

import type { DataTransferJob } from '../entities/data-transfer-job/data-transfer-job.entity.js'
import type { DataTransferResourceName } from '../entities/data-transfer-job/data-transfer-job.types.js'

/**
 * What a resource's domain implements so this domain can move its rows
 * (`DTR-2`). This domain knows no resource: it reads the catalogue entry by
 * the job's `resource` and lets the entry decide the rows.
 */
export interface DataTransferResourcePort {
	/**
	 * Turns each file row into the resource's row and applies the succeeded
	 * ones, idempotently per `(data_transfer_job_id, row_number)`.
	 */
	configureImport(transfer: ImportJob, job: DataTransferJob): ImportJob<unknown>

	/** Streams the job's rows under its frozen scope, in a stable order. */
	configureExport(
		transfer: ExportJob,
		job: DataTransferJob,
	): ExportJob<unknown, ExportRow>
}

/** The catalogue, one port per resource — selected by key, never by a branch (`ADP-5`). */
export type DataTransferResources = Readonly<
	Record<DataTransferResourceName, DataTransferResourcePort>
>

export const DATA_TRANSFER_RESOURCES = Symbol('DATA_TRANSFER_RESOURCES')
