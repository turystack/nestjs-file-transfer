import { Inject, Injectable } from '@nestjs/common'
import { type HttpClient, InjectHttpClient } from '@turystack/nestjs-http'

import { type FileReader, FileReaderService } from '@/file-reader.service.js'
import {
	FILE_TRANSFER_HTTP_CLIENT,
	FILE_TRANSFER_OPTIONS,
} from '@/file-transfer.constants.js'
import {
	abortAndRethrow,
	FileTransferInvalidJobError,
	isTerminalFailure,
} from '@/file-transfer.errors.js'
import { defuseFormula } from '@/file-transfer.formula.js'
import {
	ExportJob,
	type ExportSpec,
	exportSpecOf,
	ImportJob,
	type ImportSpec,
	importSpecOf,
	SplitJob,
	splitSpecOf,
} from '@/file-transfer.jobs.js'
import { handlerFor, type ResolvedOptions } from '@/file-transfer.options.js'
import { rowFailed, toRowValues } from '@/file-transfer.rows.js'
import { type SplitResult, splitFile } from '@/file-transfer.split.js'
import type {
	DataTransferCell,
	DataTransferRowError,
	ExportResult,
	ExportRow,
	ImportResult,
	ParsedRow,
	ResumePosition,
	RowResult,
	SourceValues,
	TransformContext,
} from '@/file-transfer.types.js'
import { FileWriterService } from '@/file-writer.service.js'

/** Counters of one invocation. */
type Tally = {
	failed: number
	succeeded: number
	total: number
}

const isPositiveInteger = (value: number): boolean => {
	const isInteger = Number.isInteger(value)

	return isInteger && value > 0
}

/** Whether the job's deadline, when it has one, has passed. */
function isPastDeadline(deadline: number | undefined): boolean {
	if (deadline === undefined) {
		return false
	}

	const now = Date.now()

	return now >= deadline
}

/** A non-empty error list, as `rowFailed` takes it. */
function nonEmpty(errors: readonly DataTransferRowError[]): [
	DataTransferRowError,
	...DataTransferRowError[],
] {
	const [first, ...rest] = errors

	if (!first) {
		throw new FileTransferInvalidJobError('errors_empty')
	}

	return [
		first,
		...rest,
	]
}

/** Values by column, read through the job's `columns` (column → file header). */
function byColumn(
	values: Record<string, unknown>,
	columns: Readonly<Record<string, string>> | undefined,
): SourceValues {
	if (!columns) {
		return values
	}

	const mapped: Record<string, unknown> = {}

	for (const [column, header] of Object.entries(columns)) {
		const present = Object.hasOwn(values, header)

		if (present) {
			mapped[column] = values[header]
		}
	}

	return mapped
}

/** A parse error's column, renamed from the file header to the job's column. */
function errorsByColumn(
	errors: readonly DataTransferRowError[],
	columns: Readonly<Record<string, string>> | undefined,
): DataTransferRowError[] {
	if (!columns) {
		return [
			...errors,
		]
	}

	const columnOf = new Map(
		Object.entries(columns).map(([column, header]) => [
			header,
			column,
		]),
	)

	return errors.map((error) => ({
		code: error.code,
		column:
			error.column === null
				? null
				: (columnOf.get(error.column) ?? error.column),
	}))
}

/** The cells actually written for a row: its CSV columns (formulas defused), or all of it. */
function writtenCells(
	data: ExportRow,
	columns: readonly string[] | undefined,
	defuse: boolean,
): Record<string, DataTransferCell> {
	const cells: Record<string, DataTransferCell> = {}

	for (const column of columns ?? Object.keys(data)) {
		const value = data[column] ?? null

		cells[column] = defuse ? defuseFormula(value) : value
	}

	return cells
}

/**
 * The loop of a bulk import or export: reads, transforms, applies or writes,
 * and records every row, a batch at a time; stops between batches at the
 * deadline and says where to resume. It knows URLs and ports, never S3.
 */
