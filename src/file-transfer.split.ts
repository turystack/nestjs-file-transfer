import type { HttpClient } from '@turystack/nestjs-http'

import { concatBytes } from '@/file-transfer.bytes.js'
import { abortAndRethrow, FileMalformedError } from '@/file-transfer.errors.js'
import type { SplitSpec } from '@/file-transfer.jobs.js'
import { openBody } from '@/file-transfer.source.js'
import type {
	FileFormatHandler,
	ObjectUploadPort,
	ParsedRow,
} from '@/file-transfer.types.js'
import { PartUploader } from '@/file-transfer.upload.js'

/** One chunk a split wrote: a file of its own, ready for its own import. */
export type SplitChunk = {
	key: string
	/** Rows of the original file before this chunk — the chunk's import `rowOffset`. */
	row_offset: number
	rows: number
	size_bytes: number
}

/** What a split wrote. */
export type SplitResult = {
	chunks: SplitChunk[]
	/** Rows read from the original file. */
	total: number
}

/**
 * The bytes a parser was fed and has not yet given back as rows. A row's
 * `end_offset` says how far the bytes are accounted for; everything before
 * it is taken, exactly as read.
 */
class ByteTape {
	private chunks: Uint8Array[] = []
	private held = 0
	private start = 0

	/**
	 * @param limit Bytes held before the parser gives a row back — one row
	 * plus the parser's read-ahead. A row longer than that (a JSONL line
	 * above `maxRowBytes`) cannot be carried into a chunk without holding it,
	 * so the split fails instead of growing.
	 */
	constructor(private readonly limit: number) {}

	async *record(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
		for await (const chunk of source) {
			this.chunks.push(chunk)
			this.held += chunk.byteLength

			if (this.held > this.limit) {
				throw new FileMalformedError('row_too_large')
			}

			yield chunk
		}
	}

	/** The bytes from the last take up to absolute offset `until`. */
	take(until: number): Uint8Array {
		const taken: Uint8Array[] = []
		let left = until - this.start

		while (left > 0 && this.chunks.length > 0) {
			const chunk = this.chunks[0] as Uint8Array

			if (chunk.byteLength <= left) {
				taken.push(chunk)
				this.chunks.shift()
				left -= chunk.byteLength
				this.held -= chunk.byteLength
				this.start += chunk.byteLength
			} else {
				taken.push(chunk.subarray(0, left))
				this.chunks[0] = chunk.subarray(left)
				this.held -= left
				this.start += left
				left = 0
			}
		}

		return concatBytes(taken)
	}

	/** Everything left. */
	rest(): Uint8Array {
		const rest = concatBytes(this.chunks)

		this.start += rest.byteLength
		this.held = 0
		this.chunks = []

		return rest
	}
}

type ChunkInput = {
	handler: FileFormatHandler
	http: HttpClient
	index: number
	partSize: number
	row_offset: number
	spec: SplitSpec
	target: ObjectUploadPort
}

/** One chunk being written. */
class ChunkWriter {
	rows = 0

	private constructor(
		private readonly uploader: PartUploader,
		readonly row_offset: number,
	) {}

	static async open(input: ChunkInput): Promise<ChunkWriter> {
		const fileName = input.spec.targetOptions?.file_name?.(input.index)
		const uploader = await PartUploader.open(input.http, input.target, {
			content_type: input.handler.contentType,
			...(fileName !== undefined && {
				file_name: fileName,
			}),
			partSize: input.partSize,
		})

		return new ChunkWriter(uploader, input.row_offset)
	}

	async append(bytes: Uint8Array, row_number: number | null): Promise<void> {
		await this.uploader.append(bytes, row_number)

		if (row_number !== null) {
			this.rows += 1
		}
	}

	async close(tail: Uint8Array): Promise<SplitChunk> {
		const state = await this.uploader.close(tail, 0)

		return {
			key: state.key,
			row_offset: this.row_offset,
			rows: this.rows,
			size_bytes: state.size_bytes,
		}
	}

	abort(): Promise<void> {
		return this.uploader.abort()
	}
}

const encoder = new TextEncoder()

/** Bytes a parser may have read past the last row it gave back. */
const TAPE_READ_AHEAD = 8 * 1024 * 1024

/**
 * Cuts a file into chunks of `rows` rows, each its own upload. CSV and JSONL
 * chunks are the original bytes, cut at row boundaries — the CSV header (and
 * BOM) repeated at the head of each — so a row that would fail to import
 * still fails the same way in its chunk. A JSON chunk is an array of the
 * original elements. Memory holds one part per chunk being written.
 */
export async function splitFile(
	http: HttpClient,
	handler: FileFormatHandler,
	spec: Required<Pick<SplitSpec, 'rows' | 'target' | 'url'>> & SplitSpec,
	options: {
		maxRowBytes: number
		partSize: number
	},
): Promise<SplitResult> {
	const body = await openBody(http, spec.url, {
		...(spec.maxFileSize !== undefined && {
			maxFileSize: spec.maxFileSize,
		}),
		offset: 0,
	})
	const maxRowBytes = spec.source?.maxRowBytes ?? options.maxRowBytes
	const tape = new ByteTape(maxRowBytes + TAPE_READ_AHEAD)
	const chunks: SplitChunk[] = []
	const partSize = spec.targetOptions?.partSize ?? options.partSize
	const byBytes = handler.seekable
	let prefix: Uint8Array = new Uint8Array(0)
	let current: ChunkWriter | null = null
	let total = 0

	const openChunk = async (): Promise<ChunkWriter> => {
		const chunk = await ChunkWriter.open({
			handler,
			http,
			index: chunks.length,
			partSize,
			row_offset: total,
			spec,
			target: spec.target,
		})

		await chunk.append(byBytes ? prefix : encoder.encode('['), null)

		return chunk
	}

	const writeRow = async (
		chunk: ChunkWriter,
		row: ParsedRow,
	): Promise<void> => {
		if (byBytes) {
			await chunk.append(tape.take(row.end_offset ?? 0), row.row_number)

			return
		}

		await chunk.append(
			encoder.encode(
				`${chunk.rows === 0 ? '\n' : ',\n'}${JSON.stringify(row.source ?? null)}`,
			),
			row.row_number,
		)
	}

	try {
		for await (const event of handler.read({
			chunks: byBytes ? tape.record(body.chunks) : body.chunks,
			first_row_number: 1,
			head: null,
			offset: 0,
			options: {
				...(spec.source?.csv !== undefined && {
					csv: spec.source.csv,
				}),
				maxRowBytes,
			},
		})) {
			if (event.kind === 'head') {
				prefix = byBytes ? tape.take(event.head.data_offset) : prefix
				continue
			}

			current ??= await openChunk()
			await writeRow(current, event.row)
			total += 1

			if (current.rows >= spec.rows) {
				chunks.push(
					await current.close(
						byBytes ? new Uint8Array(0) : encoder.encode('\n]\n'),
					),
				)
				current = null
			}
		}

		if (current) {
			chunks.push(
				await current.close(byBytes ? tape.rest() : encoder.encode('\n]\n')),
			)
			current = null
		}
	} catch (error) {
		const open: ChunkWriter | null = current

		if (open) {
			return abortAndRethrow(error, () => open.abort())
		}

		throw error
	}

	return {
		chunks,
		total,
	}
}
