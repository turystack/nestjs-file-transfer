import { PrefixedIdSchema } from '@turystack/fields'
import {
	dataTransferCellSchema,
	dataTransferRecordStatusSchema,
	dataTransferRowErrorSchema,
} from '@turystack/nestjs-file-transfer'
import { z } from 'zod'

export const dataTransferRecordSchema = z.object({
	created_at: z.date(),
	data_transfer_job_id: PrefixedIdSchema('dtj'),
	data_transfer_record_id: PrefixedIdSchema('dtr'),
	errors: z.array(dataTransferRowErrorSchema),
	organization_id: PrefixedIdSchema('org'),
	row_number: z.number().int().positive(),
	row_values: z.record(z.string(), dataTransferCellSchema),
	status: dataTransferRecordStatusSchema,
	updated_at: z.date(),
	workspace_id: PrefixedIdSchema('wks').nullable(),
})
