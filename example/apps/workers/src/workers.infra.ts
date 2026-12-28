import { contactTables } from '@acme/contact/database.tables.js'
import { dataTransferTables } from '@acme/data-transfer/database.tables.js'
import { databaseSchema } from '@acme/database'
import { ConfigModule, type ConfigService } from '@turystack/nestjs-config'
import { ContextModule } from '@turystack/nestjs-context'
import { DatabaseModule } from '@turystack/nestjs-database'
import { FileTransferModule } from '@turystack/nestjs-file-transfer'
import { csvFormat } from '@turystack/nestjs-file-transfer/csv'
import { jsonFormat } from '@turystack/nestjs-file-transfer/json'
import { jsonlFormat } from '@turystack/nestjs-file-transfer/jsonl'
import { StorageModule } from '@turystack/nestjs-storage'

import { configSchema } from './config.schema.js'
import { storageContexts } from './storage.contexts.js'
import { AcmeWorkersModule } from './workers.module.js'

/**
 * The global registrations a handler's lambda boots with — once per lambda,
 * at its root (`PRJ-2`). A handler's own module registers only its closure.
 */
export const workersInfra = [
	ConfigModule.register({
		schema: configSchema,
	}),
	ContextModule.register(),
	AcmeWorkersModule,
	DatabaseModule.register(databaseOptions, {
		tables: {
			...contactTables,
			...dataTransferTables,
		},
	}),
	StorageModule.register(storageOptions, {
		contexts: storageContexts,
	}),
	FileTransferModule.register({
		formats: [
			csvFormat(),
			jsonFormat(),
			jsonlFormat(),
		],
	}),
]

function databaseOptions(config: ConfigService) {
	return {
		adapter: 'postgresql' as const,
		postgresql: {
			url: config.get('DATABASE_URL'),
		},
		schemaResolver: databaseSchema,
	}
}

function storageOptions(config: ConfigService) {
	return {
		adapter: 'aws-s3' as const,
		aws: {
			region: config.get('AWS_REGION'),
		},
		bucket: config.get('BUCKET_NAME'),
	}
}
