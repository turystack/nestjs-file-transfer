import { pipeline, Readable } from 'node:stream'

import streamArray from 'stream-json/streamers/stream-array.js'

import { sampleBytes, utf8BomLength } from '@/file-transfer.bytes.js'
import {
	FileMalformedError,
	FileTransferInvalidJobError,
} from '@/file-transfer.errors.js'
import type {
	FileFormatHandler,
	FormatEvent,
	FormatReadInput,
	RowEncoder,
} from '@/file-transfer.types.js'

const encoder = new TextEncoder()

/** Bytes that are not UTF-8, raised while decoding. */
class NotUtf8Error extends Error {}

/** Text from UTF-8 bytes, decoded across chunk boundaries; the BOM is dropped. */
function decodeChunk(decoder: TextDecoder, chunk?: Uint8Array): string {
	try {
		return chunk
			? decoder.decode(chunk, {
					stream: true,
				})
			: decoder.decode()
	} catch {
		throw new NotUtf8Error()
	}
}

/**
 * The source as text. A failure of the source itself (the network, the size
 * ceiling) is kept in `failed`, so the reader tells it apart from a file
 * the parser could not read.
 */
async function* decodeUtf8(
	chunks: AsyncIterable<Uint8Array>,
	failed: {
		error: unknown
	},
): AsyncGenerator<string> {
	const decoder = new TextDecoder('utf-8', {
		fatal: true,
	})

	try {
		for await (const chunk of chunks) {
			yield decodeChunk(decoder, chunk)
		}
	} catch (error) {
		if (!(error instanceof NotUtf8Error)) {
			failed.error = error
		}

		throw error
	}

	yield decodeChunk(decoder)
}

type ArrayItem = {
	key: number
	value: unknown
}

/**
 * A top-level array of objects, through `stream-json`: each element is
 * assembled alone, so memory holds one row, never the array. An element that
 * is not an object is a `failed` record (`invalid_row`); a syntax error ends
 * the file (`FileMalformedError`, `invalid_json`). Read from the start only.
 */
async function* readJson(input: FormatReadInput): AsyncGenerator<FormatEvent> {
	if (input.offset !== 0) {
		throw new FileTransferInvalidJobError('format_unseekable')
	}

	const sampled = await sampleBytes(input.chunks, 4)
	const bomLength = utf8BomLength(sampled.sample)

	yield {
		head: {
			bom: bomLength > 0,
			data_offset: bomLength,
			encoding: 'utf-8',
			encoding_settled: true,
		},
		kind: 'head',
	}

	const failed: {
		error: unknown
	} = {
		error: null,
	}
	const source = Readable.from(decodeUtf8(sampled.chunks, failed))
	const parser = streamArray.withParserAsStream()
	let failure: Error | null = null

	pipeline(source, parser, (error) => {
		failure = error ?? null
	})

	let rowNumber = input.first_row_number

	try {
		for await (const item of parser as AsyncIterable<ArrayItem>) {
			const { value } = item
			const isArray = Array.isArray(value)

			if (value === null || typeof value !== 'object' || isArray) {
				yield {
					kind: 'row',
					row: {
						end_offset: null,
						errors: [
							{
								code: 'invalid_row',
								column: null,
							},
						],
						row_number: rowNumber,
						source: value,
						values: {},
					},
				}
			} else {
				yield {
					kind: 'row',
					row: {
						end_offset: null,
						errors: [],
						row_number: rowNumber,
						source: value,
						values: value as Record<string, unknown>,
					},
				}
			}

			rowNumber += 1
		}

		if (failure) {
			throw failure
		}
	} catch (error) {
		if (failed.error !== null) {
			throw failed.error
		}

		if (error instanceof NotUtf8Error) {
			throw new FileMalformedError('encoding_not_supported')
		}

		throw new FileMalformedError('invalid_json')
	} finally {
		parser.destroy()
		source.destroy()
	}
}

function jsonEncoder(): RowEncoder {
	return {
		end: () => encoder.encode('\n]\n'),
		row: (values, first) =>
			encoder.encode(`${first ? '\n' : ',\n'}${JSON.stringify(values)}`),
		start: () => encoder.encode('['),
	}
}

/**
 * JSON: a top-level array of objects, through `stream-json`. Not seekable —
 * a resumed import reads from the start and skips the rows already done.
 */
export function jsonFormat(): FileFormatHandler {
	return {
		contentType: 'application/json',
		encoder: jsonEncoder,
		extension: 'json',
		format: 'json',
		read: readJson,
		requiresHead: false,
		seekable: false,
	}
}
