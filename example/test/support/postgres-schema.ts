import { databaseSchema } from '@acme/database'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { is, SQL } from 'drizzle-orm'
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core'

/**
 * The DDL of `packages/database`, rendered from the same Drizzle tables the
 * repositories are built from — the project keeps no migrations, and
 * drizzle-kit is not installed. Each column takes its SQL type, `NOT NULL`,
 * primary key and default from the column object; each index its name,
 * uniqueness and columns. What this renderer does not know — a foreign key, a
 * check, a partial or expression index — throws instead of being left out, so
 * the test database never quietly differs from the schema.
 */
export function schemaStatements(): string[] {
	const tables = materializeSchema(
		databaseSchema(createSchemaBuilder()),
	) as Record<string, PgTable>
	const dialect = new PgDialect()

	return Object.values(tables).flatMap((table) =>
		tableStatements(table, dialect),
	)
}

/** The tables `schemaStatements` creates, for a `TRUNCATE` or a `DROP`. */
export function schemaTableNames(): string[] {
	const tables = materializeSchema(
		databaseSchema(createSchemaBuilder()),
	) as Record<string, PgTable>

	return Object.values(tables).map((table) => getTableConfig(table).name)
}

/** One table's statements: `CREATE TABLE`, then each `CREATE INDEX`. */
export function tableStatements(
	table: PgTable,
	dialect = new PgDialect(),
): string[] {
	const config = getTableConfig(table)
	const unsupported = [
		config.foreignKeys.length > 0 && 'foreign keys',
		config.checks.length > 0 && 'checks',
		config.primaryKeys.length > 0 && 'a composite primary key',
		config.policies.length > 0 && 'policies',
		config.enableRLS && 'row-level security',
		config.schema && `a schema (${config.schema})`,
	].filter(Boolean)

	if (unsupported.length > 0) {
		throw new Error(
			`[postgres-schema] ${config.name} declares ${unsupported.join(', ')}, which this renderer does not write — teach it before testing against it`,
		)
	}

	const columns = config.columns.map((column) => {
		if (column.generatedIdentity) {
			throw new Error(
				`[postgres-schema] ${config.name}.${column.name} is an identity column, which this renderer does not write`,
			)
		}

		return [
			quote(column.name),
			column.getSQLType(),
			column.primary ? 'PRIMARY KEY' : '',
			column.notNull && !column.primary ? 'NOT NULL' : '',
			column.isUnique
				? `${column.uniqueName ? `CONSTRAINT ${quote(column.uniqueName)} ` : ''}UNIQUE${nulls(column.uniqueType === 'not distinct')}`
				: '',
			column.default === undefined
				? ''
				: `DEFAULT ${defaultOf(column.default, dialect)}`,
			column.generated
				? `GENERATED ALWAYS AS (${expression(column.generated.as, dialect)}) STORED`
				: '',
		]
			.filter(Boolean)
			.join(' ')
	})
	const constraints = config.uniqueConstraints.map((constraint) => {
		const name = constraint.getName()

		if (!name) {
			throw new Error(
				`[postgres-schema] ${config.name} has an unnamed unique constraint, which this renderer does not write`,
			)
		}

		return `CONSTRAINT ${quote(name)} UNIQUE${nulls(constraint.nullsNotDistinct)} (${constraint.columns
			.map((column) => quote(column.name))
			.join(', ')})`
	})
	const indexes = config.indexes.map(({ config: index }) => {
		if (index.where || !index.name) {
			throw new Error(
				`[postgres-schema] ${config.name} has an index this renderer does not write (partial, or unnamed)`,
			)
		}

		const parts = index.columns.map((column) => {
			if (is(column, SQL) || !column || !('indexConfig' in column)) {
				throw new Error(
					`[postgres-schema] ${index.name} indexes an expression, which this renderer does not write`,
				)
			}

			const { nulls: placed, opClass, order } = column.indexConfig ?? {}

			return [
				quote(column.name as string),
				opClass ?? '',
				order ? order.toUpperCase() : '',
				placed ? `NULLS ${placed.toUpperCase()}` : '',
			]
				.filter(Boolean)
				.join(' ')
		})
		const storage = Object.entries(index.with ?? {})

		return [
			`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX${index.concurrently ? ' CONCURRENTLY' : ''} ${quote(index.name)}`,
			`ON ${index.only ? 'ONLY ' : ''}${quote(config.name)}`,
			`USING ${index.method ?? 'btree'} (${parts.join(', ')})`,
			storage.length > 0
				? `WITH (${storage.map(([key, value]) => `${key} = ${value}`).join(', ')})`
				: '',
		]
			.filter(Boolean)
			.join(' ')
	})

	return [
		`CREATE TABLE ${quote(config.name)} (\n\t${[
			...columns,
			...constraints,
		].join(',\n\t')}\n)`,
		...indexes,
	]
}

function nulls(notDistinct: boolean): string {
	return notDistinct ? ' NULLS NOT DISTINCT' : ''
}

/** A generated column's expression: SQL, a callback building it, or a value. */
function expression(value: unknown, dialect: PgDialect): string {
	const built = typeof value === 'function' ? (value as () => unknown)() : value

	return is(built, SQL) ? inline(built, dialect) : defaultOf(built, dialect)
}

function inline(value: SQL, dialect: PgDialect): string {
	const query = dialect.sqlToQuery(value)

	if (query.params.length > 0) {
		throw new Error(
			`[postgres-schema] an expression with bound values (${query.sql}) is not written`,
		)
	}

	return query.sql
}

function defaultOf(value: unknown, dialect: PgDialect): string {
	if (is(value, SQL)) {
		return inline(value, dialect)
	}

	if (
		typeof value === 'number' ||
		typeof value === 'bigint' ||
		typeof value === 'boolean'
	) {
		return String(value)
	}

	if (typeof value === 'string') {
		return literal(value)
	}

	return `${literal(JSON.stringify(value))}::jsonb`
}

function quote(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`
}

function literal(text: string): string {
	return `'${text.replaceAll("'", "''")}'`
}
