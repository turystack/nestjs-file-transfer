import { generateId } from '@turystack/fields/id'
import type { z } from 'zod'

import { DataTransferRecord } from './data-transfer-record.entity.js'
import type { dataTransferRecordSchema } from './data-transfer-record.schema.js'

type Stored = z.infer<typeof dataTransferRecordSchema>

const CREATED_AT = new Date('2026-10-25T12:00:00.000Z')

/** A `succeeded` record of row 1. */
export function mockDataTransferRecord(
	overrides: Partial<Stored> = {},
): DataTransferRecord {
	return new DataTransferRecord({
		created_at: CREATED_AT,
		data_transfer_job_id: generateId('dtj'),
		data_transfer_record_id: generateId('dtr'),
		errors: [],
		organization_id: generateId('org'),
		row_number: 1,
		row_values: {},
		status: 'succeeded',
		updated_at: CREATED_AT,
		workspace_id: null,
		...overrides,
	})
}
