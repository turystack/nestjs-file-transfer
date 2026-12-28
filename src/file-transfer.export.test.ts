import { parse } from 'csv-parse/sync'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MIN_PART_SIZE } from '@/file-transfer.constants.js'
import {
	FileExportStalledError,
	FileTooLargeError,
	FileUploadAbortFailedError,
	FileUploadEtagMissingError,
	failureCodeOf,
	isTerminalFailure,
} from '@/file-transfer.errors.js'
import {
	createTransfer,
	type FileServer,
	serveRaw,
	textOf,
} from '@/file-transfer.fixture.js'
import type { ExportJob } from '@/file-transfer.jobs.js'
import { rowFailed, rowSucceeded } from '@/file-transfer.rows.js'
import type {
	DataSource,
	ObjectUploadPort,
	Progress,
	TransformContext,
	UploadState,
} from '@/file-transfer.types.js'
import {
	createMemoryTrail,
	type ObjectUploadServer,
	startObjectUploadServer,
} from '@/testing.js'

type Product = {
	id: number
	name: string
	price: number | null
}

type ProductRow = {
	id: number
	name: string
	price: number
}

/** `count` products, ids from 1; every seventh has no price. */
function products(
	count: number,
	name: (id: number) => string = (id) => `product ${id}`,
): DataSource<Product> {
	return {
		count: async () => count,
		stream: async function* ({ resume_from }) {
			for (let id = resume_from; id <= count; id += 1) {
				yield {
					id,
					name: name(id),
					price: id % 7 === 0 ? null : id * 10,
				}
			}
		},
	}
}

/** The row written for a product; one without a price is left out, recorded. */
function toProductRow(product: Product, context: TransformContext) {
	if (product.price === null) {
		return rowFailed<ProductRow>(
			[
				{
					code: 'price_missing',
					column: 'price',
				},
			],
			context,
		)
	}

	return rowSucceeded<ProductRow>(
		{
			id: product.id,
			name: product.name,
			price: product.price,
		},
		context,
	)
}

const columns = [
	'id',
	'name',
	'price',
]

let storage: ObjectUploadServer
let server: FileServer | undefined
let close: () => Promise<void>
let transfer: Awaited<ReturnType<typeof createTransfer>>['transfer']

beforeEach(async () => {
	storage = await startObjectUploadServer()

	const created = await createTransfer({
		partSize: MIN_PART_SIZE,
	})

	close = created.close
	transfer = created.transfer
})

afterEach(async () => {
	await close()
	await storage.close()
	await server?.close()
	server = undefined
})

const objectText = (upload: UploadState): string =>
	textOf(storage.objects.get(upload.key)?.bytes)

