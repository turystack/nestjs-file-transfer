import { parse } from 'csv-parse/sync'
import { describe, expect, it } from 'vitest'

import {
	FileMalformedError,
	FileTransferInvalidJobError,
} from '@/file-transfer.errors.js'
import { bytesOf, chunksOf, collect, textOf } from '@/file-transfer.fixture.js'
import type {
	CsvReadOptions,
	FileHead,
	FormatEvent,
	ParsedRow,
} from '@/file-transfer.types.js'

import { csvFormat, detectDelimiter } from '@/csv/index.js'

const csv = csvFormat()

function read(
	bytes: Uint8Array,
	options: {
		chunk?: number
		csv?: CsvReadOptions
		first?: number
		head?: FileHead | null
		maxRowBytes?: number
		offset?: number
	} = {},
): Promise<FormatEvent[]> {
	return collect(
		csv.read({
			chunks: chunksOf(bytes, options.chunk ?? 1024),
			first_row_number: options.first ?? 1,
			head: options.head ?? null,
			offset: options.offset ?? 0,
			options: {
				...(options.csv && {
					csv: options.csv,
				}),
				maxRowBytes: options.maxRowBytes ?? 1024 * 1024,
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

const headOf = (events: FormatEvent[]): FileHead => {
	const first = events[0]

	if (first?.kind !== 'head') {
		throw new Error('no head')
	}

	return first.head
}

/** The roadmap's example: BOM, `;`, four rows. */
const contacts = bytesOf(
	'﻿nome;email;empresa\r\nRafael;rafael@northwind.example;Northwind\r\nAna;ana@;Acme\r\n;bia@contoso.example;Contoso\r\nRafael Silva;rafael@northwind.example;Northwind\r\n',
)

describe('csvFormat: reading', () => {
	it('detects the BOM, UTF-8 and `;`, and reads the rows by header', async () => {
		const events = await read(contacts)
		const head = headOf(events)
		const rows = rowsOf(events)

		expect(head).toEqual({
			bom: true,
			data_offset: 3 + 'nome;email;empresa\r\n'.length,
			delimiter: ';',
			encoding: 'utf-8',
			encoding_settled: true,
			headers: [
				'nome',
				'email',
				'empresa',
			],
		})
		expect(rows.map((row) => row.row_number)).toEqual([
			1,
			2,
			3,
			4,
		])
		expect(rows[2]?.values).toEqual({
			email: 'bia@contoso.example',
			empresa: 'Contoso',
			nome: '',
		})
		expect(rows.at(-1)?.end_offset).toBe(contacts.byteLength)
	})

	it('keeps quotes and line breaks inside a field, whatever the chunk boundaries', async () => {
		const bytes = bytesOf(
			'name,note\n"Ana","said ""hi""\nand left"\nBia,"a, b"\n',
		)
		const whole = rowsOf(await read(bytes))
		const byteByByte = rowsOf(
			await read(bytes, {
				chunk: 1,
			}),
		)

		expect(whole).toEqual(byteByByte)
		expect(whole.map((row) => row.values)).toEqual([
			{
				name: 'Ana',
				note: 'said "hi"\nand left',
			},
			{
				name: 'Bia',
				note: 'a, b',
			},
		])
		expect(whole[0]?.end_offset).toBe(
			bytesOf('name,note\n"Ana","said ""hi""\nand left"\n').byteLength,
		)
	})

	it('records a row with the wrong field count as failed, never drops it', async () => {
		const rows = rowsOf(await read(bytesOf('a,b\n1\n1,2,3\n\n4,5\n')))

		expect(rows).toHaveLength(3)
		expect(rows[0]?.errors).toEqual([
			{
				code: 'column_count_mismatch',
				column: null,
			},
		])
		expect(rows[0]?.values).toEqual({
			a: '1',
		})
		expect(rows[1]?.errors[0]?.code).toBe('column_count_mismatch')
		expect(rows[2]?.errors).toEqual([])
	})

	it('reads Windows-1252 when the bytes are not UTF-8', async () => {
		const bytes = Uint8Array.from([
			...bytesOf('nome;valor\n'),
			0x4a,
			0x6f,
			0xe3,
			0x6f,
			0x3b,
			0x80,
			0x0a,
		])
		const events = await read(bytes)

		expect(headOf(events).encoding).toBe('windows-1252')
		expect(rowsOf(events)[0]?.values).toEqual({
			nome: 'João',
			valor: '€',
		})
	})

	it('reads UTF-16LE with its BOM', async () => {
		const text = 'a\tb\r\nção\t2\r\n'
		const bytes = Uint8Array.from([
			0xff,
			0xfe,
			...Buffer.from(text, 'utf16le'),
		])
		const events = await read(bytes)

		expect(headOf(events)).toMatchObject({
			bom: true,
			delimiter: '\t',
			encoding: 'utf-16le',
		})
		expect(rowsOf(events)[0]).toMatchObject({
			end_offset: bytes.byteLength,
			values: {
				a: 'ção',
				b: '2',
			},
		})
	})

	it('marks a field that breaks UTF-8 after the sample as invalid_encoding', async () => {
		const filler = 'x'.repeat(70 * 1024)
		const bytes = Uint8Array.from([
			...bytesOf(`a,b\nção,0\n${filler},1\n`),
			0xc3,
			0x28,
			0x2c,
			0x32,
			0x0a,
		])
		const rows = rowsOf(await read(bytes))

		expect(rows[2]?.errors).toEqual([
			{
				code: 'invalid_encoding',
				column: 'a',
			},
		])
	})

	it('switches to Windows-1252 when the first non-ASCII byte past an ASCII sample is not UTF-8', async () => {
		const filler = 'x'.repeat(70 * 1024)
		const bytes = Uint8Array.from([
			...bytesOf(`a,b\n${filler},1\n`),
			0x4a,
			0x6f,
			0xe3,
			0x6f,
			0x2c,
			0x80,
			0x0a,
			...bytesOf('ok,2\n'),
		])
		const events = await read(bytes)
		const rows = rowsOf(events)

		expect(headOf(events)).toMatchObject({
			encoding: 'utf-8',
			encoding_settled: false,
		})
		expect(rows[1]).toMatchObject({
			errors: [],
			values: {
				a: 'João',
				b: '€',
			},
		})
		expect(rows[2]?.values).toEqual({
			a: 'ok',
			b: '2',
		})
	})

	it('refuses a header named twice, and skips an empty one', async () => {
		await expect(read(bytesOf('email,email\na@x,b@y\n'))).rejects.toMatchObject(
			{
				problem: 'duplicate_header',
			},
		)
		expect(rowsOf(await read(bytesOf('a,,\n1,2,3\n')))[0]?.values).toEqual({
			a: '1',
		})
	})

	it('takes the delimiter and the encoding when given', async () => {
		const events = await read(bytesOf('a;b|c\n1;2|3\n'), {
			csv: {
				delimiter: '|',
				encoding: 'windows-1252',
			},
		})

		expect(headOf(events)).toMatchObject({
			delimiter: '|',
			encoding: 'windows-1252',
			headers: [
				'a;b',
				'c',
			],
		})
	})

	it('resumes at a byte offset with the head it is given', async () => {
		const events = await read(contacts)
		const head = headOf(events)
		const second = rowsOf(events)[1] as ParsedRow
		const resumed = rowsOf(
			await read(contacts.subarray(second.end_offset ?? 0), {
				first: 3,
				head,
				offset: second.end_offset ?? 0,
			}),
		)

		expect(resumed.map((row) => row.row_number)).toEqual([
			3,
			4,
		])
		expect(resumed[0]?.values.email).toBe('bia@contoso.example')
		expect(resumed.at(-1)?.end_offset).toBe(contacts.byteLength)
	})

	it('refuses a mid-file read without a head', async () => {
		await expect(
			read(contacts, {
				offset: 10,
			}),
		).rejects.toBeInstanceOf(FileTransferInvalidJobError)
	})

	it('fails the file on an unclosed quote', async () => {
		await expect(read(bytesOf('a,b\n"1,2\n3,4\n'))).rejects.toMatchObject({
			problem: 'unclosed_quote',
		})
	})

	it('fails the file on a row above maxRowBytes', async () => {
		await expect(
			read(bytesOf(`a\n${'y'.repeat(200)}\n`), {
				maxRowBytes: 100,
			}),
		).rejects.toMatchObject({
			problem: 'row_too_large',
		})
	})

	it('fails an empty file: there is no header', async () => {
		await expect(read(new Uint8Array(0))).rejects.toBeInstanceOf(
			FileMalformedError,
		)
	})

	it('refuses UTF-16BE', async () => {
		await expect(
			read(
				Uint8Array.from([
					0xfe,
					0xff,
					0,
					0x61,
				]),
			),
		).rejects.toMatchObject({
			problem: 'encoding_not_supported',
		})
	})
})

describe('detectDelimiter', () => {
	it.each([
		[
			'a,b,c\n',
			',',
		],
		[
			'a;b;c\n',
			';',
		],
		[
			'a\tb\n',
			'\t',
		],
		[
			'a|b\n',
			'|',
		],
		[
			'"x;y",b,c\n',
			',',
		],
		[
			'single\n',
			',',
		],
		[
			'a;b\r\nc,d,e,f',
			';',
		],
	])('reads %j as %j', (text, delimiter) => {
		expect(detectDelimiter(bytesOf(text), 'utf-8')).toBe(delimiter)
	})
})

describe('csvFormat: writing', () => {
	it('writes a BOM and the header, quotes what needs it and ends rows with CRLF', () => {
		const encoder = csv.encoder({
			columns: [
				'name',
				'note',
			],
		})
		const text = textOf(
			Uint8Array.from([
				...encoder.start(),
				...encoder.row(
					{
						name: 'Ana',
						note: 'a, "b"\nc',
					},
					true,
				),
				...encoder.row(
					{
						name: null,
						note: 3,
					},
					false,
				),
				...encoder.end(),
			]),
		)

		expect(text.startsWith('﻿')).toBe(false)
		expect(text).toBe('name,note\r\nAna,"a, ""b""\nc"\r\n,3\r\n')
	})

	it('defuses formulas, and leaves numbers alone', () => {
		const encoder = csv.encoder({
			columns: [
				'v',
			],
			csv: {
				bom: false,
			},
		})
		const values = [
			'=1+1',
			'+cmd',
			'-2',
			'@SUM(A1)',
			'\tx',
			'ok',
		]
		const lines = values.map((v) =>
			textOf(
				encoder.row(
					{
						v,
					},
					false,
				),
			),
		)

		expect(lines).toEqual([
			"'=1+1\r\n",
			"'+cmd\r\n",
			"'-2\r\n",
			"'@SUM(A1)\r\n",
			"'\tx\r\n",
			'ok\r\n',
		])
		expect(
			textOf(
				encoder.row(
					{
						v: -2,
					},
					false,
				),
			),
		).toBe('-2\r\n')
	})

	it('keeps formulas when told to, with another delimiter', () => {
		const encoder = csv.encoder({
			columns: [
				'a',
				'b',
			],
			csv: {
				bom: false,
				delimiter: ';',
				escapeFormulas: false,
			},
		})

		expect(
			parse(
				textOf(
					encoder.row(
						{
							a: '=1',
							b: true,
						},
						false,
					),
				),
				{
					delimiter: ';',
				},
			),
		).toEqual([
			[
				'=1',
				'true',
			],
		])
	})

	it('starts with a UTF-8 BOM by default', () => {
		const start = csv
			.encoder({
				columns: [
					'a',
				],
			})
			.start()

		expect([
			...start.subarray(0, 3),
		]).toEqual([
			0xef,
			0xbb,
			0xbf,
		])
	})

	it('needs the columns', () => {
		expect(() => csv.encoder({})).toThrow(FileTransferInvalidJobError)
	})
})
