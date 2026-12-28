import { sql } from 'drizzle-orm'
import {
	index,
	integer,
	pgTable,
	text,
	unique,
	uniqueIndex,
	uuid,
} from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { tableStatements } from './support/postgres-schema.js'

/**
 * The Postgres mode creates its tables from this renderer, so a part of the
 * schema it dropped would make the tests run on a database that is not the
 * schema. Each part is written or refused — never left out.
 */
describe('postgres schema renderer', () => {
	it('writes every part of an index: order, nulls, operator class, method, storage, ONLY, CONCURRENTLY', () => {
		const table = pgTable(
			'item',
			{
				id: uuid().primaryKey(),
				name: text().notNull(),
				rank: integer(),
			},
			(item) => [
				index('item_rank_idx')
					.using(
						'btree',
						item.rank.desc().nullsFirst(),
						item.name.op('text_pattern_ops'),
					)
					.with({
						fillfactor: 70,
					}),
				uniqueIndex('item_name_key').onOnly(item.name.asc()),
				index('item_name_idx').on(item.name).concurrently(),
			],
		)

		const [, ranked, named, concurrent] = tableStatements(table)

		// Drizzle's `using()` builds an ONLY index, as `onOnly()` does: written as declared.
		expect(ranked).toBe(
			'CREATE INDEX "item_rank_idx" ON ONLY "item" USING btree ("rank" DESC NULLS FIRST, "name" text_pattern_ops ASC NULLS LAST) WITH (fillfactor = 70)',
		)
		expect(named).toBe(
			'CREATE UNIQUE INDEX "item_name_key" ON ONLY "item" USING btree ("name" ASC NULLS LAST)',
		)
		expect(concurrent).toBe(
			'CREATE INDEX CONCURRENTLY "item_name_idx" ON "item" USING btree ("name" ASC NULLS LAST)',
		)
	})

	it('writes NULLS NOT DISTINCT on a unique column and a unique constraint', () => {
		const table = pgTable(
			'item',
			{
				email: text().unique('item_email_key', {
					nulls: 'not distinct',
				}),
				id: uuid().primaryKey(),
				org: text(),
			},
			(item) => [
				unique('item_org_email_key')
					.on(item.org, item.email)
					.nullsNotDistinct(),
			],
		)

		const [create] = tableStatements(table)

		expect(create).toContain(
			'"email" text CONSTRAINT "item_email_key" UNIQUE NULLS NOT DISTINCT',
		)
		expect(create).toContain(
			'CONSTRAINT "item_org_email_key" UNIQUE NULLS NOT DISTINCT ("org", "email")',
		)
	})

	it('writes a generated column', () => {
		const table = pgTable('item', {
			id: uuid().primaryKey(),
			name: text().notNull(),
			upper_name: text().generatedAlwaysAs(sql`upper(name)`),
		})

		expect(tableStatements(table)[0]).toContain(
			'"upper_name" text GENERATED ALWAYS AS (upper(name)) STORED',
		)
	})

	it('refuses what it does not write: an identity column, a partial index', () => {
		const identity = pgTable('item', {
			id: integer().primaryKey().generatedAlwaysAsIdentity(),
		})
		const partial = pgTable(
			'item',
			{
				id: uuid().primaryKey(),
				name: text(),
			},
			(item) => [
				index('item_name_idx').on(item.name).where(sql`name is not null`),
			],
		)

		expect(() => tableStatements(identity)).toThrow('identity')
		expect(() => tableStatements(partial)).toThrow('partial')
	})
})
