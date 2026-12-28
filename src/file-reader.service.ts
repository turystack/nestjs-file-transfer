import { Inject, Injectable } from '@nestjs/common'
import { type HttpClient, InjectHttpClient } from '@turystack/nestjs-http'

import {
	FILE_TRANSFER_HTTP_CLIENT,
	FILE_TRANSFER_OPTIONS,
} from '@/file-transfer.constants.js'
import { FileTransferInvalidJobError } from '@/file-transfer.errors.js'
import { handlerFor, type ResolvedOptions } from '@/file-transfer.options.js'
import { openBody } from '@/file-transfer.source.js'
import type {
	FileFormatHandler,
	FileHead,
	FileMetadata,
	FormatEvent,
	ParsedRow,
	ReaderOptions,
} from '@/file-transfer.types.js'

/** Where a read starts, decided from the resume position and the format. */
type Start = {
	/** Absolute byte offset the GET starts at. */
	offset: number
	/** Rows before this one are read and skipped. */
	row_number: number
	/** Number of the first row at `offset`. */
	first_row_number: number
}

function startOf(handler: FileFormatHandler, options: ReaderOptions): Start {
	const resume = options.resume

	if (!resume) {
		return {
			first_row_number: 1,
			offset: 0,
			row_number: 1,
		}
	}

	const { byte_offset, row_number } = resume

	const rowNumberIsInteger = Number.isInteger(row_number)
	const byteOffsetIsInteger = Number.isInteger(byte_offset)

	if (
		!rowNumberIsInteger ||
		row_number < 1 ||
		(byte_offset !== undefined && !(byteOffsetIsInteger && byte_offset >= 0))
	) {
		throw new FileTransferInvalidJobError('resume_invalid')
	}

	if (byte_offset === undefined || byte_offset === 0 || row_number === 1) {
		return {
			first_row_number: 1,
			offset: 0,
			row_number,
		}
	}

	if (!handler.seekable) {
		throw new FileTransferInvalidJobError('format_unseekable')
	}

	return {
		first_row_number: row_number,
		offset: byte_offset,
		row_number,
	}
}

/**
 * One file being read. `stream()` yields its rows, from the resume position
 * on, in constant memory; `metadata()` describes the file once its head was
 * read.
 */
export class FileReader {
	private known: FileMetadata | null = null
	private read = 0

	constructor(
		private readonly httpClient: HttpClient,
		private readonly url: string,
		private readonly fileFormatHandler: FileFormatHandler,
		private readonly options: ReaderOptions,
		private readonly maxRowBytes: number,
	) {}

	/** Bytes received from the source so far, the parser's read-ahead included. */
	bytesRead(): number {
		return this.read
	}

	/** The file's head, encoding and size; `null` until `stream()` reached the first row. */
	metadata(): FileMetadata | null {
		return this.known
	}

	/**
	 * Rows from `resume.row_number` on. With a `byte_offset` the GET starts
	 * there (`Range`); the CSV header is read first by a separate GET that
	 * stops right after it.
	 */
	async *stream(): AsyncGenerator<ParsedRow> {
		const start = startOf(this.fileFormatHandler, this.options)
		const head =
			start.offset > 0 && this.fileFormatHandler.requiresHead
				? await this.readHead()
				: null

		for await (const event of this.events(start, head, true)) {
			if (event.kind === 'row' && event.row.row_number >= start.row_number) {
				yield event.row
			}
		}
	}

	/** The format's events, the head recorded as metadata; `main` counts the bytes. */
	private async *events(
		start: Start,
		head: FileHead | null,
		main: boolean,
	): AsyncGenerator<FormatEvent> {
		const body = await openBody(this.httpClient, this.url, {
			...(this.options.maxFileSize !== undefined && {
				maxFileSize: this.options.maxFileSize,
			}),
			offset: start.offset,
		})

		for await (const event of this.fileFormatHandler.read({
			chunks: main ? this.counted(body.chunks) : body.chunks,
			first_row_number: start.first_row_number,
			head,
			offset: start.offset,
			options: {
				...(this.options.csv !== undefined && {
					csv: this.options.csv,
				}),
				maxRowBytes: this.options.maxRowBytes ?? this.maxRowBytes,
			},
		})) {
			if (event.kind === 'head') {
				this.known = {
					...event.head,
					format: this.fileFormatHandler.format,
					...(body.size_bytes !== undefined && {
						size_bytes: body.size_bytes,
					}),
					status: body.status,
				}
			}

			yield event
		}
	}

	/** Counts the bytes of the main read as they arrive. */
	private async *counted(
		chunks: AsyncIterable<Uint8Array>,
	): AsyncGenerator<Uint8Array> {
		for await (const chunk of chunks) {
			this.read += chunk.byteLength
			yield chunk
		}
	}

	/** Reads the file's head from its start and stops right after it. */
	private async readHead(): Promise<FileHead> {
		for await (const event of this.events(
			{
				first_row_number: 1,
				offset: 0,
				row_number: 1,
			},
			null,
			false,
		)) {
			if (event.kind === 'head') {
				return event.head
			}
		}

		throw new FileTransferInvalidJobError('resume_invalid')
	}
}

/** Reads files from URLs — a presigned GET, a partner's link — row by row. */
@Injectable()
export class FileReaderService {
	constructor(
		@InjectHttpClient(FILE_TRANSFER_HTTP_CLIENT)
		private readonly httpClient: HttpClient,
		@Inject(FILE_TRANSFER_OPTIONS)
		private readonly options: ResolvedOptions,
	) {}

	/** A reader for `url`; nothing is fetched until `stream()` is iterated. */
	open(url: string, options: ReaderOptions): FileReader {
		return new FileReader(
			this.httpClient,
			url,
			handlerFor(this.options, options.format),
			options,
			this.options.maxRowBytes,
		)
	}
}
