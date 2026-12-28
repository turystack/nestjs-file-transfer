import { pipeline, Readable } from 'node:stream'

import { CsvError, parse } from 'csv-parse'
import { stringify } from 'csv-stringify/sync'

import {
	decoderFor,
	detectEncoding,
	sampleBytes,
	skipBytes,
} from '@/file-transfer.bytes.js'
import { SAMPLE_BYTES } from '@/file-transfer.constants.js'
import {
	FileMalformedError,
	FileTransferInvalidJobError,
} from '@/file-transfer.errors.js'
import { defuseFormula } from '@/file-transfer.formula.js'
import type {
	DataTransferCell,
	DataTransferRowError,
	FileEncoding,
	FileFormatHandler,
	FileHead,
	FormatEncoderInput,
	FormatEvent,
	FormatReadInput,
	RowEncoder,
} from '@/file-transfer.types.js'

/** Delimiters the worker considers, in the order a tie is broken. */
const DELIMITERS = [
	',',
	';',
	'\t',
	'|',
]

const encoder = new TextEncoder()

/**
 * The delimiter of the header row: the candidate seen most often outside
 * quotes before the first line break, `,` when none appears.
 */
export function detectDelimiter(
	sample: Uint8Array,
	encoding: FileEncoding,
): string {
	const text = decoderFor(encoding)(sample)
	const counts = new Map<string, number>()
	let quoted = false

	for (const character of text) {
		if (character === '"') {
			quoted = !quoted
			continue
		}

		if (!quoted && (character === '\n' || character === '\r')) {
			break
		}

		const isDelimiter = DELIMITERS.includes(character)

		if (!quoted && isDelimiter) {
			counts.set(character, (counts.get(character) ?? 0) + 1)
		}
	}

	let best = ','
	let bestCount = 0

	for (const candidate of DELIMITERS) {
		const count = counts.get(candidate) ?? 0

		if (count > bestCount) {
			best = candidate
			bestCount = count
		}
	}

	return best
}

/** A field as text, and whether its bytes were not valid in the encoding. */
type DecodedField = {
	invalid: boolean
	text: string
}

/**
 * Decodes the fields csv-parse hands over (bytes, or text for UTF-16).
 *
 * UTF-8 is settled when the sample held a non-ASCII byte that decoded.
 * A sample of plain ASCII settles nothing: UTF-8 is assumed until the first
 * field that is not ASCII — if it decodes, the file is UTF-8; if not, the
 * file is Windows-1252 from there on (everything before was ASCII, the same
 * in both). Once UTF-8 is settled, a field that does not decode is marked
 * `invalid_encoding`.
 */
function fieldDecoder(
	encoding: FileEncoding,
	settled: boolean,
): (field: unknown) => DecodedField {
	if (encoding === 'utf-16le') {
		return (field) => ({
			invalid: false,
			text: String(field),
		})
	}

	const windows1252 = decoderFor('windows-1252')
	const strict = new TextDecoder('utf-8', {
		fatal: true,
	})
	const loose = decoderFor('utf-8')
	let mode: FileEncoding = encoding
	let decided = settled || encoding !== 'utf-8'

	return (field) => {
		const bytes = field as Uint8Array

		if (mode === 'windows-1252') {
			return {
				invalid: false,
				text: windows1252(bytes),
			}
		}

		try {
			const text = strict.decode(bytes)

			if (!decided) {
				const hasHighByte = bytes.some((byte) => byte >= 0x80)

				if (hasHighByte) {
					decided = true
				}
			}

			return {
				invalid: false,
				text,
			}
		} catch {
			if (!decided) {
				decided = true
				mode = 'windows-1252'

				return {
					invalid: false,
					text: windows1252(bytes),
				}
			}

			return {
				invalid: true,
				text: loose(bytes),
			}
		}
	}
}

/**
 * The header row. A name given twice would make one column overwrite the
 * other, so the file is refused; an empty name (a trailing delimiter) is
 * kept, and its column is not read.
 */
function headersOf(fields: readonly DecodedField[]): string[] {
	const headers = fields.map((field) => field.text)
	const named = headers.filter((header) => header !== '')

	const distinctNames = new Set(named)

	if (distinctNames.size !== named.length) {
		throw new FileMalformedError('duplicate_header')
	}

	return headers
}

/** Maps csv-parse's errors to what they mean for the file. */
function malformed(error: CsvError): FileMalformedError {
	if (error.code === 'CSV_QUOTE_NOT_CLOSED') {
		return new FileMalformedError('unclosed_quote')
	}

	if (error.code === 'CSV_MAX_RECORD_SIZE') {
		return new FileMalformedError('row_too_large')
	}

	return new FileMalformedError('invalid_csv')
}

