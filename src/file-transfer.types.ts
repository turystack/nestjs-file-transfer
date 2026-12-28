import type { HttpClientOptions } from '@turystack/nestjs-http'
import { z } from 'zod'

/*
 * The contract react-ui, this lib and the Data Transfer model share, in the
 * model's spelling (snake_case). The closed sets and the shapes are Zod
 * schemas, the types inferred from them; the generic record is a type over
 * the resource's row.
 */

export const dataTransferFormatSchema = z.enum([
	'csv',
	'json',
	'jsonl',
])
/** `csv` · `json` · `jsonl` — XLSX is not a format. */
export type DataTransferFormat = z.infer<typeof dataTransferFormatSchema>

export const dataTransferJobStatusSchema = z.enum([
	'queued',
	'running',
	'succeeded',
	'failed',
])
export type DataTransferJobStatus = z.infer<typeof dataTransferJobStatusSchema>

export const dataTransferRecordStatusSchema = z.enum([
	'pending',
	'succeeded',
	'failed',
])
export type DataTransferRecordStatus = z.infer<
	typeof dataTransferRecordStatusSchema
>

export const dataTransferFailureCodeSchema = z.enum([
	'file_too_large',
	'processing_error',
])
/** Why a whole job failed; a row's reasons are its `errors`. */
export type DataTransferFailureCode = z.infer<
	typeof dataTransferFailureCodeSchema
>

export const dataTransferRowErrorSchema = z.object({
	code: z.string().min(1),
	column: z.string().nullable(),
})
/** `column: null` is the whole row. A code, never a message: the frontend translates it. */
export type DataTransferRowError = z.infer<typeof dataTransferRowErrorSchema>

export const dataTransferCellSchema = z.union([
	z.string(),
	z.number(),
	z.boolean(),
	z.null(),
])
/** One value of `row_values`. */
export type DataTransferCell = z.infer<typeof dataTransferCellSchema>

export const dataTransferPreviewSchema = z.object({
	delimiter: z.string().optional(),
	encoding: z.string(),
	headers: z.array(z.string()),
	rows: z.array(z.record(z.string(), z.string())),
})
/** What the browser reads from the first 64 KB; the lib never builds one. */
export type DataTransferPreview = z.infer<typeof dataTransferPreviewSchema>

/** One row of an import or an export, as the trail stores it. */
export type DataTransferRecord<T> = {
	/** Errors of a `failed` row; `[]` otherwise. */
	errors: DataTransferRowError[]
	/** 1 = the first row under the header. */
	row_number: number
	/** Import: the row as received, by column. Export: the row as written. */
	row_values: Partial<Record<keyof T & string, DataTransferCell>>
	status: DataTransferRecordStatus
}

/** A row once transformed: never `pending`. `data` lives only in the lib. */
export type RowResult<T> = Omit<DataTransferRecord<T>, 'status'> &
	(
		| {
				data: T
				status: 'succeeded'
		  }
		| {
				data: null
				status: 'failed'
		  }
	)

/** A `succeeded` {@link RowResult} — what a {@link DataSink} receives. */
export type RowSucceeded<T> = Extract<
	RowResult<T>,
	{
		status: 'succeeded'
	}
>

/** The values of a row read from a file, by column (or by header, without `columns`). */
export type SourceValues = Readonly<Record<string, unknown>>

/** The row values recorded for a row: cells only. */
export type RowValues = Readonly<Record<string, DataTransferCell>>

/** A row an export writes: cells by column. */
export type ExportRow = Readonly<Record<string, DataTransferCell>>

/** What a transform knows about the row it is given. */
export type TransformContext = {
	readonly row_number: number
	/** Import: the row as read. Export: the source item's top-level cells. */
	readonly row_values: RowValues
}

/** Turns one row into a {@link RowResult}: `rowFromSchema`, `rowSucceeded`, `rowFailed`. */
export type RowTransform<I, T> = (
	input: I,
	context: TransformContext,
) => RowResult<T> | Promise<RowResult<T>>

/** A row the destination refused: it becomes `failed` with these errors. */
export type RowRejection = {
	errors: [
		DataTransferRowError,
		...DataTransferRowError[],
	]
	row_number: number
}

/**
 * Where an import's `succeeded` rows go — the resource's port. It returns the
 * rows it refused (`contact_email_taken`), `[]` when it applied them all.
 * Called once per batch; it must be idempotent per row, because a batch cut
 * by a crash is applied again.
 */