@Injectable()
export class FileTransferService {
	constructor(
		@InjectHttpClient(FILE_TRANSFER_HTTP_CLIENT)
		private readonly httpClient: HttpClient,
		@Inject(FILE_TRANSFER_OPTIONS)
		private readonly options: ResolvedOptions,
		@Inject(FileReaderService)
		private readonly fileReaderService: FileReaderService,
		@Inject(FileWriterService)
		private readonly fileWriterService: FileWriterService,
	) {}

	/**
	 * Reads the file at the job's URL and records every row: parse failures
	 * and transform failures as `failed`, the rest applied through the sink,
	 * which may still refuse some. Each batch goes to the sink, then to the
	 * trail. Past the deadline it stops after the batch in hand and returns
	 * `completed: false` with `resume_from` (and `resume_offset`).
	 */
	async import(configure: (job: ImportJob) => void): Promise<ImportResult> {
		const job = new ImportJob()

		configure(job)

		const spec = importSpecOf(job)
		const batchSize = this.batchSizeOf(spec.batchSize)
		const rowOffset = spec.rowOffset ?? 0

		if (!spec.url || !spec.source) {
			throw new FileTransferInvalidJobError('source_missing')
		}

		if (!spec.transform) {
			throw new FileTransferInvalidJobError('transform_missing')
		}

		if (!spec.sink) {
			throw new FileTransferInvalidJobError('sink_missing')
		}

		if (!spec.trail) {
			throw new FileTransferInvalidJobError('trail_missing')
		}

		const rowOffsetIsInteger = Number.isInteger(rowOffset)

		if (!(rowOffsetIsInteger && rowOffset >= 0)) {
			throw new FileTransferInvalidJobError('resume_invalid')
		}

		const resume = this.localResume(spec.resume, rowOffset)
		const reader = this.fileReaderService.open(spec.url, {
			...spec.source,
			...(spec.maxFileSize !== undefined && {
				maxFileSize: spec.maxFileSize,
			}),
			...(resume !== undefined && {
				resume,
			}),
		})
		const tally: Tally = {
			failed: 0,
			succeeded: 0,
			total: 0,
		}
		let batch: ParsedRow[] = []
		let last: ParsedRow | null = null
		let stopped = false
		const rows = reader.stream()

		try {
			for (;;) {
				const next = await this.nextRow(
					rows,
					async () => {
						await this.importBatch(spec, batch, rowOffset, tally, reader)
					},
					batch.length,
				)

				if (next.done) {
					break
				}

				batch.push(next.value)

				if (batch.length >= batchSize) {
					await this.importBatch(spec, batch, rowOffset, tally, reader)
					last = batch.at(-1) ?? last
					batch = []

					const pastDeadline = isPastDeadline(spec.deadline)

					if (pastDeadline) {
						stopped = true
						break
					}
				}
			}
		} finally {
			await rows.return(undefined)
		}

		if (!stopped && batch.length > 0) {
			await this.importBatch(spec, batch, rowOffset, tally, reader)
		}

		if (!stopped || !last) {
			return {
				...tally,
				completed: true,
			}
		}

		return {
			...tally,
			completed: false,
			resume_from: last.row_number + rowOffset + 1,
			...(last.end_offset !== null && {
				resume_offset: last.end_offset,
			}),
		}
	}