describe('export: multipart', () => {
	it('uploads parts of at least 5 MiB, the last one smaller, and completes', async () => {
		const trail = createMemoryTrail<ProductRow>()
		const pad = 'x'.repeat(200)

		const result = await transfer.export((job) => {
			job
				.from(products(60_000, (id) => `${pad}${id}`))
				.transform(toProductRow)
				.toUpload(storage.port, {
					columns,
					file_name: 'products.csv',
					format: 'csv',
				})
				.trail(trail.sink)
				.batchSize(1_000)
		})

		const sizes = result.upload.parts.map(
			(part) =>
				storage.uploads
					.get(result.upload.upload_id)
					?.parts.get(part.part_number)?.size ?? 0,
		)

		expect(result).toMatchObject({
			completed: true,
			failed: 8_571,
			succeeded: 51_429,
			total: 60_000,
		})
		expect(sizes.length).toBeGreaterThanOrEqual(3)
		expect(sizes.slice(0, -1).every((size) => size >= MIN_PART_SIZE)).toBe(true)
		expect(sizes.at(-1)).toBeLessThan(MIN_PART_SIZE)
		expect(result.upload).toMatchObject({
			completed: true,
			last_row_number: 60_000,
			rows_written: 51_429,
			size_bytes: sizes.reduce((sum, size) => sum + size, 0),
		})
		expect(storage.uploads.get(result.upload.upload_id)).toMatchObject({
			content_type: 'text/csv',
			file_name: 'products.csv',
		})

		const rows = parse(objectText(result.upload), {
			bom: true,
			columns: true,
		}) as Record<string, string>[]

		expect(rows).toHaveLength(51_429)
		expect(rows[0]).toEqual({
			id: '1',
			name: `${pad}1`,
			price: '10',
		})
		expect(trail.records.size).toBe(60_000)
		expect(trail.records.get(7)).toMatchObject({
			errors: [
				{
					code: 'price_missing',
					column: 'price',
				},
			],
			row_values: {
				id: 7,
				price: null,
			},
			status: 'failed',
		})
		expect(trail.records.get(8)?.row_values).toEqual({
			id: 8,
			name: `${pad}8`,
			price: 80,
		})
	})

	it('defuses formulas in the CSV it writes, and records the cells as written', async () => {
		const trail = createMemoryTrail<ProductRow>()
		const result = await transfer.export((job) => {
			job
				.from(products(2, (id) => (id === 1 ? '=HYPERLINK("x")' : '@SUM(A1)')))
				.transform(toProductRow)
				.toUpload(storage.port, {
					columns,
					csv: {
						bom: false,
					},
					format: 'csv',
				})
				.trail(trail.sink)
		})

		expect(trail.records.get(1)?.row_values.name).toBe('\'=HYPERLINK("x")')
		expect(objectText(result.upload)).toBe(
			'id,name,price\r\n1,"\'=HYPERLINK(""x"")",10\r\n2,\'@SUM(A1),20\r\n',
		)
	})

	it('writes a file with only its header when no row succeeds', async () => {
		const result = await transfer.export((job) => {
			job
				.from(products(0))
				.transform(toProductRow)
				.toUpload(storage.port, {
					columns,
					csv: {
						bom: false,
					},
					format: 'csv',
				})
				.trail(createMemoryTrail().sink)
		})

		expect(result.upload.parts).toHaveLength(1)
		expect(objectText(result.upload)).toBe('id,name,price\r\n')
	})

	it('reports progress after every batch, with the total the source counts', async () => {
		const progress: Progress[] = []

		await transfer.export((job) => {
			job
				.from(products(5))
				.transform(toProductRow)
				.toUpload(storage.port, {
					format: 'jsonl',
				})
				.trail(createMemoryTrail().sink)
				.batchSize(2)
				.onProgress((p) => {
					progress.push(p)
				})
		})

		expect(progress.map((p) => p.row_number)).toEqual([
			2,
			4,
			5,
		])
		expect(progress.at(-1)).toMatchObject({
			direction: 'export',
			failed: 0,
			processed: 5,
			succeeded: 5,
			total: 5,
		})
	})
})

