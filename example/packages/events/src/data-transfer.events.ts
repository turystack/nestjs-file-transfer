import { PrefixedIdSchema } from '@turystack/fields'
import { defineEvent, type EventPayload } from '@turystack/nestjs-events'
import { dataTransferFailureCodeSchema } from '@turystack/nestjs-file-transfer'
import { z } from 'zod'

const jobId = PrefixedIdSchema('dtj')
const organizationId = PrefixedIdSchema('org')
const userId = PrefixedIdSchema('usr')

/**
 * What the worker is asked to run: ids only (`DTR-7`). Where a continuation
 * starts is the job's state (`resume_from`, `resume_offset`, `result_upload`),
 * read by the worker — never carried by the event.
 */
const requested = z.object({
	data_transfer_job_id: jobId,
	organization_id: organizationId,
	resource: z.string(),
})

const counts = z.object({
	failed: z.number().int().min(0),
	succeeded: z.number().int().min(0),
	total: z.number().int().min(0),
})

export const DataTransferImportRequested = defineEvent(
	'data_transfer.import_requested',
	requested,
)
export type DataTransferImportRequested = EventPayload<
	typeof DataTransferImportRequested
>

export const DataTransferExportRequested = defineEvent(
	'data_transfer.export_requested',
	requested,
)
export type DataTransferExportRequested = EventPayload<
	typeof DataTransferExportRequested
>

export const DataTransferImportFinished = defineEvent(
	'data_transfer.import_finished',
	z.object({
		counts,
		data_transfer_job_id: jobId,
		organization_id: organizationId,
		user_id: userId,
	}),
)

export const DataTransferExportReady = defineEvent(
	'data_transfer.export_ready',
	z.object({
		counts,
		data_transfer_job_id: jobId,
		organization_id: organizationId,
		user_id: userId,
	}),
)

const failed = z.object({
	data_transfer_job_id: jobId,
	failure_code: dataTransferFailureCodeSchema,
	organization_id: organizationId,
	user_id: userId,
})

export const DataTransferImportFailed = defineEvent(
	'data_transfer.import_failed',
	failed,
)

export const DataTransferExportFailed = defineEvent(
	'data_transfer.export_failed',
	failed,
)
