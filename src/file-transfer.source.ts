import {
	type HttpClient,
	HttpRangeNotSatisfiableError,
} from '@turystack/nestjs-http'

import { skipBytes } from '@/file-transfer.bytes.js'
import {
	FileRangeNotSupportedError,
	FileTooLargeError,
} from '@/file-transfer.errors.js'

/** A source body, positioned at the offset asked for. */
export type OpenedBody = {
	/** The bytes from `offset` on; empty when the offset is the file's end. */
	chunks: AsyncIterable<Uint8Array>
	offset: number
	/** The file's size, when the source stated it. */
	size_bytes?: number
	/** `206` for a range honoured, `200` for the whole body, `416` at the end. */
	status: number
}

const CONTENT_RANGE = /^bytes (\d+)-\d+\/(\d+|\*)$/

async function* nothing(): AsyncGenerator<Uint8Array> {}

/**
 * Drops the bytes before `offset` of a whole body; a body that ends before
 * it is a file shorter than when it was read — it changed.
 */
async function* skipTo(
	source: AsyncIterable<Uint8Array>,
	offset: number,
): AsyncGenerator<Uint8Array> {
	let seen = 0

	for await (const chunk of skipBytes(
		counting(source, (bytes) => {
			seen += bytes
		}),
		offset,
	)) {
		yield chunk
	}

	if (seen < offset) {
		throw new FileRangeNotSupportedError(offset, 'offset_beyond_size')
	}
}

async function* counting(
	source: AsyncIterable<Uint8Array>,
	count: (bytes: number) => void,
): AsyncGenerator<Uint8Array> {
	for await (const chunk of source) {
		count(chunk.byteLength)
		yield chunk
	}
}

/**
 * Reads a body chunk by chunk from absolute position `start`, failing once
 * the position passes `maxFileSize`. Leaving early cancels the body, so the
 * connection is never held by a reader that stopped.
 */
async function* readBody(
	body: ReadableStream<Uint8Array>,
	start: number,
	maxFileSize: number | undefined,
): AsyncGenerator<Uint8Array> {
	const reader = body.getReader()
	let position = start
	let settled = false

	try {
		for (;;) {
			let next: Awaited<ReturnType<typeof reader.read>>

			try {
				next = await reader.read()
			} catch (error) {
				settled = true
				throw error
			}

			if (next.done) {
				settled = true
				return
			}

			position += next.value.byteLength

			if (maxFileSize !== undefined && position > maxFileSize) {
				throw new FileTooLargeError(maxFileSize, position)
			}

			yield next.value
		}
	} finally {
		if (!settled) {
			await reader.cancel()
		}
	}
}

/** The file's size from a `Content-Range` or a `Content-Length`. */
function sizeOf(headers: Headers, status: number): number | undefined {
	if (status === 206) {
		const total = CONTENT_RANGE.exec(headers.get('content-range') ?? '')?.[2]

		return total && total !== '*' ? Number(total) : undefined
	}

	const length = headers.get('content-length')

	return length === null ? undefined : Number(length)
}

/**
 * GETs `url` from byte `offset` through the lib's http client. A `Range` the
 * source honours (206) must start at the offset; a source that ignores it
 * (200) sends the whole file, and the bytes before the offset are dropped
 * unparsed. A 416 at exactly the file's size is an empty tail — the file was
 * read to the end; anywhere else the file changed and the resume fails.
 */
export async function openBody(
	http: HttpClient,
	url: string,
	input: {
		maxFileSize?: number
		offset: number
	},
): Promise<OpenedBody> {
	const { maxFileSize, offset } = input
	let response: Awaited<ReturnType<HttpClient['stream']>>

	try {
		response = await http.stream(
			url,
			offset > 0
				? {
						headers: {
							range: `bytes=${offset}-`,
						},
					}
				: {},
		)
	} catch (error) {
		if (error instanceof HttpRangeNotSatisfiableError) {
			if (error.size === offset) {
				return {
					chunks: nothing(),
					offset,
					size_bytes: offset,
					status: 416,
				}
			}

			throw new FileRangeNotSupportedError(offset, 'offset_beyond_size')
		}

		throw error
	}

	const { body, headers, status } = response
	const size_bytes = sizeOf(headers, status)

	if (status === 206) {
		const start = CONTENT_RANGE.exec(headers.get('content-range') ?? '')?.[1]

		const startOffset = Number(start)

		if (start === undefined || startOffset !== offset) {
			await body.cancel()
			throw new FileRangeNotSupportedError(offset, 'range_mismatch')
		}
	}

	if (
		maxFileSize !== undefined &&
		size_bytes !== undefined &&
		size_bytes > maxFileSize
	) {
		await body.cancel()
		throw new FileTooLargeError(maxFileSize, size_bytes)
	}

	if (status === 206 || offset === 0) {
		return {
			chunks: readBody(body, offset, maxFileSize),
			offset,
			...(size_bytes !== undefined && {
				size_bytes,
			}),
			status,
		}
	}

	if (size_bytes !== undefined && size_bytes < offset) {
		await body.cancel()
		throw new FileRangeNotSupportedError(offset, 'offset_beyond_size')
	}

	return {
		chunks: skipTo(readBody(body, 0, maxFileSize), offset),
		offset,
		...(size_bytes !== undefined && {
			size_bytes,
		}),
		status,
	}
}
