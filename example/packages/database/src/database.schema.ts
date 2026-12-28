import {
	defineDatabaseSchema,
	type InferDatabaseConfig,
	type PrefixedId,
} from '@turystack/nestjs-database'
import type {
	DataTransferRowError,
	RowValues,
	UploadState,
} from '@turystack/nestjs-file-transfer'

/**
 * Every table keys its rows by a prefixed id the repository makes on insert
 * (`schema.id`): `cnt_…` a contact, `dtj_…` a data transfer job, `dtr_…` a
 * record of one. The organization, the workspace and the user are tables of
 * the product's IAM domain, outside this example: their ids are held in text
 * columns typed by their prefix (`org`, `wks`, `usr`). In the product, beside
 * `iam_organization` & co., each is `schema.idRef('<prefix>')`.
 */
export const databaseSchema = defineDatabaseSchema((schema) => ({
	contact: schema.table(
		{
			company: schema.text(),
			contact_id: schema.id('cnt'),
			created_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			data_transfer_row_key: schema.text(),
			deleted_at: schema.timestamp({
				withTimezone: true,
			}),
			email: schema.text().notNull(),
			name: schema.text().notNull(),
			organization_id: schema.text().$type<PrefixedId<'org'>>().notNull(),
			updated_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			workspace_id: schema.text().$type<PrefixedId<'wks'>>(),
		},
		(table) => [
			schema
				.uniqueIndex('contact_organization_email_key')
				.on(table.organization_id, table.email),
			schema
				.uniqueIndex('contact_data_transfer_row_key')
				.on(table.data_transfer_row_key),
		],
	),
	data_transfer_job: schema.table(
		{
			audience: schema.text().notNull(),
			columns: schema.jsonb().$type<string[]>().notNull(),
			created_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			data_transfer_job_id: schema.id('dtj'),
			direction: schema.text().notNull(),
			failure_code: schema.text(),
			file_name: schema.text(),
			filters: schema.jsonb().$type<Record<string, unknown>>(),
			finished_at: schema.timestamp({
				withTimezone: true,
			}),
			format: schema.text().notNull(),
			idempotency_key: schema.text().notNull(),
			mapping: schema.jsonb().$type<Record<string, string>>(),
			organization_id: schema.text().$type<PrefixedId<'org'>>().notNull(),
			requeue_count: schema.integer().notNull().default(0),
			resource: schema.text().notNull(),
			result_storage_key: schema.text(),
			result_upload: schema.jsonb().$type<UploadState>(),
			resume_from: schema.integer(),
			resume_offset: schema.bigint({
				mode: 'number',
			}),
			row_count: schema.integer(),
			source_storage_key: schema.text(),
			started_at: schema.timestamp({
				withTimezone: true,
			}),
			status: schema.text().notNull(),
			updated_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			user_id: schema.text().$type<PrefixedId<'usr'>>().notNull(),
			workspace_id: schema.text().$type<PrefixedId<'wks'>>(),
		},
		(table) => [
			schema
				.uniqueIndex('data_transfer_job_user_idempotency_key')
				.on(table.user_id, table.idempotency_key),
			schema
				.index('data_transfer_job_person_idx')
				.on(
					table.user_id,
					table.audience,
					table.organization_id,
					table.data_transfer_job_id,
				),
			// the recovery sweep: open jobs nobody wrote for a while
			schema
				.index('data_transfer_job_open_idx')
				.on(table.status, table.updated_at),
		],
	),
	data_transfer_record: schema.table(
		{
			created_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			data_transfer_job_id: schema.idRef('dtj').notNull(),
			data_transfer_record_id: schema.id('dtr'),
			errors: schema.jsonb().$type<DataTransferRowError[]>().notNull(),
			organization_id: schema.text().$type<PrefixedId<'org'>>().notNull(),
			row_number: schema.integer().notNull(),
			row_values: schema.jsonb().$type<RowValues>().notNull(),
			status: schema.text().notNull(),
			updated_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			workspace_id: schema.text().$type<PrefixedId<'wks'>>(),
		},
		(table) => [
			schema
				.uniqueIndex('data_transfer_record_job_row_key')
				.on(table.data_transfer_job_id, table.row_number),
			// Records filtered by status, and the per-status counts (DTR-6)
			schema
				.index('data_transfer_record_job_status_idx')
				.on(table.data_transfer_job_id, table.status, table.row_number),
		],
	),
}))

declare module '@turystack/nestjs-database' {
	interface DatabaseServiceRegistry
		extends InferDatabaseConfig<ReturnType<typeof databaseSchema>> {}
}
