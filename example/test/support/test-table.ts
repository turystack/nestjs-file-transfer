/**
 * What a test reads and arranges on one table, whichever store is behind it:
 * the tables in memory (`memory-table.ts`) or the real repository on Postgres
 * (`postgres-tables.ts`). The worker injects the same object as the table's
 * repository, so every write it makes is counted here, and can be made to fail.
 */

export type Row = Record<string, unknown>

export type WriteMethod =
	| 'insert'
	| 'updateById'
	| 'updateMany'
	| 'upsert'
	| 'upsertMany'

export const WRITE_METHODS: readonly WriteMethod[] = [
	'insert',
	'updateById',
	'updateMany',
	'upsert',
	'upsertMany',
]

export interface TestTable<E> {
	/** Calls of each writing method. */
	readonly writes: Readonly<Record<WriteMethod, number>>
	/** Rows sent through `upsertMany`, every call summed. */
	readonly upsertedRows: number

	/** A later call of `method` — the next, or the one after `skip` calls — throws instead of writing. */
	failNext(method: WriteMethod, error: Error, skip?: number): void

	/** Puts the rows in as given, replacing any row with the same key. */
	seed(rows: Row[]): Promise<void>

	/** Every row, removed ones too. */
	all(): Promise<E[]>

	/** How many rows, removed ones too. */
	size(): Promise<number>

	findById(id: string): Promise<E | undefined>

	/** `softDeleteById`: the row stays, marked removed now. */
	softDeleteById(id: string): Promise<unknown>
}

/** The counting and the planned failures both stores share. */
export class WriteLog {
	readonly writes: Record<WriteMethod, number> = {
		insert: 0,
		updateById: 0,
		updateMany: 0,
		upsert: 0,
		upsertMany: 0,
	}
	upsertedRows = 0

	private failures: {
		error: Error
		method: WriteMethod
		/** Calls of the method still let through before this one fails. */
		skip: number
	}[] = []

	failNext(method: WriteMethod, error: Error, skip = 0): void {
		this.failures.push({
			error,
			method,
			skip,
		})
	}

	/** Counts one call of `method`, and throws when it was planned to fail. */
	record(method: WriteMethod, args: readonly unknown[]): void {
		this.writes[method] += 1

		if (method === 'upsertMany') {
			this.upsertedRows += (
				args[0] as {
					data: unknown[]
				}
			).data.length
		}

		const index = this.failures.findIndex(
			(failure) => failure.method === method,
		)
		const pending = this.failures[index]

		if (!pending) {
			return
		}

		if (pending.skip > 0) {
			pending.skip -= 1
			return
		}

		this.failures.splice(index, 1)

		throw pending.error
	}
}
