import { PrefixedIdSchema } from '@turystack/fields'
import {
	dataTransferFailureCodeSchema,
	dataTransferFormatSchema,
	dataTransferJobStatusSchema,
	type UploadState,
} from '@turystack/nestjs-file-transfer'
import { z } from 'zod'

export const dataTransferDirectionSchema = z.enum([
	'export',
	'import',
])

export const dataTransferResourceSchema = z.enum([
	'contact',
])

export const dataTransferAudienceSchema = z.enum([
	'backoffice',
	'console',
])

export const dataTransferJobSchema = z.object({
	audience: dataTransferAudienceSchema,
	columns: z.array(z.string()),
	created_at: z.date(),
	data_transfer_job_id: PrefixedIdSchema('dtj'),
	direction: dataTransferDirectionSchema,
	failure_code: dataTransferFailureCodeSchema.nullable(),
	file_name: z.string().nullable(),
	filters: z.record(z.string(), z.unknown()).nullable(),
	finished_at: z.date().nullable(),
	format: dataTransferFormatSchema,
	idempotency_key: z.string(),
	mapping: z.record(z.string(), z.string()).nullable(),
	organization_id: PrefixedIdSchema('org'),
	requeue_count: z.number().int().min(0),
	resource: dataTransferResourceSchema,
	result_storage_key: z.string().nullable(),
	result_upload: z.custom<UploadState>().nullable(),
	resume_from: z.number().int().positive().nullable(),
	resume_offset: z.number().int().min(0).nullable(),
	row_count: z.number().int().nullable(),
	source_storage_key: z.string().nullable(),
	started_at: z.date().nullable(),
	status: dataTransferJobStatusSchema,
	updated_at: z.date(),
	user_id: PrefixedIdSchema('usr'),
	workspace_id: PrefixedIdSchema('wks').nullable(),
})