async function* asBuffers(
	chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Buffer> {
	for await (const chunk of chunks) {
		yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
	}
}

type CsvParseOutput = {
	info: {
		bytes: number
	}
	record: unknown[]
}

async function* readCsv(input: FormatReadInput): AsyncGenerator<FormatEvent> {
	let chunks = input.chunks
	let base = input.offset
	let head: FileHead | null = input.head

	if (!head && input.offset > 0) {
		throw new FileTransferInvalidJobError('resume_invalid')
	}

	let encoding: FileEncoding
	let delimiter: string
	let bom = false
	let settled = true

	if (head) {
		encoding = head.encoding
		delimiter = head.delimiter ?? ','
		settled = head.encoding_settled
		yield {
			head,
			kind: 'head',
		}
	} else {
		const sampled = await sampleBytes(chunks, SAMPLE_BYTES)
		const detected = detectEncoding(sampled.sample.subarray(0, SAMPLE_BYTES))

		encoding = input.options.csv?.encoding ?? detected.encoding
		const bomLength = detected.encoding === encoding ? detected.bom_length : 0

		settled = input.options.csv?.encoding !== undefined || bomLength > 0

		if (!settled) {
			const head = sampled.sample.subarray(0, SAMPLE_BYTES)

			settled = head.some((byte) => byte >= 0x80)
		}

		bom = bomLength > 0
		delimiter =
			input.options.csv?.delimiter ??
			detectDelimiter(sampled.sample.subarray(bomLength), encoding)
		chunks = skipBytes(sampled.chunks, bomLength)
		base = bomLength
	}

	const decode = fieldDecoder(encoding, settled)
	const source = Readable.from(asBuffers(chunks))
	const parser = parse({
		delimiter,
		encoding: encoding === 'utf-16le' ? 'utf16le' : null,
		info: true,
		max_record_size: input.options.maxRowBytes,
		relax_column_count: true,
		relax_quotes: true,
		skip_empty_lines: true,
	})

	let failure: Error | null = null

	pipeline(source, parser, (error) => {
		failure = error ?? null
	})

	let rowNumber = input.first_row_number

	try {
		for await (const output of parser as AsyncIterable<CsvParseOutput>) {
			const fields = output.record.map(decode)
			const endOffset = base + output.info.bytes

			if (!head) {
				head = {
					bom,
					data_offset: endOffset,
					delimiter,
					encoding,
					encoding_settled: settled,
					headers: headersOf(fields),
				}
				yield {
					head,
					kind: 'head',
				}
				continue
			}

			const headers = head.headers ?? []
			const values: Record<string, DataTransferCell> = {}
			const errors: DataTransferRowError[] = []

			for (const [index, header] of headers.entries()) {
				const field = fields[index]

				if (field && header !== '') {
					values[header] = field.text

					if (field.invalid) {
						errors.push({
							code: 'invalid_encoding',
							column: header,
						})
					}
				}
			}

			if (fields.length !== headers.length) {
				errors.unshift({
					code: 'column_count_mismatch',
					column: null,
				})
			}

			yield {
				kind: 'row',
				row: {
					end_offset: endOffset,
					errors,
					row_number: rowNumber,
					values,
				},
			}
			rowNumber += 1
		}
		if (failure) {
			throw failure
		}
	} catch (error) {
		throw error instanceof CsvError ? malformed(error) : error
	} finally {
		parser.destroy()
		source.destroy()
	}

	if (!head) {
		throw new FileMalformedError('no_header')
	}
}

/** A cell as CSV text; a formula is defused with a leading `'`. */
function cellText(
	value: DataTransferCell | undefined,
	defuse: boolean,
): string {
	if (value === null || value === undefined) {
		return ''
	}

	return String(defuse ? defuseFormula(value) : value)
}

function csvEncoder(input: FormatEncoderInput): RowEncoder {
	const columns = input.columns

	if (!columns || columns.length === 0) {
		throw new FileTransferInvalidJobError('columns_missing')
	}

	const delimiter = input.csv?.delimiter ?? ','
	const defuse = input.csv?.escapeFormulas ?? true
	const bom = input.csv?.bom ?? true
	const line = (cells: readonly string[]): Uint8Array =>
		encoder.encode(
			stringify(
				[
					[
						...cells,
					],
				],
				{
					delimiter,
					record_delimiter: 'windows',
				},
			),
		)

	return {
		end: () => new Uint8Array(0),
		row: (values) =>
			line(columns.map((column) => cellText(values[column], defuse))),
		start: () => {
			const header = line(columns.map((column) => cellText(column, defuse)))

			if (!bom) {
				return header
			}

			const withBom = new Uint8Array(header.byteLength + 3)

			withBom.set(
				[
					0xef,
					0xbb,
					0xbf,
				],
				0,
			)
			withBom.set(header, 3)

			return withBom
		},
	}
}

/**
 * CSV through `csv-parse` and `csv-stringify`. Reading detects the BOM, the
 * encoding (UTF-8, UTF-16LE, Windows-1252) and the delimiter from the bytes;
 * fields may hold quotes and line breaks; a row with too few or too many
 * fields is a `failed` record (`column_count_mismatch`). Writing quotes what
 * needs it, ends rows with CRLF, starts with a UTF-8 BOM and defuses
 * formulas — all three on by default.
 */
export function csvFormat(): FileFormatHandler {
	return {
		contentType: 'text/csv',
		encoder: csvEncoder,
		extension: 'csv',
		format: 'csv',
		read: readCsv,
		requiresHead: true,
		seekable: true,
	}
}
