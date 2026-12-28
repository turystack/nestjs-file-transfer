import type {
	CsvReadOptions,
	DataSink,
	DataSource,
	DataTransferFormat,
	ExportRow,
	ObjectUploadPort,
	Progress,
	ResumePosition,
	RowTransform,
	SourceValues,
	TrailSink,
	UploadState,
	WriterOptions,
} from '@/file-transfer.types.js'

/** Where an import or a split reads from. */
export type UrlSourceOptions = {
	csv?: CsvReadOptions
	format: DataTransferFormat
	/** A row above this size is not held in memory (module default 1 MiB). */
	maxRowBytes?: number
}

/** Where an export writes to. */
export type UploadTargetOptions = Omit<WriterOptions, 'maxFileSize' | 'resume'>

/** Where a split writes each chunk. */
export type SplitTargetOptions = {
	/** The chunk's file name, from its index (0 = first). */
	file_name?: (index: number) => string
	/** Bytes per uploaded part, at least 5 MiB. */
	partSize?: number
}

/** Called after every batch. */
export type ProgressListener = (progress: Progress) => Promise<void> | void

/** What an import job was configured with. */
export type ImportSpec = {
	batchSize?: number
	columns?: Readonly<Record<string, string>>
	deadline?: number
	maxFileSize?: number
	progress?: ProgressListener
	resume?: ResumePosition
	rowOffset?: number
	sink?: DataSink<unknown>
	source?: UrlSourceOptions
	trail?: TrailSink<unknown>
	transform?: RowTransform<SourceValues, unknown>
	url?: string
}

/** What an export job was configured with. */
export type ExportSpec = {
	batchSize?: number
	deadline?: number
	maxFileSize?: number
	progress?: ProgressListener
	resume?: UploadState
	source?: DataSource<unknown>
	target?: ObjectUploadPort
	targetOptions?: UploadTargetOptions
	trail?: TrailSink<unknown>
	transform?: RowTransform<unknown, ExportRow>
}

/** What a split job was configured with. */
export type SplitSpec = {
	maxFileSize?: number
	rows?: number
	source?: UrlSourceOptions
	target?: ObjectUploadPort
	targetOptions?: SplitTargetOptions
	url?: string
}

const importSpecs = new WeakMap<object, ImportSpec>()
const exportSpecs = new WeakMap<object, ExportSpec>()
const splitSpecs = new WeakMap<object, SplitSpec>()

const instantOf = (at: Date | number): number =>
	at instanceof Date ? at.getTime() : at

/**
 * An import, configured step by step inside `fileTransfer.import(job => …)`.
 * `T` is the transformed row, fixed by `transform` and required of `to` and
 * `trail`.
 */
export class ImportJob<T = unknown> {
	constructor() {
		importSpecs.set(this, {})
	}

	private get spec(): ImportSpec {
		return importSpecs.get(this) as ImportSpec
	}

	/** The file: a presigned GET or any https link. */
	fromUrl(url: string, options: UrlSourceOptions): this {
		this.spec.url = url
		this.spec.source = options

		return this
	}

	/** Column → file header (`{ name: 'nome' }`); rows reach the transform by column. */
	columns(mapping: Readonly<Record<string, string>>): this {
		this.spec.columns = mapping

		return this
	}

	/** Turns each row into a `RowResult` — `rowFromSchema(schema, map)`. */
	transform<U>(transform: RowTransform<SourceValues, U>): ImportJob<U> {
		this.spec.transform = transform

		return this as unknown as ImportJob<U>
	}

	/** Where the `succeeded` rows are applied, a batch at a time. */
	to(sink: DataSink<T>): this {
		this.spec.sink = sink as DataSink<unknown>

		return this
	}

	/** Where every row's record goes, a batch at a time. Required. */
	trail(sink: TrailSink<T>): this {
		this.spec.trail = sink as TrailSink<unknown>

		return this
	}

	/**
	 * Continues a previous invocation: the row number (`resume_from`) and,
	 * for CSV/JSONL, its byte offset (`resume_offset`). `undefined` starts
	 * from the first row.
	 */
	resumeFrom(position: ResumePosition | number | undefined): this {
		if (position === undefined) {
			delete this.spec.resume
		} else {
			this.spec.resume =
				typeof position === 'number'
					? {
							row_number: position,
						}
					: position
		}

		return this
	}

