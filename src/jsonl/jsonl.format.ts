import {
	concatBytes,
	sampleBytes,
	utf8BomLength,
} from '@/file-transfer.bytes.js'
import { FileMalformedError } from '@/file-transfer.errors.js'
import type {
	DataTransferRowError,
	FileFormatHandler,
	FileHead,
	FormatEvent,
	FormatReadInput,
	ParsedRow,
	RowEncoder,
} from '@/file-transfer.types.js'

const NEWLINE = 0x0a

const encoder = new TextEncoder()

/** Whether a line holds only spaces, tabs and a carriage return. */
function isBlank(line: Uint8Array): boolean {
	return line.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0d)
}

/** A line without its trailing carriage return. */
function trimCarriageReturn(line: Uint8Array): Uint8Array {
	const lastByte = line.at(-1)

	return lastByte === 0x0d ? line.subarray(0, -1) : line
}

function failed(rowNumber: number, endOffset: number, code: string): ParsedRow {
	const errors: DataTransferRowError[] = [
		{
			code,
			column: null,
		},
	]

	return {
		end_offset: endOffset,
		errors,
		row_number: rowNumber,
		values: {},
	}
}

/** One line as a row: an object, or a `failed` row saying why not. */
function parseLine(
	line: Uint8Array,
	rowNumber: number,
	endOffset: number,
	decoder: TextDecoder,
): ParsedRow {
	let text: string

	try {
		text = decoder.decode(trimCarriageReturn(line))
	} catch {
		return failed(rowNumber, endOffset, 'invalid_encoding')
	}

	let value: unknown

	try {
		value = JSON.parse(text)
	} catch {
		return failed(rowNumber, endOffset, 'invalid_json')
	}

	const isArray = Array.isArray(value)

	if (value === null || typeof value !== 'object' || isArray) {
		return failed(rowNumber, endOffset, 'invalid_row')
	}

	return {
		end_offset: endOffset,
		errors: [],
		row_number: rowNumber,
		values: value as Record<string, unknown>,
	}
}

/**
 * Splits the bytes on `\n` — a byte that never occurs inside a UTF-8
 * sequence — so every row knows the exact offset after it. A line longer
 * than `maxRowBytes` is not held: its bytes are dropped up to the next line
 * break and the row is `failed` with `row_too_large`.
 */
async function* readJsonl(input: FormatReadInput): AsyncGenerator<FormatEvent> {
	const { maxRowBytes } = input.options
	const decoder = new TextDecoder('utf-8', {
		fatal: true,
		ignoreBOM: true,
	})
	let chunks = input.chunks
	let position = input.offset
	let head: FileHead = input.head ?? {
		bom: false,
		data_offset: input.offset,
		encoding: 'utf-8',
		encoding_settled: true,
	}

	if (input.offset === 0) {
		const sampled = await sampleBytes(chunks, 4)
		const bomLength = utf8BomLength(sampled.sample)

		head = {
			bom: bomLength > 0,
			data_offset: bomLength,
			encoding: 'utf-8',
			encoding_settled: true,
		}
		chunks = sampled.chunks
	}

	yield {
		head,
		kind: 'head',
	}

	let pending: Uint8Array[] = []
	let pendingLength = 0
	let oversized = false
	let rowNumber = input.first_row_number
	let skip = input.offset === 0 ? head.data_offset : 0

	const finish = (line: Uint8Array, endOffset: number): ParsedRow | null => {
		if (oversized) {
			oversized = false

			return failed(rowNumber, endOffset, 'row_too_large')
		}

		const blank = isBlank(line)

		if (blank) {
			return null
		}

		return parseLine(line, rowNumber, endOffset, decoder)
	}

	for await (const raw of chunks) {
		const chunk = skip > 0 ? raw.subarray(Math.min(skip, raw.byteLength)) : raw
		const start = position + (raw.byteLength - chunk.byteLength)

		skip -= raw.byteLength - chunk.byteLength
		position += raw.byteLength

		let from = 0

		for (;;) {
			const at = chunk.indexOf(NEWLINE, from)

			if (at === -1) {
				if (!oversized) {
					pending.push(chunk.subarray(from))
					pendingLength += chunk.byteLength - from
				}

				if (pendingLength > maxRowBytes) {
					oversized = true
					pending = []
					pendingLength = 0
				}

				break
			}

			const piece = chunk.subarray(from, at)
			const tooLong = pendingLength + piece.byteLength > maxRowBytes

			if (tooLong) {
				oversized = true
			}

			const line = oversized
				? new Uint8Array(0)
				: concatBytes([
						...pending,
						piece,
					])
			const row = finish(line, start + at + 1)

			pending = []
			pendingLength = 0
			from = at + 1

			if (row) {
				yield {
					kind: 'row',
					row,
				}
				rowNumber += 1
			}
		}
	}

	if (pendingLength > 0 || oversized) {
		const row = finish(concatBytes(pending), position)

		if (row) {
			yield {
				kind: 'row',
				row,
			}
		}
	}
}

function jsonlEncoder(): RowEncoder {
	return {
		end: () => new Uint8Array(0),
		row: (values) => encoder.encode(`${JSON.stringify(values)}\n`),
		start: () => new Uint8Array(0),
	}
}

/**
 * JSON Lines, with no dependency: one object per line, UTF-8, a blank line
 * skipped. A line that is not JSON (`invalid_json`), not an object
 * (`invalid_row`) or not UTF-8 (`invalid_encoding`) is a `failed` record and
 * the reading goes on. Resumes by byte range.
 */
export function jsonlFormat(): FileFormatHandler {
	return {
		contentType: 'application/x-ndjson',
		encoder: jsonlEncoder,
		extension: 'jsonl',
		format: 'jsonl',
		read: readJsonl,
		requiresHead: false,
		seekable: true,
	}
}
