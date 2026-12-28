import { contactTables } from '@acme/contact/database.tables.js'
import type { Contact } from '@acme/contact/entities/contact/contact.entity.js'
import { dataTransferTables } from '@acme/data-transfer/database.tables.js'
import type { DataTransferJob } from '@acme/data-transfer/entities/data-transfer-job/data-transfer-job.entity.js'
import type { DataTransferRecord } from '@acme/data-transfer/entities/data-transfer-record/data-transfer-record.entity.js'
import { databaseSchema } from '@acme/database'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import {
	DatabaseModule,
	DatabaseService,
	getRepositoryToken,
} from '@turystack/nestjs-database'

import { schemaStatements, schemaTableNames } from './postgres-schema.js'
import {
	type Row,
	type TestTable,
	WRITE_METHODS,
	WriteLog,
	type WriteMethod,
} from './test-table.js'

/**
 * Set, the end-to-end tests run on this Postgres instead of the tables in
 * memory (`pnpm test:e2e:pg`). Its tables are dropped and created again once
 * per test file, and emptied whenever a worker starts.
 */
export const E2E_DATABASE_URL = process.env.E2E_DATABASE_URL

/** The `pg` pool under the Drizzle client: what the arrangement writes with. */
type Pool = {
	query(text: string, values?: unknown[]): Promise<unknown>
}

/** The repository surface the arrangement reaches, beyond what the worker calls. */
type Repository = {
	count(options: { withDeleted: boolean }): Promise<number>
	findMany(options: {
		orderBy: (
			fields: Record<string, unknown>,
			operators: {
				asc: (column: unknown) => unknown
			},
		) => unknown[]
		withDeleted: boolean
	}): Promise<unknown[]>
	insertMany(rows: Row[]): Promise<unknown[]>
}

const TABLES = {
	contact: 'contact_id',
	data_transfer_job: 'data_transfer_job_id',
	data_transfer_record: 'data_transfer_record_id',
} as const

/** Once per test file: the file's module state is its own. */
let created: Promise<void> | undefined

/**
 * The three tables through the real `@turystack/nestjs-database` — the module
 * the production root registers, the PostgreSQL adapter, the domains' entities
 * and soft delete — each repository wrapped so the test can count its writes
 * and fail one. Every table starts empty, as a worker's tables in memory do.
 */
export async function startPostgresTables(url: string) {
	@Module({
		imports: [
			DatabaseModule.register(
				{
					adapter: 'postgresql',
					postgresql: {
						url,
					},
					schemaResolver: databaseSchema,
				},
				{
					tables: {
						...contactTables,
						...dataTransferTables,
					},
				},
			),
		],
	})
	class TestDatabaseModule {}

	const app = await NestFactory.createApplicationContext(TestDatabaseModule, {
		abortOnError: false,
		logger: false,
	})
	const pool = (
		app.get(DatabaseService).raw as unknown as {
			$client: Pool
		}
	).$client

	created ??= createSchema(pool)
	await created
	await pool.query(
		`TRUNCATE ${schemaTableNames()
			.map((name) => `"${name}"`)
			.join(', ')}`,
	)

	const table = <E>(name: keyof typeof TABLES) =>
		instrument<E>(
			app.get(getRepositoryToken(name), {
				strict: false,
			}),
			name,
			TABLES[name],
			pool,
		)

	return {
		// Closing the module ends its pool: a worker leaves no connection behind.
		stop: () => app.close(),
		tables: {
			contact: table<Contact>('contact'),
			data_transfer_job: table<DataTransferJob>('data_transfer_job'),
			data_transfer_record: table<DataTransferRecord>('data_transfer_record'),
		},
	}
}

async function createSchema(pool: Pool): Promise<void> {
	await pool.query(
		`DROP TABLE IF EXISTS ${schemaTableNames()
			.map((name) => `"${name}"`)
			.join(', ')}`,
	)

	for (const statement of schemaStatements()) {
		await pool.query(statement)
	}
}

/**
 * The real repository, as the worker receives it, plus what the test reads
 * and arranges. A write goes through the log first, so it is counted and may
 * be planned to fail; everything else is the repository untouched.
 */
function instrument<E>(
	repository: object,
	name: string,
	primaryKey: string,
	pool: Pool,
): TestTable<E> {
	const log = new WriteLog()
	const read = repository as Repository
	const helpers: Record<string, unknown> = {
		all: () =>
			read.findMany({
				orderBy: (fields, { asc }) => [
					asc(fields[primaryKey]),
				],
				withDeleted: true,
			}),
		failNext: (method: WriteMethod, error: Error, skip?: number) =>
			log.failNext(method, error, skip),
		seed: async (rows: Row[]) => {
			await pool.query(
				`DELETE FROM "${name}" WHERE "${primaryKey}" = ANY($1)`,
				[
					rows.map((row) => row[primaryKey]),
				],
			)
			// A row read back carries `is_test`, which only the repository writes.
			await read.insertMany(rows.map(({ is_test: _, ...row }) => row))
		},
		size: () =>
			read.count({
				withDeleted: true,
			}),
	}

	return new Proxy(repository, {
		get(target, property) {
			if (property === 'writes') {
				return log.writes
			}

			if (property === 'upsertedRows') {
				return log.upsertedRows
			}

			if (typeof property === 'string' && property in helpers) {
				return helpers[property]
			}

			const value = Reflect.get(target, property, target)

			if (typeof value !== 'function') {
				return value
			}

			if (WRITE_METHODS.includes(property as WriteMethod)) {
				return async (...args: unknown[]) => {
					log.record(property as WriteMethod, args)

					return value.apply(target, args)
				}
			}

			return value.bind(target)
		},
	}) as TestTable<E>
}