describe('export: deadline and resume', () => {
	const big = (id: number) =>
		`${String(id).padStart(4, '0')}${'n'.repeat(300 * 1024)}`

	it('keeps only uploaded rows across invocations and completes the same file', async () => {
		const trail = createMemoryTrail<ProductRow>()
		const run = (
			upload: UploadState | undefined,
			batch: number,
			deadline?: number,
		) =>
			transfer.export((job) => {
				job
					.from(products(40, big))
					.transform(toProductRow)
					.toUpload(storage.port, {
						columns,
						format: 'csv',
					})
					.trail(trail.sink)
					.batchSize(batch)
					.resumeFrom(upload)

				if (deadline !== undefined) {
					job.deadline(deadline)
				}
			})

		const first = await run(undefined, 10, Date.now() - 1)

		expect(first).toMatchObject({
			completed: false,
			resume_from: 1,
		})
		expect(first.upload.parts).toEqual([])

		const second = await run(first.upload, 25, Date.now() - 1)
		const flushedThrough = second.upload.last_row_number

		expect(second.completed).toBe(false)
		expect(second.upload.parts).toHaveLength(1)
		expect(flushedThrough).toBeGreaterThan(10)
		expect(flushedThrough).toBeLessThan(25)
		expect(second.resume_from).toBe(flushedThrough + 1)

		const third = await run(second.upload, 20)

		expect(third.completed).toBe(true)
		expect(third.upload.parts.length).toBeGreaterThan(1)
		expect(third.upload.parts[0]).toEqual(second.upload.parts[0])

		const rows = parse(objectText(third.upload), {
			bom: true,
			columns: true,
		}) as Record<string, string>[]

		expect(rows.map((row) => Number(row.id))).toEqual(
			Array.from(
				{
					length: 40,
				},
				(_, index) => index + 1,
			).filter((id) => id % 7 !== 0),
		)
		expect(trail.records.size).toBe(40)
	})

	it('uploads a buffer of 5 MiB or more when it pauses, and resumes JSON after it', async () => {
		const created = await createTransfer()

		await close()
		close = created.close

		const run = (upload: UploadState | undefined, deadline?: number) =>
			created.transfer.export((job) => {
				job
					.from(products(30, big))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'json',
					})
					.trail(createMemoryTrail().sink)
					.batchSize(20)
					.resumeFrom(upload)

				if (deadline !== undefined) {
					job.deadline(deadline)
				}
			})

		const first = await run(undefined, Date.now() - 1)

		expect(first.upload.parts).toHaveLength(1)
		expect(first.resume_from).toBe(21)

		const second = await run(first.upload)
		const parsed = JSON.parse(objectText(second.upload)) as ProductRow[]

		expect(parsed.map((row) => row.id)).toEqual(
			Array.from(
				{
					length: 30,
				},
				(_, index) => index + 1,
			).filter((id) => id % 7 !== 0),
		)
	})

	it('fails an export that stops three times in a row without uploading a part', async () => {
		const states: UploadState[] = []
		let upload: UploadState | undefined
		let failure: unknown

		for (
			let invocation = 0;
			invocation < 3 && failure === undefined;
			invocation += 1
		) {
			try {
				const result = await transfer.export((job) => {
					job
						.from(products(100))
						.transform(toProductRow)
						.toUpload(storage.port, {
							format: 'jsonl',
						})
						.trail(createMemoryTrail().sink)
						.batchSize(10)
						.deadline(Date.now() - 1)
						.resumeFrom(upload)
				})

				upload = result.upload
				states.push(result.upload)
			} catch (error) {
				failure = error
			}
		}

		expect(states.map((state) => state.stalls)).toEqual([
			1,
			2,
		])
		expect(failure).toBeInstanceOf(FileExportStalledError)
		expect(isTerminalFailure(failure)).toBe(true)
		expect(storage.uploads.get('upload-1')?.aborted).toBe(true)
	})

	it('refuses a part past the 10,000th', async () => {
		const parts = Array.from(
			{
				length: 10_000,
			},
			(_, index) => ({
				etag: '"x"',
				part_number: index + 1,
			}),
		)

		await expect(
			transfer.export((job) => {
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
					.resumeFrom({
						completed: false,
						key: 'k',
						last_row_number: 0,
						parts,
						rows_written: 1,
						size_bytes: 1,
						stalls: 0,
						upload_id: 'nope',
					})
			}),
		).rejects.toMatchObject({
			code: 'file_transfer.upload_abort_failed',
			failure: 'file_transfer.invalid_job',
		})
	})

	it('refuses to reopen a completed upload', async () => {
		const done = await transfer.export((job) => {
			job
				.from(products(1))
				.transform(toProductRow)
				.toUpload(storage.port, {
					format: 'jsonl',
				})
				.trail(createMemoryTrail().sink)
		})

		await expect(
			transfer.export((job) => {
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
					.resumeFrom(done.upload)
			}),
		).rejects.toMatchObject({
			problem: 'upload_completed',
		})
	})
})

