import { Inject, Injectable } from '@nestjs/common'
import { type HttpClient, InjectHttpClient } from '@turystack/nestjs-http'

import {
	FILE_TRANSFER_HTTP_CLIENT,
	FILE_TRANSFER_OPTIONS,
} from '@/file-transfer.constants.js'
import { abortAndRethrow } from '@/file-transfer.errors.js'
import { handlerFor, type ResolvedOptions } from '@/file-transfer.options.js'
import type {
	ExportRow,
	ObjectUploadPort,
	RowEncoder,
	UploadState,
	WriterOptions,
} from '@/file-transfer.types.js'
import { PartUploader } from '@/file-transfer.upload.js'

/** One row to write: its source row number and its cells. */
export type WriterRow = {
	row_number: number
	values: ExportRow
}

/**
 * An open file being written to a multipart upload. `write` encodes rows and
 * uploads a part each time the buffer reaches the part size; `pause` keeps
 * the upload open for the next invocation; `close` completes it; `abort`
 * drops it.
 */
export class FileWriter {
	private first: boolean

	constructor(
		private readonly encoder: RowEncoder,
		private readonly uploader: PartUploader,
	) {
		this.first = uploader.snapshot().rows_written === 0
	}

	/** Bytes uploaded and buffered so far. */
	get bytes(): number {
		return this.uploader.bytes
	}

	/** Where the upload stands — what the job keeps. */
	state(): UploadState {
		return this.uploader.snapshot()
	}

	async write(rows: readonly WriterRow[]): Promise<void> {
		for (const row of rows) {
			await this.uploader.append(
				this.encoder.row(row.values, this.first),
				row.row_number,
			)
			this.first = false
		}
	}

	/** Keeps the upload open; every row up to `through` was handled. */
	pause(through: number): Promise<UploadState> {
		return this.uploader.pause(through)
	}

	/** Completes the upload; every row up to `through` was handled. */
	close(through: number): Promise<UploadState> {
		return this.uploader.close(this.encoder.end(), through)
	}

	abort(): Promise<void> {
		return this.uploader.abort()
	}
}

/**
 * Writes rows as a file to a multipart upload, through the port the app
 * binds to its storage. Memory holds one part (8 MiB by default), whatever
 * the file's size.
 */
@Injectable()
export class FileWriterService {
	constructor(
		@InjectHttpClient(FILE_TRANSFER_HTTP_CLIENT)
		private readonly httpClient: HttpClient,
		@Inject(FILE_TRANSFER_OPTIONS)
		private readonly options: ResolvedOptions,
	) {}

	/**
	 * Opens a writer: creates the upload, or reopens `options.resume`. A new
	 * file starts with the format's head (CSV: BOM and header; JSON: `[`).
	 */
	async open(
		target: ObjectUploadPort,
		options: WriterOptions,
	): Promise<FileWriter> {
		const handler = handlerFor(this.options, options.format)
		const encoder = handler.encoder({
			...(options.columns !== undefined && {
				columns: options.columns,
			}),
			...(options.csv !== undefined && {
				csv: options.csv,
			}),
		})
		const uploader = await PartUploader.open(this.httpClient, target, {
			content_type: handler.contentType,
			...(options.file_name !== undefined && {
				file_name: options.file_name,
			}),
			...(options.maxFileSize !== undefined && {
				maxFileSize: options.maxFileSize,
			}),
			partSize: options.partSize ?? this.options.partSize,
			...(options.resume !== undefined && {
				resume: options.resume,
			}),
		})

		const written = uploader.snapshot()

		if (written.size_bytes === 0) {
			try {
				await uploader.append(encoder.start(), null)
			} catch (error) {
				return abortAndRethrow(error, () => uploader.abort())
			}
		}

		return new FileWriter(encoder, uploader)
	}
}
