import { describe, expect, it } from 'vitest'

import { FileTransferInvalidJobError } from '@/file-transfer.errors.js'
import { bytesOf, chunksOf, collect, textOf } from '@/file-transfer.fixture.js'
import type { FormatEvent, ParsedRow } from '@/file-transfer.types.js'

import { jsonFormat } from '@/json/index.js'

const json = jsonFormat()

function read(
	bytes: Uint8Array,
	options: {
		chunk?: number
		offset?: number
	} = {},
): Promise<FormatEvent[]> {
	return collect(
		json.read({
			chunks: chunksOf(bytes, options.chunk ?? 1024),
			first_row_number: 1,
			head: null,
			offset: options.offset ?? 0,
			options: {
				maxRowBytes: 1024,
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

describe('jsonFormat: reading', () => {
	it('reads the elements of a top-level array, across chunk boundaries', async () => {
		const bytes = bytesOf(
			'﻿[{"name":"Ana","tags":["a"]},\n 7, {"name":"João"}, null]',
		)
		const events = await read(bytes, {
			chunk: 2,
		})
		const rows = rowsOf(events)

		expect(events[0]).toMatchObject({
			head: {
				bom: true,
				data_offset: 3,
			},
		})
		expect(rows.map((row) => row.errors[0]?.code ?? 'ok')).toEqual([
			'ok',
			'invalid_row',
			'ok',
			'invalid_row',
		])
		expect(rows[0]?.values).toEqual({
			name: 'Ana',
			tags: [
				'a',
			],
		})
		expect(rows[2]?.values).toEqual({
			name: 'João',
		})
		expect(rows[1]?.source).toBe(7)
		expect(rows.every((row) => row.end_offset === null)).toBe(true)
	})

	it('fails the file on a syntax error', async () => {
		const seen: ParsedRow[] = []
		const events = json.read({
			chunks: chunksOf(
				bytesOf(`[{"a":1}, ${' '.repeat(100_000)} {"a": }]`),
				1024,
			),
			first_row_number: 1,
			head: null,
			offset: 0,
			options: {
				maxRowBytes: 1024,
			},
		})

		await expect(
			(async () => {
				for await (const event of events) {
					if (event.kind === 'row') {
						seen.push(event.row)
					}
				}
			})(),
		).rejects.toMatchObject({
			problem: 'invalid_json',
		})
		expect(seen.length).toBeLessThanOrEqual(1)
	})

	it('fails a file that is not an array', async () => {
		await expect(read(bytesOf('{"a":1}'))).rejects.toMatchObject({
			problem: 'invalid_json',
		})
	})

	it('fails bytes that are not UTF-8', async () => {
		await expect(
			read(
				Uint8Array.from([
					...bytesOf('[{"a":"'),
					0xc3,
					0x28,
					...bytesOf('"}]'),
				]),
			),
		).rejects.toMatchObject({
			problem: 'encoding_not_supported',
		})
	})

	it('refuses UTF-16 and a mid-file read', async () => {
		await expect(
			read(
				Uint8Array.from([
					0xff,
					0xfe,
					0x5b,
					0,
				]),
			),
		).rejects.toMatchObject({
			problem: 'encoding_not_supported',
		})
		await expect(
			read(bytesOf('[]'), {
				offset: 5,
			}),
		).rejects.toBeInstanceOf(FileTransferInvalidJobError)
	})
})

describe('jsonFormat: writing', () => {
	it('writes an array that parses back', () => {
		const encoder = json.encoder({})
		const text = textOf(
			Uint8Array.from([
				...encoder.start(),
				...encoder.row(
					{
						a: 1,
					},
					true,
				),
				...encoder.row(
					{
						a: 'x',
					},
					false,
				),
				...encoder.end(),
			]),
		)

		expect(JSON.parse(text)).toEqual([
			{
				a: 1,
			},
			{
				a: 'x',
			},
		])
		expect(
			JSON.parse(
				textOf(
					Uint8Array.from([
						...encoder.start(),
						...encoder.end(),
					]),
				),
			),
		).toEqual([])
	})
})
