import { generateId } from '@turystack/fields/id'

import { type Row, type TestTable, WriteLog } from './test-table.js'

/**
 * One table of `@turystack/nestjs-database`, in memory — the methods the
 * worker calls, with the same contracts: rows hydrated by the entity, the
 * Drizzle `where`/`orderBy` callbacks evaluated over the stored rows, `upsert`
 * and `upsertMany` on their target (two rows of one call sharing it refused),
 * and the unique indexes enforced. Every write is counted, and a write can be
 * made to fail once.
 */

type Predicate = (row: Row) => boolean

type Column = {
	column: string
}

type Order = {
	column: string
	direction: 1 | -1
}

type Callback<T> = (fields: Record<string, Column>, operators: Operators) => T

type Operators = typeof operators

const fields = new Proxy(
	{},
	{
		get: (_target, column: string): Column => ({
			column,
		}),
	},
) as Record<string, Column>

function comparable(value: unknown): unknown {
	return value instanceof Date ? value.getTime() : value
}

function compare(a: unknown, b: unknown): number {
	const left = comparable(a) as string | number
	const right = comparable(b) as string | number

	return left < right ? -1 : left > right ? 1 : 0
}

const operators = {
	and: (...predicates: (Predicate | undefined)[]): Predicate => {
		const present = predicates.filter(
			(predicate): predicate is Predicate => predicate !== undefined,
		)

		return (row) => present.every((predicate) => predicate(row))
	},
	asc: ({ column }: Column): Order => ({
		column,
		direction: 1,
	}),
	desc: ({ column }: Column): Order => ({
		column,
		direction: -1,
	}),
	eq:
		({ column }: Column, value: unknown): Predicate =>
		(row) =>
			comparable(row[column]) === comparable(value),
	gt:
		({ column }: Column, value: unknown): Predicate =>
		(row) =>
			compare(row[column], value) > 0,
	isNull:
		({ column }: Column): Predicate =>
		(row) =>
			row[column] === null || row[column] === undefined,
	lte:
		({ column }: Column, value: unknown): Predicate =>
		(row) =>
			compare(row[column], value) <= 0,
	ne:
		({ column }: Column, value: unknown): Predicate =>
		(row) =>
			row[column] !== null &&
			row[column] !== undefined &&
			comparable(row[column]) !== comparable(value),
	or: (...predicates: (Predicate | undefined)[]): Predicate => {
		const present = predicates.filter(
			(predicate): predicate is Predicate => predicate !== undefined,
		)

		return (row) => present.some((predicate) => predicate(row))
	},
}

function keyOf(columns: string[], row: Row): string {
	return JSON.stringify(columns.map((column) => comparable(row[column])))
}

/** What `upsert` and `upsertMany` take besides their data. */
type Upsert = {
	target: string[]
	where?: Callback<Predicate>
}

/** When the first id a table makes in memory was made. */
const FIRST_ID_AT = Date.UTC(2026, 9, 25, 12)

export type MemoryTableOptions<E> = {
	hydrate: (row: never) => E
	/** The prefix of the table's own id (`schema.id`), made on insert when absent. */
	idPrefix: string
	name: string
	primaryKey: string
	/** Reads skip rows with it set, unless `withDeleted` — as the registration's `softDelete` does. */
	softDelete?: string
	unique: string[][]
}

export class MemoryTable<E> implements TestTable<E> {
	private readonly rows = new Map<string, Row>()
	private readonly log = new WriteLog()
	private next = 0
	private readonly indexes = new Map<string, Map<string, string>>()

	constructor(private readonly options: MemoryTableOptions<E>) {}

	get writes() {
		return this.log.writes
	}

	get upsertedRows() {
		return this.log.upsertedRows
	}

	failNext(
		method: Parameters<WriteLog['failNext']>[0],
		error: Error,
		skip = 0,
	): void {
		this.log.failNext(method, error, skip)
	}

	async seed(rows: Row[]): Promise<void> {
		this.indexes.clear()

		for (const row of rows) {
			this.rows.set(String(row[this.options.primaryKey]), structuredClone(row))
		}
	}

	async size(): Promise<number> {
		return this.rows.size
	}

	async all(): Promise<E[]> {
		return [
			...this.rows.values(),
		].map((row) => this.hydrate(row))
	}

	async findById(id: string): Promise<E | undefined> {
		const row = this.rows.get(id)

		return row ? this.hydrate(row) : undefined
	}

	async findByIdOrThrow(id: string, error: () => Error): Promise<E> {
		const found = await this.findById(id)

		if (!found) {
			throw error()
		}

		return found
	}

	async findMany(
		config: {
			limit?: number
			offset?: number
			orderBy?: Callback<Order[]>
			where?: Callback<Predicate>
			withDeleted?: boolean
		} = {},
	): Promise<E[]> {
		const orders = config.orderBy?.(fields, operators) ?? []
		const rows = this.select(config.where, config.withDeleted).sort((a, b) => {
			for (const order of orders) {
				const result = compare(a[order.column], b[order.column])

				if (result !== 0) {
					return result * order.direction
				}
			}

			return 0
		})
		const start = config.offset ?? 0
		const end = config.limit === undefined ? undefined : start + config.limit

		return rows.slice(start, end).map((row) => this.hydrate(row))
	}

	async count(
		config: { where?: Callback<Predicate>; withDeleted?: boolean } = {},
	): Promise<number> {
		return this.select(config.where, config.withDeleted).length
	}

	async exists(config: {
		where: Callback<Predicate>
		withDeleted?: boolean
	}): Promise<boolean> {
		return this.select(config.where, config.withDeleted).length > 0
	}

