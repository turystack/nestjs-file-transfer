import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
	FileFormatNotSupportedError,
	FileRangeNotSupportedError,
	FileTooLargeError,
	FileTransferInvalidJobError,
	failureCodeOf,
} from '@/file-transfer.errors.js'
import {
	bytesOf,
	collect,
	createTransfer,
	type FileServer,
	serveBytes,
	serveGenerated,
	serveRaw,
} from '@/file-transfer.fixture.js'
import type { ImportJob } from '@/file-transfer.jobs.js'
import { rowFromSchema, rowSucceeded } from '@/file-transfer.rows.js'
import type {
	DataSink,
	Progress,
	RowRejection,
	RowSucceeded,
	SourceValues,
	TransformContext,
} from '@/file-transfer.types.js'
import { createMemoryTrail } from '@/testing.js'

import { csvFormat } from '@/csv/index.js'

const contactRowSchema = z.object({
	company: z.string(),
	email: z.email(),
	name: z.string().min(1),
})

type ContactRow = z.output<typeof contactRowSchema>

const toContact = rowFromSchema(contactRowSchema)

/** A contact resource that refuses an email it already holds. */
function contactResource() {
	const emails = new Set<string>()
	const batches: number[] = []
	const sink: DataSink<ContactRow> = {
		write: async (rows: readonly RowSucceeded<ContactRow>[]) => {
			batches.push(rows.length)

			return rows.flatMap((row): RowRejection[] => {
				const emailTaken = emails.has(row.data.email)

				if (emailTaken) {
					return [
						{
							errors: [
								{
									code: 'contact_email_taken',
									column: 'email',
								},
							],
							row_number: row.row_number,
						},
					]
				}

				emails.add(row.data.email)

				return []
			})
		},
	}

	return {
		batches,
		sink,
	}
}

/** A sink that applies every row. */
const acceptAll: DataSink<unknown> = {
	write: async () => [],
}

/** Keeps the row as it came. */
function keepRow(values: SourceValues, context: TransformContext) {
	return rowSucceeded(values, context)
}

/** `n` CSV rows under a header, `id` from 1. */
function numberedCsv(
	n: number,
	note = (rowNumber: number) => `note ${rowNumber}`,
): Uint8Array {
	const lines = [
		'id,note',
	]

	for (let rowNumber = 1; rowNumber <= n; rowNumber += 1) {
		lines.push(`${rowNumber},"${note(rowNumber).replaceAll('"', '""')}"`)
	}

	return bytesOf(`${lines.join('\n')}\n`)
}

const mapping = {
	company: 'empresa',
	email: 'email',
	name: 'nome',
}

let server: FileServer | undefined
let close: (() => Promise<void>) | undefined

afterEach(async () => {
	await close?.()
	await server?.close()
	server = undefined
	close = undefined
})

async function setup(
	bytes: Uint8Array,
	options: Parameters<typeof serveBytes>[1] = {},
) {
	server = await serveBytes(bytes, options)

	const transfer = await createTransfer()

	close = transfer.close

	return {
		...transfer,
		url: server.url,
	}
}

