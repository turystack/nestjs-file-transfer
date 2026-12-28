import { Entity } from '@turystack/entity'
import { dataTransferRecordStatusSchema } from '@turystack/nestjs-file-transfer'
import type { z } from 'zod'

import type { dataTransferRecordSchema } from './data-transfer-record.schema.js'
import type { DataTransferRowOutcome } from './data-transfer-record.types.js'

import type { DataTransferJob } from '../data-transfer-job/data-transfer-job.entity.js'

type Stored = z.infer<typeof dataTransferRecordSchema>

type Row = Omit<Stored, 'status'> & {
	status: string
}

@Entity('data_transfer.data_transfer_record')
export class DataTransferRecord {
	data_transfer_record_id!: Stored['data_transfer_record_id']

	organization_id!: Stored['organization_id']
	workspace_id!: Stored['workspace_id']
	data_transfer_job_id!: Stored['data_transfer_job_id']

	row_number!: Stored['row_number']
	row_values!: Stored['row_values']
	errors!: Stored['errors']

	status!: Stored['status']

	created_at!: Stored['created_at']
	updated_at!: Stored['updated_at']

	constructor(row: Row) {
		Object.assign(this, row)
		this.status = dataTransferRecordStatusSchema.parse(row.status)
	}

	/**
	 * The row the trail upserts for one outcome: scoped by the job, keyed by
	 * `(data_transfer_job_id, row_number)`. The lib only hands over final
	 * outcomes, so a stored record is never `pending`; a rerun overwrites it.
	 */
	static of(job: DataTransferJob, outcome: DataTransferRowOutcome) {
		return {
			data_transfer_job_id: job.data_transfer_job_id,
			errors: outcome.errors,
			organization_id: job.organization_id,
			row_number: outcome.row_number,
			row_values: outcome.row_values,
			status: outcome.status,
			workspace_id: job.workspace_id,
		}
	}
}
