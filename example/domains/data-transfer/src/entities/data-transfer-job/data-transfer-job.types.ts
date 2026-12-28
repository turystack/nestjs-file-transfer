import type { z } from 'zod'

import type {
	dataTransferDirectionSchema,
	dataTransferResourceSchema,
} from './data-transfer-job.schema.js'

export type DataTransferDirection = z.infer<typeof dataTransferDirectionSchema>

export type DataTransferResourceName = z.infer<
	typeof dataTransferResourceSchema
>

/** How many records of a job ended in each status (`DTR-6`). */
export type DataTransferCounts = {
	failed: number
	succeeded: number
	total: number
}