	/**
	 * Reads the source in order, transforms each item, records every row and
	 * writes the `succeeded` ones to a multipart upload. Past the deadline it
	 * stops after the batch in hand, keeps the upload open and returns its
	 * state; a failure aborts the upload, then rethrows.
	 */
	async export(configure: (job: ExportJob) => void): Promise<ExportResult> {
		const job = new ExportJob()

		configure(job)

		const spec = exportSpecOf(job)
		const batchSize = this.batchSizeOf(spec.batchSize)
		const { source, target, targetOptions, trail, transform } = spec

		if (!source) {
			throw new FileTransferInvalidJobError('source_missing')
		}

		if (!transform) {
			throw new FileTransferInvalidJobError('transform_missing')
		}

		if (!target || !targetOptions) {
			throw new FileTransferInvalidJobError('sink_missing')
		}

		if (!trail) {
			throw new FileTransferInvalidJobError('trail_missing')
		}

		const writer = await this.fileWriterService.open(target, {
			...targetOptions,
			...(spec.maxFileSize !== undefined && {
				maxFileSize: spec.maxFileSize,
			}),
			...(spec.resume !== undefined && {
				resume: spec.resume,
			}),
		})
		const tally: Tally = {
			failed: 0,
			succeeded: 0,
			total: 0,
		}

		try {
			const first = writer.state().last_row_number + 1
			const total = source.count ? await source.count() : undefined
			let rowNumber = first
			let through = first - 1
			let batch: {
				item: unknown
				row_number: number
			}[] = []
			let stopped = false

			const flush = async (): Promise<void> => {
				const results = await this.transformExport(spec, batch)

				await trail.write(results)
				await writer.write(
					results.flatMap((result) =>
						result.status === 'succeeded'
							? [
									{
										row_number: result.row_number,
										values: result.data,
									},
								]
							: [],
					),
				)
				this.count(tally, results)
				through = batch.at(-1)?.row_number ?? through
				batch = []
				await spec.progress?.({
					bytes: writer.bytes,
					direction: 'export',
					failed: tally.failed,
					processed: tally.total,
					row_number: through,
					succeeded: tally.succeeded,
					...(total !== undefined && {
						total,
					}),
				})
			}

			for await (const item of source.stream({
				resume_from: first,
			})) {
				batch.push({
					item,
					row_number: rowNumber,
				})
				rowNumber += 1

				if (batch.length >= batchSize) {
					await flush()

					const pastDeadline = isPastDeadline(spec.deadline)

					if (pastDeadline) {
						stopped = true
						break
					}
				}
			}

			if (!stopped && batch.length > 0) {
				await flush()
			}

			if (stopped) {
				const upload = await writer.pause(through)

				return {
					...tally,
					completed: false,
					resume_from: upload.last_row_number + 1,
					upload,
				}
			}

			return {
				...tally,
				completed: true,
				upload: await writer.close(through),
			}
		} catch (error) {
			const terminal = isTerminalFailure(error)

			if (terminal) {
				return abortAndRethrow(error, () => writer.abort())
			}

			throw error
		}
	}

	/**
	 * Cuts the file at the job's URL into chunks of `rows` rows, one upload
	 * each, for a fan-out of imports — each chunk imported with
	 * `rowOffset(chunk.row_offset)`, so its records keep the original row
	 * numbers.
	 */
	async split(configure: (job: SplitJob) => void): Promise<SplitResult> {
		const job = new SplitJob()

		configure(job)

		const spec = splitSpecOf(job)
		const { rows, target, url } = spec

		if (!url || !spec.source) {
			throw new FileTransferInvalidJobError('source_missing')
		}

		if (!target) {
			throw new FileTransferInvalidJobError('sink_missing')
		}

		if (rows === undefined) {
			throw new FileTransferInvalidJobError('rows_invalid')
		}

		const rowsValid = isPositiveInteger(rows)

		if (!rowsValid) {
			throw new FileTransferInvalidJobError('rows_invalid')
		}

		return splitFile(
			this.httpClient,
			handlerFor(this.options, spec.source.format),
			{
				...spec,
				rows,
				target,
				url,
			},
			this.options,
		)
	}

	/**
	 * The next row. When reading fails — a file that cannot be read further,
	 * a connection that broke — the rows already handed over are applied and
	 * recorded first (`flushPending`), then the error goes on: every row read
	 * becomes a record.
	 */
	private async nextRow(
		rows: AsyncGenerator<ParsedRow>,
		flushPending: () => Promise<void>,
		pending: number,
	): Promise<IteratorResult<ParsedRow>> {
		try {
			return await rows.next()
		} catch (error) {
			if (pending > 0) {
				await flushPending()
			}

			throw error
		}
	}

	private batchSizeOf(size: number | undefined): number {
		const batchSize = size ?? this.options.batchSize

		const batchSizeValid = isPositiveInteger(batchSize)

		if (!batchSizeValid) {
			throw new FileTransferInvalidJobError('batch_size_invalid')
		}

		return batchSize
	}

