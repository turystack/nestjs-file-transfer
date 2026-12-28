import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { FileTransferInvalidJobError } from '@/file-transfer.errors.js'
import {
	rowFailed,
	rowFromSchema,
	rowSucceeded,
	toCell,
	toRowValues,
} from '@/file-transfer.rows.js'
import type {
	DataTransferRowError,
	SourceValues,
	TransformContext,
} from '@/file-transfer.types.js'

const contactRowSchema = z.object({
	company: z.string().optional(),
	email: z.email(),
	name: z.string().min(1),
})

const context = (row_values: SourceValues): TransformContext => ({
	row_number: 7,
	row_values: toRowValues(row_values),
})

function mapContact(values: SourceValues): z.input<typeof contactRowSchema> {
	return {
		company: String(values.empresa ?? ''),
		email: String(values.email ?? ''),
		name: String(values.nome ?? ''),
	}
}

describe('rowFromSchema', () => {
	const toContact = rowFromSchema(contactRowSchema, mapContact)

	it('gives a succeeded row with the parsed data, typed as the output', async () => {
		const values = {
			email: 'rafael@northwind.example',
			empresa: 'Northwind',
			nome: 'Rafael',
		}
		const result = await toContact(values, context(values))

		expect(result).toEqual({
			data: {
				company: 'Northwind',
				email: 'rafael@northwind.example',
				name: 'Rafael',
			},
			errors: [],
			row_number: 7,
			row_values: values,
			status: 'succeeded',
		})

		if (result.status === 'succeeded') {
			const name: string = result.data.name

			expect(name).toBe('Rafael')
		}
	})

	it('names the column and the code of each broken rule, never the message', async () => {
		const invalid = {
			email: 'ana@',
			empresa: 'Acme',
			nome: 'Ana',
		}
		const blank = {
			email: 'bia@contoso.example',
			empresa: 'Contoso',
			nome: '',
		}

		expect((await toContact(invalid, context(invalid))).errors).toEqual([
			{
				code: 'invalid_email',
				column: 'email',
			},
		])
		expect(await toContact(blank, context(blank))).toMatchObject({
			data: null,
			errors: [
				{
					code: 'required',
					column: 'name',
				},
			],
			status: 'failed',
		})
	})

	it('takes a refine code from params, and keeps Zod codes otherwise', async () => {
		const schema = z
			.object({
				price: z.number().optional(),
				sku: z.string().regex(/^[A-Z]+$/),
				stock: z.number().int().max(10),
			})
			.refine((row) => row.price !== undefined, {
				params: {
					code: 'price_missing',
				},
				path: [
					'price',
				],
			})
			.refine(() => false)
		const transform = rowFromSchema(schema)
		const values = {
			sku: 'abc',
			stock: 11,
		}

		const result = await transform(values, context(values))

		expect(result.errors).toEqual(
			expect.arrayContaining<DataTransferRowError>([
				{
					code: 'invalid_format',
					column: 'sku',
				},
				{
					code: 'too_big',
					column: 'stock',
				},
			]),
		)
	})

	it('reports a refine without params as invalid on the whole row', async () => {
		const schema = z
			.object({
				a: z.string(),
			})
			.refine(() => false)
		const result = await rowFromSchema(schema)(
			{
				a: 'x',
			},
			context({
				a: 'x',
			}),
		)

		expect(result.errors).toEqual([
			{
				code: 'invalid',
				column: null,
			},
		])
	})

	it('runs async refinements and keeps one error per column and code', async () => {
		const schema = z.object({
			code: z.string().refine(async (value) => value !== 'taken', {
				params: {
					code: 'code_taken',
				},
			}),
			tags: z.array(z.string().min(2)),
		})
		const values = {
			code: 'taken',
			tags: [
				'a',
				'b',
			],
		}
		const result = await rowFromSchema(schema)(values, context(values))

		expect(result.errors).toHaveLength(2)
		expect(result.errors).toEqual(
			expect.arrayContaining<DataTransferRowError>([
				{
					code: 'code_taken',
					column: 'code',
				},
				{
					code: 'too_small',
					column: 'tags',
				},
			]),
		)
	})

	it('gives a refine on the price its params code', async () => {
		const schema = z
			.object({
				price: z.number().optional(),
			})
			.refine((row) => row.price !== undefined, {
				params: {
					code: 'price_missing',
				},
				path: [
					'price',
				],
			})
		const result = await rowFromSchema(schema)({}, context({}))

		expect(result.errors).toEqual([
			{
				code: 'price_missing',
				column: 'price',
			},
		])
	})

	it('answers a non-object input as one whole-row error', async () => {
		const result = await rowFromSchema(
			z.object({
				a: z.string(),
			}),
			() =>
				5 as unknown as {
					a: string
				},
		)({}, context({}))

		expect(result.errors).toEqual([
			{
				code: 'invalid_type',
				column: null,
			},
		])
	})
})

describe('rowSucceeded · rowFailed', () => {
	it('copy the context into the record', () => {
		const rowContext = context({
			a: '1',
		})

		expect(
			rowSucceeded(
				{
					a: 1,
				},
				rowContext,
			),
		).toEqual({
			data: {
				a: 1,
			},
			errors: [],
			row_number: 7,
			row_values: {
				a: '1',
			},
			status: 'succeeded',
		})
		expect(
			rowFailed(
				[
					{
						code: 'price_missing',
						column: 'price',
					},
				],
				rowContext,
			),
		).toEqual({
			data: null,
			errors: [
				{
					code: 'price_missing',
					column: 'price',
				},
			],
			row_number: 7,
			row_values: {
				a: '1',
			},
			status: 'failed',
		})
	})

	it('refuses a failed row with no error', () => {
		expect(() =>
			rowFailed(
				[] as unknown as [
					DataTransferRowError,
				],
				context({}),
			),
		).toThrow(FileTransferInvalidJobError)
	})
})

describe('toCell · toRowValues', () => {
	it('keeps cells and flattens the rest', () => {
		expect(
			[
				'a',
				1,
				true,
				null,
				undefined,
				Number.NaN,
				new Date('2026-10-25T00:00:00.000Z'),
				new Date('invalid'),
				{
					b: 1,
				},
				[
					1,
				],
				10n,
			].map(toCell),
		).toEqual([
			'a',
			1,
			true,
			null,
			null,
			'NaN',
			'2026-10-25T00:00:00.000Z',
			null,
			'{"b":1}',
			'[1]',
			'10',
		])
	})

	it('reads the top-level cells of a plain object only', () => {
		expect(
			toRowValues({
				a: 1,
				b: undefined,
				c: {
					d: 1,
				},
			}),
		).toEqual({
			a: 1,
			c: '{"d":1}',
		})
		expect(toRowValues(null)).toEqual({})
		expect(
			toRowValues([
				1,
			]),
		).toEqual({})
		expect(toRowValues('x')).toEqual({})
	})
})