export interface DataSink<T> {
	write(rows: readonly RowSucceeded<T>[]): Promise<readonly RowRejection[]>
}

/**
 * Where every {@link RowResult} goes — `data_transfer_record`, bound to the
 * job by the app. Called once per batch, import and export alike, with every
 * row of the batch; it upserts on `(data_transfer_job_id, row_number)`.
 */
export interface TrailSink<T> {
	write(records: readonly RowResult<T>[]): Promise<void>
}

/** The rows an export reads, over the resource's port, in a stable order. */
export interface DataSource<S> {
	/** Rows to export, if cheap to count — reported in {@link Progress}. */
	count?(): Promise<number>
	/**
	 * The rows from `resume_from` on (1 = the first), always in the same
	 * order: a resumed export asks for the row after the last one uploaded.
	 */
	stream(input: { resume_from: number }): AsyncIterable<S>
}

/** One uploaded part, as the multipart completion needs it. */
export type UploadedPart = {
	/** The part's `ETag` header, kept as sent, quotes included. */
	etag: string
	part_number: number
}

/**
 * The multipart upload behind an export, bound by the app to its storage
 * (`nestjs-storage`'s four multipart methods). The lib never sees a bucket.
 */
export interface ObjectUploadPort {
	abort(input: { key: string; upload_id: string }): Promise<void>
	complete(input: {
		key: string
		parts: readonly UploadedPart[]
		upload_id: string
	}): Promise<{
		size_bytes?: number
	}>
	create(input: { content_type: string; file_name?: string }): Promise<{
		key: string
		upload_id: string
	}>
	signPart(input: {
		key: string
		part_number: number
		upload_id: string
	}): Promise<{
		url: string
	}>
}

/**
 * Where an export's upload stands — the job keeps it between invocations.
 * Only what reached the storage counts: rows still buffered when an
 * invocation stopped are written again by the next one.
 */
export type UploadState = {
	completed: boolean
	key: string
	/** The source row number of the last row whose bytes were uploaded. */
	last_row_number: number
	parts: UploadedPart[]
	/** Data rows inside the uploaded parts. */
	rows_written: number
	/** Bytes inside the uploaded parts. */
	size_bytes: number
	/** Invocations in a row that stopped without uploading a part (3 fails the export). */
	stalls: number
	upload_id: string
}

/** Where an import resumes: a row number, and the byte offset of that row. */
export type ResumePosition = {
	/** CSV/JSONL: `resume_offset` from the last result. Without it, the file is read from the start. */
	byte_offset?: number
	/** The next row to process (`resume_from`). */
	row_number: number
}

/** What one invocation of an import did. Counters cover this invocation only. */
export type ImportResult = {
	/** `false` = stopped at the deadline; resume from `resume_from`. */
	completed: boolean
	failed: number
	/** The next row number to process, when `completed` is `false`. */
	resume_from?: number
	/** CSV/JSONL: the byte offset of `resume_from`, when `completed` is `false`. */
	resume_offset?: number
	succeeded: number
	total: number
}

/** What one invocation of an export did. Counters cover this invocation only. */
export type ExportResult = Omit<ImportResult, 'resume_offset'> & {
	/** Keep it on the job; pass it to `resumeFrom` on the next invocation. */
	upload: UploadState
}

/** Reported after every batch. */
export type Progress = {
	/** Import: bytes read so far. Export: bytes uploaded or buffered so far. */
	bytes: number
	direction: 'export' | 'import'
	failed: number
	processed: number
	/** The last row number processed. */
	row_number: number
	succeeded: number
	/** Export: `DataSource.count()`, when the source offers it. */
	total?: number
}

/** The encodings the reader detects. */
export type FileEncoding = 'utf-16le' | 'utf-8' | 'windows-1252'

/** Reading a CSV. Leave both out: the worker detects them from the bytes. */
export type CsvReadOptions = {
	/** One character. Pass it only when you fixed the format, never the browser's guess. */
	delimiter?: string
	encoding?: FileEncoding
}

/** How a file is read. */
export type ReaderOptions = {
	csv?: CsvReadOptions
	format: DataTransferFormat
	/** Above this size the read fails with `FileTooLargeError`. */
	maxFileSize?: number
	/** A row above this size is not held in memory (module default 1 MiB). */
	maxRowBytes?: number
	/** Where to resume; row numbers before it are read and skipped. */
	resume?: ResumePosition
}