	/** A resume position in the file's own numbering (a chunk starts at 1). */
	private localResume(
		resume: ResumePosition | undefined,
		rowOffset: number,
	): ResumePosition | undefined {
		if (!resume) {
			return undefined
		}

		const row_number = resume.row_number - rowOffset

		const rowNumberIsInteger = Number.isInteger(row_number)

		if (!(rowNumberIsInteger && row_number >= 1)) {
			throw new FileTransferInvalidJobError('resume_invalid')
		}

		return {
			...resume,
			row_number,
		}
	}

	/** Checks a transform kept the row it was given. */
	private checked<T>(result: RowResult<T>, row_number: number): RowResult<T> {
		if (result.row_number !== row_number) {
			throw new FileTransferInvalidJobError('row_number_mismatch')
		}

		return result
	}

	private count(tally: Tally, results: readonly RowResult<unknown>[]): void {
		for (const result of results) {
			tally.total += 1

			if (result.status === 'succeeded') {
				tally.succeeded += 1
			} else {
				tally.failed += 1
			}
		}
	}

	private async importBatch(
		spec: ImportSpec,
		rows: readonly ParsedRow[],
		rowOffset: number,
		tally: Tally,
		reader: FileReader,
	): Promise<void> {
		const transform = spec.transform as NonNullable<ImportSpec['transform']>
		const results: RowResult<unknown>[] = []

		for (const row of rows) {
			const values = byColumn(row.values, spec.columns)
			const context: TransformContext = {
				row_number: row.row_number + rowOffset,
				row_values: toRowValues(values),
			}

			results.push(
				row.errors.length > 0
					? rowFailed(
							nonEmpty(errorsByColumn(row.errors, spec.columns)),
							context,
						)
					: this.checked(await transform(values, context), context.row_number),
			)
		}

		await this.applyRejections(spec, results)
		await spec.trail?.write(results)
		this.count(tally, results)

		const last = rows.at(-1)

		await spec.progress?.({
			bytes: reader.bytesRead(),
			direction: 'import',
			failed: tally.failed,
			processed: tally.total,
			row_number: (last?.row_number ?? 0) + rowOffset,
			succeeded: tally.succeeded,
		})
	}

	/** Sends the `succeeded` rows to the sink; the rows it refuses turn `failed`. */
	private async applyRejections(
		spec: ImportSpec,
		results: RowResult<unknown>[],
	): Promise<void> {
		const succeeded = results.flatMap((result) =>
			result.status === 'succeeded'
				? [
						result,
					]
				: [],
		)

		if (succeeded.length === 0 || !spec.sink) {
			return
		}

		const rejections = await spec.sink.write(succeeded)
		const indexOf = new Map(
			results.map((result, index) => [
				result.row_number,
				index,
			]),
		)

		for (const rejection of rejections) {
			const index = indexOf.get(rejection.row_number)
			const current = index === undefined ? undefined : results[index]

			if (index === undefined || current?.status !== 'succeeded') {
				throw new FileTransferInvalidJobError('rejection_unknown_row')
			}

			results[index] = {
				data: null,
				errors: [
					...nonEmpty(rejection.errors),
				],
				row_number: current.row_number,
				row_values: current.row_values,
				status: 'failed',
			}
		}
	}

	private async transformExport(
		spec: ExportSpec,
		batch: readonly {
			item: unknown
			row_number: number
		}[],
	): Promise<RowResult<ExportRow>[]> {
		const transform = spec.transform as NonNullable<ExportSpec['transform']>
		const columns = spec.targetOptions?.columns
		const defuse =
			spec.targetOptions?.format === 'csv' &&
			spec.targetOptions.csv?.escapeFormulas !== false
		const results: RowResult<ExportRow>[] = []

		for (const { item, row_number } of batch) {
			const result = this.checked(
				await transform(item, {
					row_number,
					row_values: toRowValues(item),
				}),
				row_number,
			)

			results.push(
				result.status === 'succeeded'
					? {
							...result,
							row_values: writtenCells(
								result.data,
								spec.targetOptions?.format === 'csv' ? columns : undefined,
								defuse,
							),
						}
					: result,
			)
		}

		return results
	}
}