describe('import: the roadmap example', () => {
	it('records all four rows: one applied, two refused by the schema, one by the resource', async () => {
		const { transfer, url } = await setup(
			bytesOf(
				'﻿nome;email;empresa\r\nRafael;rafael@northwind.example;Northwind\r\nAna;ana@;Acme\r\n;bia@contoso.example;Contoso\r\nRafael Silva;rafael@northwind.example;Northwind\r\n',
			),
		)
		const trail = createMemoryTrail<ContactRow>()
		const resource = contactResource()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.columns(mapping)
				.transform(toContact)
				.to(resource.sink)
				.trail(trail.sink)
		})

		expect(result).toEqual({
			completed: true,
			failed: 3,
			succeeded: 1,
			total: 4,
		})
		expect(
			[
				...trail.records.values(),
			].map(({ data, ...record }) => record),
		).toEqual([
			{
				errors: [],
				row_number: 1,
				row_values: {
					company: 'Northwind',
					email: 'rafael@northwind.example',
					name: 'Rafael',
				},
				status: 'succeeded',
			},
			{
				errors: [
					{
						code: 'invalid_email',
						column: 'email',
					},
				],
				row_number: 2,
				row_values: {
					company: 'Acme',
					email: 'ana@',
					name: 'Ana',
				},
				status: 'failed',
			},
			{
				errors: [
					{
						code: 'required',
						column: 'name',
					},
				],
				row_number: 3,
				row_values: {
					company: 'Contoso',
					email: 'bia@contoso.example',
					name: '',
				},
				status: 'failed',
			},
			{
				errors: [
					{
						code: 'contact_email_taken',
						column: 'email',
					},
				],
				row_number: 4,
				row_values: {
					company: 'Northwind',
					email: 'rafael@northwind.example',
					name: 'Rafael Silva',
				},
				status: 'failed',
			},
		])
		expect(resource.batches).toEqual([
			2,
		])
	})
})

describe('import: batches and the trail', () => {
	it('writes the trail once per batch, every row, and upserts on a rerun', async () => {
		const { transfer, url } = await setup(numberedCsv(10))
		const trail = createMemoryTrail<SourceValues>()
		const progress: Progress[] = []
		const configure = (job: ImportJob) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.batchSize(3)
				.onProgress((p) => {
					progress.push(p)
				})
		}

		await transfer.import(configure)
		await transfer.import(configure)

		expect(trail.writes).toEqual([
			3,
			3,
			3,
			1,
			3,
			3,
			3,
			1,
		])
		expect(trail.records.size).toBe(10)
		expect(progress[3]).toMatchObject({
			direction: 'import',
			failed: 0,
			processed: 10,
			row_number: 10,
			succeeded: 10,
		})
		expect(progress[3]?.bytes).toBe(numberedCsv(10).byteLength)
	})

	it('records a row the file cannot parse as failed, by column', async () => {
		const filler = 'x'.repeat(70 * 1024)
		const { transfer, url } = await setup(
			Uint8Array.from([
				...bytesOf(
					`nome;email;empresa\nJoão;j@b.example;Ç\n${filler};a@b.example;X\n`,
				),
				0xc3,
				0x28,
				...bytesOf(';c@d.example;Y\nonly\n'),
			]),
		)
		const trail = createMemoryTrail<ContactRow>()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.columns(mapping)
				.transform(toContact)
				.to(contactResource().sink)
				.trail(trail.sink)
		})

		expect(result).toMatchObject({
			failed: 2,
			succeeded: 2,
		})
		expect(trail.records.get(3)?.errors).toEqual([
			{
				code: 'invalid_encoding',
				column: 'name',
			},
		])
		expect(trail.records.get(4)?.errors).toEqual([
			{
				code: 'column_count_mismatch',
				column: null,
			},
		])
	})

	it('numbers rows after a rowOffset, for a chunk of a split file', async () => {
		const { transfer, url } = await setup(numberedCsv(3))
		const trail = createMemoryTrail<SourceValues>()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.rowOffset(100)
				.batchSize(2)
				.deadline(Date.now() - 1)
		})

		expect(result.resume_from).toBe(103)
		expect([
			...trail.records.keys(),
		]).toEqual([
			101,
			102,
		])
	})
})