/** Writing a CSV. */
export type CsvWriteOptions = {
	/** A UTF-8 BOM first, so Excel reads the accents. Default `true`. */
	bom?: boolean
	/** Default `,`. */
	delimiter?: string
	/** Prefix `'` to a value starting with `=`, `+`, `-`, `@`, tab or CR. Default `true`. */
	escapeFormulas?: boolean
}

/** How a file is written. */
export type WriterOptions = {
	/** The columns, in order: the CSV header. Required for CSV. */
	columns?: readonly string[]
	csv?: CsvWriteOptions
	file_name?: string
	format: DataTransferFormat
	/** Above this size the write fails with `FileTooLargeError`. */
	maxFileSize?: number
	/** Bytes per part, at least 5 MiB (module default 8 MiB). */
	partSize?: number
	/** The upload a previous invocation left open. */
	resume?: UploadState
}

/** The head of a file: what the reader decided before the first row. */
export type FileHead = {
	bom: boolean
	/** Byte offset of the first row (after the BOM and the header). */
	data_offset: number
	delimiter?: string
	encoding: FileEncoding
	/**
	 * `false` when the first 64 KB were plain ASCII: UTF-8 is assumed until
	 * a byte says otherwise, and a CSV switches to Windows-1252 then.
	 */
	encoding_settled: boolean
	headers?: string[]
}

/** What a reader knows about the file, once it has read its head. */
export type FileMetadata = FileHead & {
	format: DataTransferFormat
	/** The file's size, when the source stated it. */
	size_bytes?: number
	/** `206` when a range was honoured, `200` otherwise. */
	status: number
}

/** One row read from a file, before the transform. */
export type ParsedRow = {
	/** The byte offset right after this row, `null` for a format read from the start only. */
	end_offset: number | null
	/** A row the format could not read (`invalid_json`, `column_count_mismatch`). */
	errors: DataTransferRowError[]
	row_number: number
	/** JSON: the element as parsed, object or not — what a split writes back. */
	source?: unknown
	values: Record<string, unknown>
}

/** What a format handler emits: the head, then the rows. */
export type FormatEvent =
	| {
			head: FileHead
			kind: 'head'
	  }
	| {
			kind: 'row'
			row: ParsedRow
	  }

/** What a format handler is given to read. */
export type FormatReadInput = {
	/** The bytes, from `offset` on. */
	chunks: AsyncIterable<Uint8Array>
	/** Number of the first row in `chunks`. */
	first_row_number: number
	/** Known head when resuming mid-file; `null` reads it from the bytes (`offset` is then 0). */
	head: FileHead | null
	/** Absolute byte offset of the first byte of `chunks`. */
	offset: number
	options: {
		csv?: CsvReadOptions
		maxRowBytes: number
	}
}

/** Turns rows into bytes. */
export interface RowEncoder {
	/** What closes the file — `]` for JSON. */
	end(): Uint8Array
	/** One row; `first` says no row precedes it in the file. */
	row(values: ExportRow, first: boolean): Uint8Array
	/** What opens the file — BOM and header for CSV, `[` for JSON. */
	start(): Uint8Array
}

/** What a format handler is given to write. */
export type FormatEncoderInput = {
	columns?: readonly string[]
	csv?: CsvWriteOptions
}

/**
 * One file format: how it is read and written. The handlers live on the
 * subpaths (`/csv`, `/jsonl`, `/json`), each pulling only its own parser.
 */
export interface FileFormatHandler {
	readonly contentType: string
	encoder(input: FormatEncoderInput): RowEncoder
	readonly extension: string
	readonly format: DataTransferFormat
	read(input: FormatReadInput): AsyncIterable<FormatEvent>
	/** Resuming mid-file needs the head (CSV: the header) read first. */
	readonly requiresHead: boolean
	/** Can resume by byte range; otherwise it re-reads and skips. */
	readonly seekable: boolean
}

/** `FileTransferModule.register` options. */
export type FileTransferModuleOptions = {
	/** Rows per batch (default 500). A job's `batchSize` wins. */
	batchSize?: number
	/** The handlers this app reads and writes: `[csvFormat(), jsonlFormat(), jsonFormat()]`. */
	formats: readonly FileFormatHandler[]
	/** The lib's http client, over its defaults (absolute https URLs, retry on GET and PUT). */
	http?: HttpClientOptions
	/** Ceiling of one row held in memory (default 1 MiB). */
	maxRowBytes?: number
	/** Bytes per uploaded part (default 8 MiB, at least 5 MiB). */
	partSize?: number
}
