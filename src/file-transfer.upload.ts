import type { HttpClient } from '@turystack/nestjs-http'

import {
	MAX_PART_NUMBER,
	MAX_STALLS,
	MIN_PART_SIZE,
} from '@/file-transfer.constants.js'
import {
	FileExportStalledError,
	FileTooLargeError,
	FileTransferInvalidJobError,
	FileUploadEtagMissingError,
} from '@/file-transfer.errors.js'
import type { ObjectUploadPort, UploadState } from '@/file-transfer.types.js'

/** How a {@link PartUploader} is opened. */
export type PartUploaderInput = {
	content_type: string
	file_name?: string
	maxFileSize?: number
	partSize: number
	resume?: UploadState
}

/**
 * Bytes to a multipart upload, a part at a time: bytes are buffered until
 * `partSize`, and a part is only cut where the caller appended a whole row,
 * so every part but the last is at least 5 MiB and a part never splits a row.
 * Each part is PUT to a URL signed just before it, with the http client's
 * retry — the body is a buffer, so a retry resends the same bytes.
 */
export class PartUploader {
	/** One allocation of about a part, reused: rows are copied in, a part is a view of it. */
	private buffer: Uint8Array = new Uint8Array(0)
	private bufferLength = 0
	private bufferLastRow: number | null = null
	private bufferRows = 0
	/** Whether this invocation uploaded a part. */
	private uploaded = false
	private readonly state: UploadState

	private constructor(
		private readonly httpClient: HttpClient,
		private readonly objectUploadPort: ObjectUploadPort,
		state: UploadState,
		private readonly options: PartUploaderInput,
	) {
		this.state = {
			...state,
			parts: [
				...state.parts,
			],
		}
	}

	/** Opens the upload a previous invocation left, or creates one. */
	static async open(
		httpClient: HttpClient,
		objectUploadPort: ObjectUploadPort,
		input: PartUploaderInput,
	): Promise<PartUploader> {
		const partSizeIsInteger = Number.isInteger(input.partSize)

		if (!partSizeIsInteger || input.partSize < MIN_PART_SIZE) {
			throw new FileTransferInvalidJobError('part_size_invalid')
		}

		const maxFileSizeIsInteger = Number.isInteger(input.maxFileSize)

		if (
			input.maxFileSize !== undefined &&
			!(maxFileSizeIsInteger && input.maxFileSize > 0)
		) {
			throw new FileTransferInvalidJobError('max_file_size_invalid')
		}

		if (input.resume) {
			if (input.resume.completed) {
				throw new FileTransferInvalidJobError('upload_completed')
			}

			return new PartUploader(httpClient, objectUploadPort, input.resume, input)
		}

		const created = await objectUploadPort.create({
			content_type: input.content_type,
			...(input.file_name !== undefined && {
				file_name: input.file_name,
			}),
		})

		return new PartUploader(
			httpClient,
			objectUploadPort,
			{
				completed: false,
				key: created.key,
				last_row_number: 0,
				parts: [],
				rows_written: 0,
				size_bytes: 0,
				stalls: 0,
				upload_id: created.upload_id,
			},
			input,
		)
	}

	/** Bytes uploaded and buffered. */
	get bytes(): number {
		return this.state.size_bytes + this.bufferLength
	}

	/** Where the upload stands — only what reached the storage. */
	snapshot(): UploadState {
		return {
			...this.state,
			parts: [
				...this.state.parts,
			],
		}
	}

	/**
	 * Buffers `bytes`; `row_number` names the data row they hold (`null` for
	 * a header or a separator). Crossing `maxFileSize` fails before the bytes
	 * count; reaching `partSize` uploads a part.
	 */
	async append(bytes: Uint8Array, row_number: number | null): Promise<void> {
		const max = this.options.maxFileSize

		if (max !== undefined && this.bytes + bytes.byteLength > max) {
			throw new FileTooLargeError(max, this.bytes + bytes.byteLength)
		}

		if (bytes.byteLength > 0) {
			this.reserve(this.bufferLength + bytes.byteLength)
			this.buffer.set(bytes, this.bufferLength)
			this.bufferLength += bytes.byteLength
		}

		if (row_number !== null) {
			this.bufferRows += 1
			this.bufferLastRow = row_number
		}

		if (this.bufferLength >= this.options.partSize) {
			await this.flush()
		}
	}

	/**
	 * Stops for a later invocation, every row up to `through` handled. A
	 * buffer of 5 MiB or more goes up as a part; a smaller one cannot (S3
	 * refuses a small part that is not the last) and is dropped — its rows
	 * are written again from `last_row_number + 1`.
	 */
	async pause(through: number): Promise<UploadState> {
		if (this.bufferLength >= MIN_PART_SIZE) {
			await this.flush()
		}

		const dropped = this.bufferRows > 0

		if (!dropped) {
			this.state.last_row_number = Math.max(this.state.last_row_number, through)
		}

		this.state.stalls = dropped && !this.uploaded ? this.state.stalls + 1 : 0
		this.release()

		if (this.state.stalls >= MAX_STALLS) {
			throw new FileExportStalledError(this.state.stalls)
		}

		return this.snapshot()
	}

	/** Uploads what is left as the last part and completes the upload. */
	async close(tail: Uint8Array, through: number): Promise<UploadState> {
		await this.append(tail, null)

		if (this.bufferLength > 0 || this.state.parts.length === 0) {
			await this.flush()
		}

		const completed = await this.objectUploadPort.complete({
			key: this.state.key,
			parts: this.state.parts,
			upload_id: this.state.upload_id,
		})

		this.state.completed = true
		this.state.last_row_number = Math.max(this.state.last_row_number, through)

		if (completed.size_bytes !== undefined) {
			this.state.size_bytes = completed.size_bytes
		}

		return this.snapshot()
	}

	/** Drops the upload and its parts. */
	async abort(): Promise<void> {
		this.release()
		await this.objectUploadPort.abort({
			key: this.state.key,
			upload_id: this.state.upload_id,
		})
	}

	private async flush(): Promise<void> {
		const body = this.buffer.subarray(0, this.bufferLength)
		const part_number = this.state.parts.length + 1

		if (part_number > MAX_PART_NUMBER) {
			throw new FileTransferInvalidJobError('parts_exhausted')
		}
		const { url } = await this.objectUploadPort.signPart({
			key: this.state.key,
			part_number,
			upload_id: this.state.upload_id,
		})
		const response = await this.httpClient.put(url, {
			body,
		})
		const etag = response.headers.get('etag')

		if (!etag) {
			throw new FileUploadEtagMissingError(part_number)
		}

		this.state.parts.push({
			etag,
			part_number,
		})
		this.uploaded = true
		this.state.size_bytes += body.byteLength
		this.state.rows_written += this.bufferRows

		if (this.bufferLastRow !== null) {
			this.state.last_row_number = this.bufferLastRow
		}

		this.bufferLength = 0
		this.bufferRows = 0
		this.bufferLastRow = null
	}

	/** Grows the buffer to hold `size` bytes, keeping what it holds. */
	private reserve(size: number): void {
		if (size <= this.buffer.byteLength) {
			return
		}

		const grown = new Uint8Array(
			Math.max(
				size,
				this.options.partSize + 64 * 1024,
				this.buffer.byteLength * 2,
			),
		)

		grown.set(this.buffer.subarray(0, this.bufferLength))
		this.buffer = grown
	}

	/** Drops what is buffered and the buffer itself. */
	private release(): void {
		this.buffer = new Uint8Array(0)
		this.bufferLength = 0
		this.bufferRows = 0
		this.bufferLastRow = null
	}
}