describe('export: failure', () => {
	it('fails above maxFileSize, aborts the upload and keeps the records written', async () => {
		const trail = createMemoryTrail<ProductRow>()
		const failure = await transfer
			.export((job) => {
				job
					.from(products(100))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(trail.sink)
					.maxFileSize(500)
					.batchSize(10)
			})
			.catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(FileTooLargeError)
		expect(failure).toMatchObject({
			maxSizeBytes: 500,
		})
		expect(failureCodeOf(failure)).toBe('file_too_large')
		expect([
			...storage.uploads.values(),
		]).toMatchObject([
			{
				aborted: true,
				completed: false,
			},
		])
		expect(trail.records.size).toBeGreaterThan(0)
	})

	it('fails a header above maxFileSize and aborts the upload it created', async () => {
		await expect(
			transfer.export((job) => {
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						columns,
						format: 'csv',
					})
					.trail(createMemoryTrail().sink)
					.maxFileSize(3)
			}),
		).rejects.toBeInstanceOf(FileTooLargeError)
		expect(storage.uploads.get('upload-1')?.aborted).toBe(true)
	})

	it('leaves the upload open for a retry when the failure is not terminal', async () => {
		await expect(
			transfer.export((job) => {
				job
					.from(products(3))
					.transform(() => {
						throw new TypeError('boom')
					})
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
			}),
		).rejects.toBeInstanceOf(TypeError)
		expect(storage.uploads.get('upload-1')?.aborted).toBe(false)
	})

	it('reports both failures when the abort fails too', async () => {
		const port: ObjectUploadPort = {
			...storage.port,
			abort: async () => {
				throw new RangeError('storage down')
			},
		}
		const failure = await transfer
			.export((job) => {
				job
					.from(products(50))
					.transform(toProductRow)
					.toUpload(port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
					.maxFileSize(100)
			})
			.catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(FileUploadAbortFailedError)
		expect(failure).toMatchObject({
			abortFailure: 'RangeError',
			failure: 'file_transfer.file_too_large',
		})
		expect(failureCodeOf(failure)).toBe('file_too_large')
		expect(failureCodeOf(new Error('x'))).toBe('processing_error')
		expect(new FileUploadAbortFailedError('text', undefined)).toMatchObject({
			abortFailure: 'unknown',
			failure: 'unknown',
		})
	})

	it('fails a part the storage confirms without an ETag', async () => {
		server = await serveRaw(200, {})

		const port: ObjectUploadPort = {
			...storage.port,
			signPart: async () => ({
				url: server?.url as string,
			}),
		}

		await expect(
			transfer.export((job) => {
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
			}),
		).rejects.toBeInstanceOf(FileUploadEtagMissingError)
	})
})

describe('export: the job contract', () => {
	it.each([
		[
			'source_missing',
			(job: ExportJob) => job.trail(createMemoryTrail().sink),
		],
		[
			'transform_missing',
			(job: ExportJob) => job.from(products(1)),
		],
		[
			'sink_missing',
			(job: ExportJob) => job.from(products(1)).transform(toProductRow),
		],
		[
			'trail_missing',
			(job: ExportJob) =>
				job.from(products(1)).transform(toProductRow).toUpload(storage.port, {
					format: 'jsonl',
				}),
		],
		[
			'columns_missing',
			(job: ExportJob) =>
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'csv',
					})
					.trail(createMemoryTrail().sink),
		],
		[
			'part_size_invalid',
			(job: ExportJob) =>
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'jsonl',
						partSize: 1024,
					})
					.trail(createMemoryTrail().sink),
		],
		[
			'max_file_size_invalid',
			(job: ExportJob) =>
				job
					.from(products(1))
					.transform(toProductRow)
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
					.maxFileSize(0),
		],
		[
			'batch_size_invalid',
			(job: ExportJob) => job.batchSize(1.5),
		],
	])('refuses a job with %s', async (problem, configure) => {
		await expect(transfer.export(configure)).rejects.toMatchObject({
			problem,
		})
		expect(storage.uploads.size).toBe(0)
	})

	it('refuses a transform that answers for another row', async () => {
		await expect(
			transfer.export((job) => {
				job
					.from(products(1))
					.transform((product, context) =>
						toProductRow(product, {
							...context,
							row_number: 9,
						}),
					)
					.toUpload(storage.port, {
						format: 'jsonl',
					})
					.trail(createMemoryTrail().sink)
			}),
		).rejects.toMatchObject({
			problem: 'row_number_mismatch',
		})
		expect(storage.uploads.get('upload-1')?.aborted).toBe(true)
	})
})
