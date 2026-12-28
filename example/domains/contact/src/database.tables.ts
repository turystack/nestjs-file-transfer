import { databaseSchema } from '@acme/database'
import {
	defineDatabaseTables,
	type InferDatabaseTables,
} from '@turystack/nestjs-database'

import { Contact } from './entities/contact/contact.entity.js'

export const contactTables = defineDatabaseTables(databaseSchema, {
	contact: {
		entity: Contact,
		softDelete: 'deleted_at',
	},
})

declare module '@turystack/nestjs-database' {
	interface DatabaseTableRegistry
		extends InferDatabaseTables<typeof contactTables> {}
}