describe('import: deadline and resume', () => {
	it('stops between batches and resumes by Range on the right row', async () => {
		const bytes = numberedCsv(7, (rowNumber) =>
			rowNumber === 5 ? 'line one\nline "two"' : `note ${rowNumber}`,
		)
		const { transfer, url } = await setup(bytes, {
			chunkSize: 5,
		})
		const trail = createMemoryTrail<SourceValues>()
		const run = (
			resume?: {
				byte_offset?: number
				row_number: number
			},
			deadline?: number,
		) =>
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(trail.sink)
					.batchSize(2)
					.resumeFrom(resume)

				if (deadline !== undefined) {
					job.deadline(new Date(deadline))
				}
			})

		const first = await run(undefined, Date.now() - 1)

		expect(first).toMatchObject({
			completed: false,
			resume_from: 3,
			total: 2,
		})
		expect(first.resume_offset).toBe(
			bytesOf('id,note\n1,"note 1"\n2,"note 2"\n').byteLength,
		)

		const second = await run(
			{
				byte_offset: first.resume_offset as number,
				row_number: first.resume_from as number,
			},
			Date.now() - 1,
		)

		expect(second).toMatchObject({
			completed: false,
			resume_from: 5,
			total: 2,
		})

		const third = await run({
			byte_offset: second.resume_offset as number,
			row_number: second.resume_from as number,
		})

		expect(third).toEqual({
			completed: true,
			failed: 0,
			succeeded: 3,
			total: 3,
		})
		expect(
			[
				...trail.records.values(),
			].map((record) => record.row_values),
		).toEqual(
			[
				1,
				2,
				3,
				4,
				5,
				6,
				7,
			].map((rowNumber) => ({
				id: String(rowNumber),
				note: rowNumber === 5 ? 'line one\nline "two"' : `note ${rowNumber}`,
			})),
		)
		expect(server?.ranges).toEqual([
			null,
			null,
			`bytes=${first.resume_offset}-`,
			null,
			`bytes=${second.resume_offset}-`,
		])
	})

	it('reads from the start and skips when only the row number is known', async () => {
		const { transfer, url } = await setup(numberedCsv(5))
		const trail = createMemoryTrail<SourceValues>()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.resumeFrom(4)
		})

		expect(result.total).toBe(2)
		expect([
			...trail.records.keys(),
		]).toEqual([
			4,
			5,
		])
		expect(server?.ranges).toEqual([
			null,
		])
	})

	it('still lands on the right row when the source ignores Range', async () => {
		const bytes = numberedCsv(4)
		const { transfer, url } = await setup(bytes, {
			chunkSize: 7,
			ranges: false,
		})
		const trail = createMemoryTrail<SourceValues>()
		const offset = bytesOf('id,note\n1,"note 1"\n2,"note 2"\n').byteLength

		await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.resumeFrom({
					byte_offset: offset,
					row_number: 3,
				})
		})

		expect(
			[
				...trail.records.values(),
			].map((record) => [
				record.row_number,
				record.row_values.id,
			]),
		).toEqual([
			[
				3,
				'3',
			],
			[
				4,
				'4',
			],
		])
	})

	it('finishes with nothing to read when the offset is the end of the file', async () => {
		const bytes = numberedCsv(2)
		const { transfer, url } = await setup(bytes)
		const trail = createMemoryTrail<SourceValues>()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.resumeFrom({
					byte_offset: bytes.byteLength,
					row_number: 3,
				})
		})

		expect(result).toEqual({
			completed: true,
			failed: 0,
			succeeded: 0,
			total: 0,
		})
	})

	it('fails a resume past the end of a file that changed, ranged or not', async () => {
		const bytes = numberedCsv(2)
		const resume = {
			byte_offset: bytes.byteLength + 50,
			row_number: 3,
		}
		const run = (url: string) =>
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'jsonl',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(createMemoryTrail().sink)
					.resumeFrom(resume)
			})
		const { transfer, url } = await setup(bytes)

		await expect(run(url)).rejects.toMatchObject({
			problem: 'offset_beyond_size',
		})

		const ignoring = await serveBytes(bytes, {
			ranges: false,
		})
		const unsized = await serveGenerated(async function* () {
			yield bytes
		})

		try {
			await expect(run(ignoring.url)).rejects.toMatchObject({
				problem: 'offset_beyond_size',
			})
			await expect(run(unsized.url)).rejects.toMatchObject({
				problem: 'offset_beyond_size',
			})
		} finally {
			await ignoring.close()
			await unsized.close()
		}
	})

	it('resumes a CSV with a BOM and CRLF, and a UTF-16LE one, on the right row', async () => {
		const text = 'id;note\r\n1;a\r\n2;"b\r\nb"\r\n3;c\r\n4;d\r\n'
		const files = [
			bytesOf(`\uFEFF${text}`),
			Uint8Array.from([
				0xff,
				0xfe,
				...Buffer.from(text.replaceAll(';', '\t'), 'utf16le'),
			]),
		]

		for (const bytes of files) {
			const fileServer = await serveBytes(bytes, {
				chunkSize: 3,
			})
			const services = await createTransfer()
			const trail = createMemoryTrail<SourceValues>()
			const run = (resume?: { byte_offset?: number; row_number: number }) =>
				services.transfer.import((job) => {
					job
						.fromUrl(fileServer.url, {
							format: 'csv',
						})
						.transform(keepRow)
						.to(acceptAll)
						.trail(trail.sink)
						.batchSize(1)
						.deadline(Date.now() - 1)
						.resumeFrom(resume)
				})

			try {
				let result = await run()

				while (!result.completed) {
					result = await run({
						byte_offset: result.resume_offset as number,
						row_number: result.resume_from as number,
					})
				}

				expect(
					[
						...trail.records.values(),
					].map((record) => Object.values(record.row_values)),
				).toEqual([
					[
						'1',
						'a',
					],
					[
						'2',
						'b\r\nb',
					],
					[
						'3',
						'c',
					],
					[
						'4',
						'd',
					],
				])
			} finally {
				await services.close()
				await fileServer.close()
			}
		}
	})

	it('fails a resume the source answers with another range', async () => {
		server = await serveRaw(
			206,
			{
				'content-range': 'bytes 0-3/4',
			},
			'a,b\n',
		)

		const transfer = await createTransfer()

		close = transfer.close

		await expect(
			collect(
				transfer.reader
					.open(server.url, {
						format: 'jsonl',
						resume: {
							byte_offset: 2,
							row_number: 2,
						},
					})
					.stream(),
			),
		).rejects.toBeInstanceOf(FileRangeNotSupportedError)
	})

	it('re-reads a JSON file and skips the rows already done', async () => {
		const rows = [
			1,
			2,
			3,
			4,
			5,
		].map((id) => ({
			id,
		}))
		const { transfer, url } = await setup(bytesOf(JSON.stringify(rows)))
		const trail = createMemoryTrail<SourceValues>()
		const run = (resume?: number, deadline?: number) =>
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'json',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(trail.sink)
					.batchSize(2)
					.resumeFrom(resume)

				if (deadline !== undefined) {
					job.deadline(deadline)
				}
			})

		const first = await run(undefined, Date.now() - 1)

		expect(first).toEqual({
			completed: false,
			failed: 0,
			resume_from: 3,
			succeeded: 2,
			total: 2,
		})
		expect(await run(first.resume_from)).toMatchObject({
			completed: true,
			total: 3,
		})
		expect([
			...trail.records.keys(),
		]).toEqual([
			1,
			2,
			3,
			4,
			5,
		])
	})

	it('resumes a JSONL file by Range', async () => {
		const { transfer, url } = await setup(
			bytesOf('{"a":1}\n{"a":2}\n{"a":3}\n'),
		)
		const trail = createMemoryTrail<SourceValues>()

		const result = await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'jsonl',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(trail.sink)
				.resumeFrom({
					byte_offset: 8,
					row_number: 2,
				})
		})

		expect(result.total).toBe(2)
		expect(trail.records.get(2)?.row_values).toEqual({
			a: 2,
		})
		expect(server?.ranges).toEqual([
			'bytes=8-',
		])
	})
})

