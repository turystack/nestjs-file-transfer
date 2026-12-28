import { randomUUID } from 'node:crypto'

import { generateId } from '@turystack/fields/id'
import type { z } from 'zod'

import { DataTransferJob } from './data-transfer-job.entity.js'
import type { dataTransferJobSchema } from './data-transfer-job.schema.js'

type Job = z.infer<typeof dataTransferJobSchema>

const CREATED_AT = new Date('2026-10-25T12:00:00.000Z')

/** A `queued` job as the API writes it — import by default. */
export function mockDataTransferJob(
	overrides: Partial<Job> = {},
): DataTransferJob {
	return new DataTransferJob({
		audience: 'console',
		columns: [
			'name',
			'email',
			'company',
		],
		created_at: CREATED_AT,
		data_transfer_job_id: generateId('dtj'),
		direction: 'import',
		failure_code: null,
		file_name: 'contacts.csv',
		filters: null,
		finished_at: null,
		format: 'csv',
		idempotency_key: randomUUID(),
		mapping: null,
		organization_id: generateId('org'),
		requeue_count: 0,
		resource: 'contact',
		result_storage_key: null,
		result_upload: null,
		resume_from: null,
		resume_offset: null,
		row_count: null,
		source_storage_key: null,
		started_at: null,
		status: 'queued',
		updated_at: CREATED_AT,
		user_id: generateId('usr'),
		workspace_id: null,
		...overrides,
	})
}
