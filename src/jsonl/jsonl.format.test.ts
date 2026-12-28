import { describe, expect, it } from 'vitest'

import { FileMalformedError } from '@/file-transfer.errors.js'
import { bytesOf, chunksOf, collect, textOf } from '@/file-transfer.fixture.js'
import type { FormatEvent, ParsedRow } from '@/file-transfer.types.js'

import { jsonlFormat } from '@/jsonl/index.js'

const jsonl = jsonlFormat()

function read(
	bytes: Uint8Array,
	options: {
		chunk?: number
		first?: number
		maxRowBytes?: number
		offset?: number
	} = {},
): Promise<FormatEvent[]> {
	return collect(
		jsonl.read({
			chunks: chunksOf(bytes, options.chunk ?? 1024),
			first_row_number: options.first ?? 1,
			head: null,
			offset: options.offset ?? 0,
			options: {
				maxRowBytes: options.maxRowBytes ?? 1024,
			},
		}),
	)
}

const rowsOf = (events: FormatEvent[]): ParsedRow[] =>
	events.flatMap((event) =>
		event.kind === 'row'
			? [
					event.row,
				]
			: [],
	)

describe('jsonlFormat: reading', () => {
	it('reads one object per line, with the offset after each', async () => {
		const text = '{"a":1}\n{"a":"ção"}\r\n\n  \n{"a":3}'
		const bytes = bytesOf(text)
		const rows = rowsOf(
			await read(bytes, {
				chunk: 3,
			}),
		)

		expect(rows.map((row) => row.values)).toEqual([
			{
				a: 1,
			},
			{
				a: 'ção',
			},
			{
				a: 3,
			},
		])
		expect(rows.map((row) => row.row_number)).toEqual([
			1,
			2,
			3,
		])
		expect(rows[0]?.end_offset).toBe(8)
		expect(rows[1]?.end_offset).toBe(
			bytesOf('{"a":1}\n{"a":"ção"}\r\n').byteLength,
		)
		expect(rows[2]?.end_offset).toBe(bytes.byteLength)
	})

	it('turns a bad line into a failed row and goes on', async () => {
		const bytes = Uint8Array.from([
			...bytesOf('{"a":1}\n{oops\n[1,2]\n"x"\n'),
			0xc3,
			0x28,
			0x0a,
			...bytesOf('{"a":2}\n'),
		])
		const rows = rowsOf(await read(bytes))

		expect(rows.map((row) => row.errors[0]?.code ?? 'ok')).toEqual([
			'ok',
			'invalid_json',
			'invalid_row',
			'invalid_row',
			'invalid_encoding',
			'ok',
		])
		expect(rows[1]?.values).toEqual({})
	})

	it('drops a line above maxRowBytes without holding it, inside a chunk or across', async () => {
		const long = `{"a":"${'z'.repeat(300)}"}`
		const bytes = bytesOf(`${long}\n{"a":1}\n${long}`)

		for (const chunk of [
			7,
			4096,
		]) {
			const rows = rowsOf(
				await read(bytes, {
					chunk,
					maxRowBytes: 100,
				}),
			)

			expect(rows.map((row) => row.errors[0]?.code ?? 'ok')).toEqual([
				'row_too_large',
				'ok',
				'row_too_large',
			])
			expect(rows[1]?.values).toEqual({
				a: 1,
			})
		}
	})

	it('skips a UTF-8 BOM and counts it in the offsets', async () => {
		const bytes = bytesOf('﻿{"a":1}\n')
		const events = await read(bytes)

		expect(events[0]).toEqual({
			head: {
				bom: true,
				data_offset: 3,
				encoding: 'utf-8',
				encoding_settled: true,
			},
			kind: 'head',
		})
		expect(rowsOf(events)[0]).toMatchObject({
			end_offset: bytes.byteLength,
			values: {
				a: 1,
			},
		})
	})

	it('resumes at an offset, numbering from the row given', async () => {
		const bytes = bytesOf('{"a":1}\n{"a":2}\n{"a":3}\n')
		const rows = rowsOf(
			await read(bytes.subarray(8), {
				first: 2,
				offset: 8,
			}),
		)

		expect(
			rows.map((row) => [
				row.row_number,
				row.end_offset,
			]),
		).toEqual([
			[
				2,
				16,
			],
			[
				3,
				24,
			],
		])
	})

	it('refuses UTF-16', async () => {
		await expect(
			read(
				Uint8Array.from([
					0xff,
					0xfe,
					0x7b,
					0,
				]),
			),
		).rejects.toBeInstanceOf(FileMalformedError)
	})
})

describe('jsonlFormat: writing', () => {
	it('writes one object per line, nothing around them', () => {
		const encoder = jsonl.encoder({})

		expect(encoder.start().byteLength).toBe(0)
		expect(encoder.end().byteLength).toBe(0)
		expect(
			textOf(
				encoder.row(
					{
						a: 'x',
						b: null,
					},
					true,
				),
			),
		).toBe('{"a":"x","b":null}\n')
	})
})