describe('import: size ceiling', () => {
	it('refuses a file whose announced size is above maxFileSize', async () => {
		const { transfer, url } = await setup(numberedCsv(50))
		const trail = createMemoryTrail<SourceValues>()

		const failure = await transfer
			.import((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(trail.sink)
					.maxFileSize(100)
			})
			.catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(FileTooLargeError)
		expect(failureCodeOf(failure)).toBe('file_too_large')
		expect(trail.writes).toEqual([])
	})

	it('stops a body of unknown size once it passes maxFileSize', async () => {
		server = await serveGenerated(async function* () {
			yield bytesOf('id\n')

			for (let index = 0; index < 2_000; index += 1) {
				yield bytesOf(`${index}\n`)
			}
		})

		const { close: closeModule, transfer } = await createTransfer()

		close = closeModule

		await expect(
			transfer.import((job) => {
				job
					.fromUrl(server?.url as string, {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(createMemoryTrail().sink)
					.maxFileSize(1_000)
			}),
		).rejects.toMatchObject({
			maxSizeBytes: 1_000,
		})
	})
})

describe('import: the job contract', () => {
	it.each([
		[
			'source_missing',
			(job: ImportJob) =>
				job.transform(keepRow).to(acceptAll).trail(createMemoryTrail().sink),
		],
		[
			'transform_missing',
			(job: ImportJob) =>
				job.fromUrl('https://x.test/f', {
					format: 'csv',
				}),
		],
		[
			'sink_missing',
			(job: ImportJob) =>
				job
					.fromUrl('https://x.test/f', {
						format: 'csv',
					})
					.transform(keepRow),
		],
		[
			'trail_missing',
			(job: ImportJob) =>
				job
					.fromUrl('https://x.test/f', {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll),
		],
		[
			'batch_size_invalid',
			(job: ImportJob) => job.batchSize(0),
		],
		[
			'resume_invalid',
			(job: ImportJob) =>
				job
					.fromUrl('https://x.test/f', {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(createMemoryTrail().sink)
					.rowOffset(-1),
		],
		[
			'resume_invalid',
			(job: ImportJob) =>
				job
					.fromUrl('https://x.test/f', {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(createMemoryTrail().sink)
					.rowOffset(5)
					.resumeFrom(3),
		],
	])('refuses a job with %s', async (problem, configure) => {
		const { close: closeModule, transfer } = await createTransfer()

		close = closeModule

		await expect(transfer.import(configure)).rejects.toMatchObject({
			problem,
		})
	})

	it('refuses a sink that rejects a row it was not given', async () => {
		const { transfer, url } = await setup(numberedCsv(2))

		await expect(
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.transform(keepRow)
					.to({
						write: async () => [
							{
								errors: [
									{
										code: 'x',
										column: null,
									},
								],
								row_number: 99,
							},
						],
					})
					.trail(createMemoryTrail().sink)
			}),
		).rejects.toMatchObject({
			problem: 'rejection_unknown_row',
		})
	})

	it('refuses a transform that answers for another row', async () => {
		const { transfer, url } = await setup(numberedCsv(1))

		await expect(
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.transform((values, context) =>
						rowSucceeded(values, {
							...context,
							row_number: context.row_number + 1,
						}),
					)
					.to(acceptAll)
					.trail(createMemoryTrail().sink)
			}),
		).rejects.toMatchObject({
			problem: 'row_number_mismatch',
		})
	})

	it('refuses a byte offset for JSON, and a bad resume position', async () => {
		const transfer = await createTransfer()

		close = transfer.close

		await expect(
			transfer.reader
				.open('https://x.test/f', {
					format: 'json',
					resume: {
						byte_offset: 10,
						row_number: 2,
					},
				})
				.stream()
				.next(),
		).rejects.toMatchObject({
			problem: 'format_unseekable',
		})
		await expect(
			transfer.reader
				.open('https://x.test/f', {
					format: 'csv',
					resume: {
						byte_offset: -1,
						row_number: 2,
					},
				})
				.stream()
				.next(),
		).rejects.toMatchObject({
			problem: 'resume_invalid',
		})
	})

	it('refuses a format the module does not register', async () => {
		const transfer = await createTransfer({
			formats: [
				csvFormat(),
			],
		})

		close = transfer.close

		expect(() =>
			transfer.reader.open('https://x.test/f', {
				format: 'jsonl',
			}),
		).toThrow(FileFormatNotSupportedError)
	})
})

describe('import: a file that breaks off', () => {
	it('records the rows already read before the error goes on', async () => {
		const rows = Array.from(
			{
				length: 20_000,
			},
			(_, index) => `${index + 1},n`,
		)
		const { transfer, url } = await setup(
			bytesOf(`id,note\n${rows.join('\n')}\n9999,"unclosed\n`),
			{
				chunkSize: 1024,
			},
		)
		const trail = createMemoryTrail<SourceValues>()

		await expect(
			transfer.import((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.transform(keepRow)
					.to(acceptAll)
					.trail(trail.sink)
					.batchSize(700)
			}),
		).rejects.toMatchObject({
			problem: 'unclosed_quote',
		})
		expect(trail.records.size).toBeGreaterThan(19_000)
		expect(trail.writes.at(-1)).toBeLessThan(700)
	})

	it('keeps the size ceiling for JSON, and reports the bytes read', async () => {
		const rows = Array.from(
			{
				length: 300,
			},
			(_, id) => ({
				id,
			}),
		)
		const bytes = bytesOf(JSON.stringify(rows))
		const { transfer, url } = await setup(bytes)
		const progress: Progress[] = []

		await transfer.import((job) => {
			job
				.fromUrl(url, {
					format: 'json',
				})
				.transform(keepRow)
				.to(acceptAll)
				.trail(createMemoryTrail().sink)
				.onProgress((p) => {
					progress.push(p)
				})
		})

		expect(progress.at(-1)?.bytes).toBe(bytes.byteLength)

		const unsized = await serveGenerated(async function* () {
			yield bytes
		})

		try {
			await expect(
				transfer.import((job) => {
					job
						.fromUrl(unsized.url, {
							format: 'json',
						})
						.transform(keepRow)
						.to(acceptAll)
						.trail(createMemoryTrail().sink)
						.maxFileSize(100)
				}),
			).rejects.toBeInstanceOf(FileTooLargeError)
		} finally {
			await unsized.close()
		}
	})
})

describe('FileReaderService', () => {
	it('describes the file once its head is read', async () => {
		const bytes = numberedCsv(2)
		const { reader, url } = await setup(bytes)
		const file = reader.open(url, {
			format: 'csv',
		})

		expect(file.metadata()).toBeNull()

		const rows = await collect(file.stream())

		expect(rows).toHaveLength(2)
		expect(file.metadata()).toEqual({
			bom: false,
			data_offset: 8,
			delimiter: ',',
			encoding: 'utf-8',
			encoding_settled: false,
			format: 'csv',
			headers: [
				'id',
				'note',
			],
			size_bytes: bytes.byteLength,
			status: 200,
		})
	})

	it('describes the ranged read after a CSV resume', async () => {
		const bytes = numberedCsv(3)
		const { reader, url } = await setup(bytes)
		const offset = bytesOf('id,note\n1,"note 1"\n').byteLength
		const file = reader.open(url, {
			format: 'csv',
			resume: {
				byte_offset: offset,
				row_number: 2,
			},
		})
		const rows = await collect(file.stream())

		expect(rows.map((row) => row.row_number)).toEqual([
			2,
			3,
		])
		expect(file.metadata()).toMatchObject({
			headers: [
				'id',
				'note',
			],
			status: 206,
		})
		expect(file.bytesRead()).toBe(bytes.byteLength - offset)
	})

	it('cancels the body when the reader stops early', async () => {
		const { reader, url } = await setup(numberedCsv(5_000), {
			chunkSize: 512,
		})
		const spy = vi.fn()

		for await (const row of reader
			.open(url, {
				format: 'csv',
			})
			.stream()) {
			spy(row.row_number)

			if (row.row_number === 3) {
				break
			}
		}

		expect(spy).toHaveBeenCalledTimes(3)
	})
})
