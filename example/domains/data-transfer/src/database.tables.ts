import { databaseSchema } from '@acme/database'
import {
	defineDatabaseTables,
	type InferDatabaseTables,
} from '@turystack/nestjs-database'

import { DataTransferJob } from './entities/data-transfer-job/data-transfer-job.entity.js'
import { DataTransferRecord } from './entities/data-transfer-record/data-transfer-record.entity.js'

export const dataTransferTables = defineDatabaseTables(databaseSchema, {
	data_transfer_job: {
		entity: DataTransferJob,
	},
	data_transfer_record: {
		entity: DataTransferRecord,
	},
})

declare module '@turystack/nestjs-database' {
	interface DatabaseTableRegistry
		extends InferDatabaseTables<typeof dataTransferTables> {}
}