	/** Stops between batches once this instant has passed. */
	deadline(at: Date | number): this {
		this.spec.deadline = instantOf(at)

		return this
	}

	batchSize(size: number): this {
		this.spec.batchSize = size

		return this
	}

	/** Fails the read with `FileTooLargeError` above this many bytes. */
	maxFileSize(bytes: number): this {
		this.spec.maxFileSize = bytes

		return this
	}

	/** Rows before this file in the original one — a split chunk's `row_offset`. */
	rowOffset(rows: number): this {
		this.spec.rowOffset = rows

		return this
	}

	onProgress(listener: ProgressListener): this {
		this.spec.progress = listener

		return this
	}
}

/**
 * An export, configured step by step inside `fileTransfer.export(job => …)`.
 * `S` is the source item, `T` the row written.
 */
export class ExportJob<S = unknown, T extends ExportRow = ExportRow> {
	constructor() {
		exportSpecs.set(this, {})
	}

	private get spec(): ExportSpec {
		return exportSpecs.get(this) as ExportSpec
	}

	/** The rows to export, in a stable order. */
	from<S2>(source: DataSource<S2>): ExportJob<S2, T> {
		this.spec.source = source as DataSource<unknown>

		return this as unknown as ExportJob<S2, T>
	}

	/** Turns each item into the row written — or a `failed` row, left out of the file. */
	transform<U extends ExportRow>(
		transform: RowTransform<S, U>,
	): ExportJob<S, U> {
		this.spec.transform = transform as RowTransform<unknown, ExportRow>

		return this as unknown as ExportJob<S, U>
	}

	/** The multipart upload the file goes to, and how it is written. */
	toUpload(target: ObjectUploadPort, options: UploadTargetOptions): this {
		this.spec.target = target
		this.spec.targetOptions = options

		return this
	}

	/** Continues the upload a previous invocation returned. `undefined` starts a new one. */
	resumeFrom(upload: UploadState | undefined): this {
		if (upload === undefined) {
			delete this.spec.resume
		} else {
			this.spec.resume = upload
		}

		return this
	}

	/** Fails the export with `FileTooLargeError` once the file passes this many bytes. */
	maxFileSize(bytes: number): this {
		this.spec.maxFileSize = bytes

		return this
	}

	/** Where every row's record goes, a batch at a time. Required. */
	trail(sink: TrailSink<T>): this {
		this.spec.trail = sink as TrailSink<unknown>

		return this
	}

	/** Stops between batches once this instant has passed. */
	deadline(at: Date | number): this {
		this.spec.deadline = instantOf(at)

		return this
	}

	batchSize(size: number): this {
		this.spec.batchSize = size

		return this
	}

	onProgress(listener: ProgressListener): this {
		this.spec.progress = listener

		return this
	}
}

/** A split, configured inside `fileTransfer.split(job => …)`. */
export class SplitJob {
	constructor() {
		splitSpecs.set(this, {})
	}

	private get spec(): SplitSpec {
		return splitSpecs.get(this) as SplitSpec
	}

	fromUrl(url: string, options: UrlSourceOptions): this {
		this.spec.url = url
		this.spec.source = options

		return this
	}

	/** Rows per chunk. */
	rows(count: number): this {
		this.spec.rows = count

		return this
	}

	/** Where each chunk goes: one multipart upload per chunk. */
	toUpload(target: ObjectUploadPort, options: SplitTargetOptions = {}): this {
		this.spec.target = target
		this.spec.targetOptions = options

		return this
	}

	/** Fails the read with `FileTooLargeError` above this many bytes. */
	maxFileSize(bytes: number): this {
		this.spec.maxFileSize = bytes

		return this
	}
}

export function importSpecOf(job: ImportJob<unknown>): ImportSpec {
	return importSpecs.get(job) as ImportSpec
}

export function exportSpecOf(job: ExportJob<unknown, ExportRow>): ExportSpec {
	return exportSpecs.get(job) as ExportSpec
}

export function splitSpecOf(job: SplitJob): SplitSpec {
	return splitSpecs.get(job) as SplitSpec
}