	/** `softDeleteById`: the row stays, marked removed now. */
	async softDeleteById(id: string): Promise<void> {
		const row = this.rows.get(id)

		if (!row || !this.options.softDelete) {
			throw new Error(`[memory] cannot soft delete ${this.options.name} ${id}`)
		}

		row[this.options.softDelete] = new Date()
	}

	async insert(data: Row): Promise<E> {
		this.log.record('insert', [
			data,
		])

		return this.hydrate(this.add(data))
	}

	async upsert(
		options: Upsert & {
			data: Row
		},
	): Promise<E> {
		this.log.record('upsert', [
			options,
		])

		return this.hydrate(this.put(options.data, options))
	}

	/** The repository's contract: one call, no target twice in it. */
	async upsertMany(
		options: Upsert & {
			data: Row[]
		},
	): Promise<E[]> {
		this.log.record('upsertMany', [
			options,
		])

		const keys = options.data.map((row) => keyOf(options.target, row))

		if (new Set(keys).size !== keys.length) {
			throw new Error(
				`[memory] upsertMany got two rows with the same (${options.target.join(', ')}) on ${this.options.name}`,
			)
		}

		// Every row or none, as the one statement: refused before any lands.
		for (const row of options.data) {
			this.refused(row, options)
		}

		return options.data.map((row) => this.hydrate(this.put(row, options)))
	}

	/**
	 * The conflicting row the repository's `DO UPDATE … WHERE` would leave
	 * alone — removed, or outside `where` — or none.
	 */
	private refused(data: Row, options: Upsert): void {
		const existing = this.conflicting(data, options.target)
		const removed = this.options.softDelete

		if (
			existing &&
			((removed !== undefined &&
				existing[removed] !== null &&
				existing[removed] !== undefined) ||
				(options.where && !options.where(fields, operators)(existing)))
		) {
			throw new Error(
				`[memory] upsert on ${this.options.name} conflicts with a row it may not update (removed, or outside where)`,
			)
		}
	}

	private conflicting(data: Row, target: string[]): Row | undefined {
		return this.rows.get(this.indexOf(target).get(keyOf(target, data)) ?? '')
	}

	private put(data: Row, options: Upsert): Row {
		this.refused(data, options)

		const existing = this.conflicting(data, options.target)

		if (!existing) {
			return this.add(data)
		}

		this.change(existing, {
			...data,
			[this.options.primaryKey]: existing[this.options.primaryKey],
		})

		return existing
	}

	async updateById(id: string, data: Row): Promise<E> {
		this.log.record('updateById', [
			id,
			data,
		])

		const row = this.rows.get(id)

		if (!row) {
			throw new Error(`[memory] no ${this.options.name} ${id}`)
		}

		this.change(row, data)

		return this.hydrate(row)
	}

	async updateMany(options: {
		data: Row
		where: Callback<Predicate>
	}): Promise<Row[]> {
		this.log.record('updateMany', [
			options,
		])

		const rows = this.select(options.where)

		for (const row of rows) {
			this.change(row, options.data)
		}

		return rows.map((row) => structuredClone(row))
	}

	private select(
		where: Callback<Predicate> | undefined,
		withDeleted = false,
	): Row[] {
		const predicate = where?.(fields, operators) ?? (() => true)
		const removed = this.options.softDelete

		return [
			...this.rows.values(),
		].filter(
			(row) =>
				(withDeleted ||
					removed === undefined ||
					row[removed] === null ||
					row[removed] === undefined) &&
				predicate(row),
		)
	}

	/**
	 * An update, with the repository's `updated_at`: refused from the caller,
	 * and always past the value the row had.
	 */
	private change(row: Row, data: Row): void {
		if ('updated_at' in data) {
			throw new Error(
				`[memory] updated_at on ${this.options.name} is the repository's to write`,
			)
		}

		Object.assign(row, structuredClone(data), {
			updated_at: new Date(
				Math.max(Date.now(), (row.updated_at as Date).getTime() + 1),
			),
		})
	}

	private add(data: Row): Row {
		const now = new Date()
		const row: Row = {
			created_at: now,
			updated_at: now,
			...structuredClone(data),
		}

		row[this.options.primaryKey] ??= this.nextId()
		this.checkUnique(row)
		this.rows.set(String(row[this.options.primaryKey]), row)

		return row
	}

	/**
	 * The table's prefixed id, as the repository makes it — each one a
	 * millisecond after the last, so they increase in insertion order.
	 */
	private nextId(): string {
		this.next += 1

		return generateId(this.options.idPrefix, {
			now: FIRST_ID_AT + this.next,
		})
	}

	/** A unique index: its key → the row's primary key. */
	private indexOf(columns: string[]): Map<string, string> {
		const name = columns.join(',')
		let index = this.indexes.get(name)

		if (!index) {
			if (!this.options.unique.some((unique) => unique.join(',') === name)) {
				throw new Error(
					`[memory] no unique index on ${this.options.name} (${name})`,
				)
			}

			index = new Map()
			this.indexes.set(name, index)

			for (const row of this.rows.values()) {
				index.set(keyOf(columns, row), String(row[this.options.primaryKey]))
			}
		}

		return index
	}

	private checkUnique(row: Row): void {
		for (const columns of this.options.unique) {
			if (
				columns.some(
					(column) => row[column] === null || row[column] === undefined,
				)
			) {
				continue
			}

			const index = this.indexOf(columns)
			const key = keyOf(columns, row)

			if (index.has(key)) {
				throw new Error(
					`[memory] duplicate key on ${this.options.name} (${columns.join(', ')})`,
				)
			}

			index.set(key, String(row[this.options.primaryKey]))
		}
	}

	private hydrate(row: Row): E {
		return this.options.hydrate(structuredClone(row) as never)
	}
}
