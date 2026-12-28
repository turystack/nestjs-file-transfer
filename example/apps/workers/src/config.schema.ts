import { defineConfigSchema, envSchema } from '@turystack/nestjs-config'
import { z } from 'zod'

const MINUTE = 60_000

export const configSchema = defineConfigSchema({
	// Catalogued keys: spelling and validator come from the catalog. The
	// workers stack injects BUCKET_NAME, the project bucket.
	...envSchema('AWS_REGION', 'BUCKET_NAME', 'DATABASE_URL'),
	/**
	 * How long an invocation reads or writes before it stops between batches:
	 * the function's 15 minutes less a margin for the last batch to finish.
	 */
	DATA_TRANSFER_INVOCATION_BUDGET_MILLISECONDS: z.coerce
		.number()
		.int()
		.positive()
		.default(13 * MINUTE),
	/**
	 * A job not written for this long has no invocation alive — longer than
	 * the function's 15 minutes — and the sweep asks for it again.
	 */
	DATA_TRANSFER_STALLED_AFTER_MILLISECONDS: z.coerce
		.number()
		.int()
		.positive()
		.default(20 * MINUTE),
})

declare module '@turystack/nestjs-config' {
	interface ConfigSchemaRegistry {
		schema: typeof configSchema
	}
}
