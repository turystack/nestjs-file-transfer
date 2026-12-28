import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileTooLargeError } from '@/file-transfer.errors.js'
import {
	bytesOf,
	createTransfer,
	type FileServer,
	serveBytes,
	textOf,
} from '@/file-transfer.fixture.js'
import type { SplitJob } from '@/file-transfer.jobs.js'
import { rowSucceeded } from '@/file-transfer.rows.js'
import type {
	DataTransferFormat,
	SourceValues,
	TransformContext,
} from '@/file-transfer.types.js'
import {
	createMemoryTrail,
	type ObjectUploadServer,
	startObjectUploadServer,
} from '@/testing.js'

let storage: ObjectUploadServer
let servers: FileServer[] = []
let services: Awaited<ReturnType<typeof createTransfer>>

beforeEach(async () => {
	storage = await startObjectUploadServer()
	services = await createTransfer()
})

afterEach(async () => {
	await services.close()
	await storage.close()

	for (const server of servers) {
		await server.close()
	}

	servers = []
})

async function serve(bytes: Uint8Array, chunkSize = 9): Promise<string> {
	const server = await serveBytes(bytes, {
		chunkSize,
	})

	servers.push(server)

	return server.url
}

function keepRow(values: SourceValues, context: TransformContext) {
	return rowSucceeded(values, context)
}

/** Imports a file, returning its records by row number. */
async function importAll(
	url: string,
	format: DataTransferFormat,
	rowOffset = 0,
) {
	const trail = createMemoryTrail<SourceValues>()

	await services.transfer.import((job) => {
		job
			.fromUrl(url, {
				format,
			})
			.transform(keepRow)
			.to({
				write: async () => [],
			})
			.trail(trail.sink)
			.rowOffset(rowOffset)
	})

	return trail.records
}

const csvFile = bytesOf(
	'﻿id;note\r\n1;one\r\n2;"two\r\nlines"\r\n3\r\n4;four\r\n\r\n5;five\r\n6;six\r\n7;seven\r\n',
)

describe('split', () => {
	it('cuts a CSV at row boundaries, repeating BOM and header, and keeps every row', async () => {
		const url = await serve(csvFile)

		const result = await services.transfer.split((job) => {
			job
				.fromUrl(url, {
					format: 'csv',
				})
				.rows(3)
				.toUpload(storage.port, {
					file_name: (index) => `part-${index}.csv`,
				})
		})

		expect(result.total).toBe(7)
		expect(
			result.chunks.map((chunk) => [
				chunk.row_offset,
				chunk.rows,
			]),
		).toEqual([
			[
				0,
				3,
			],
			[
				3,
				3,
			],
			[
				6,
				1,
			],
		])
		expect(result.chunks[0]?.key).toBe('results/1/part-0.csv')

		const second = storage.objects.get(result.chunks[1]?.key as string)?.bytes

		expect([
			...(second ?? new Uint8Array(0)).subarray(0, 3),
		]).toEqual([
			0xef,
			0xbb,
			0xbf,
		])
		expect(textOf(second)).toBe('id;note\r\n4;four\r\n\r\n5;five\r\n6;six\r\n')
		expect(result.chunks[1]?.size_bytes).toBe(second?.byteLength)

		const whole = await importAll(url, 'csv')
		const pieces = new Map()

		for (const chunk of result.chunks) {
			const chunkUrl = await serve(
				storage.objects.get(chunk.key)?.bytes as Uint8Array,
			)

			for (const [row, record] of await importAll(
				chunkUrl,
				'csv',
				chunk.row_offset,
			)) {
				pieces.set(row, record)
			}
		}

		expect(pieces).toEqual(whole)
		expect(whole.get(3)?.status).toBe('failed')
	})

	it('cuts a JSONL file into byte-exact pieces, bad lines included', async () => {
		const file = bytesOf('{"a":1}\n{oops\n\n{"a":3}\n[4]\n{"a":5}')
		const url = await serve(file)

		const result = await services.transfer.split((job) => {
			job
				.fromUrl(url, {
					format: 'jsonl',
				})
				.rows(2)
				.toUpload(storage.port)
		})
		const joined = result.chunks
			.map((chunk) => textOf(storage.objects.get(chunk.key)?.bytes))
			.join('')

		expect(result.chunks.map((chunk) => chunk.rows)).toEqual([
			2,
			2,
			1,
		])
		expect(joined).toBe(textOf(file))
		expect(storage.uploads.get('upload-1')?.content_type).toBe(
			'application/x-ndjson',
		)
	})

	it('refuses to carry a JSONL line it would have to hold whole', async () => {
		const url = await serve(
			bytesOf(`{"a":"${'z'.repeat(9 * 1024 * 1024)}"}\n{"a":1}\n`),
			64 * 1024,
		)
		const created = await createTransfer()

		try {
			await expect(
				created.transfer.split((job) => {
					job
						.fromUrl(url, {
							format: 'jsonl',
							maxRowBytes: 1024,
						})
						.rows(10)
						.toUpload(storage.port)
				}),
			).rejects.toMatchObject({
				problem: 'row_too_large',
			})
		} finally {
			await created.close()
		}
	})

	it('cuts a JSON array into arrays of the original elements', async () => {
		const url = await serve(
			bytesOf(
				JSON.stringify([
					{
						a: 1,
					},
					7,
					{
						a: 'ç',
					},
				]),
			),
		)

		const result = await services.transfer.split((job) => {
			job
				.fromUrl(url, {
					format: 'json',
				})
				.rows(2)
				.toUpload(storage.port)
		})

		expect(
			result.chunks.map((chunk) =>
				JSON.parse(textOf(storage.objects.get(chunk.key)?.bytes)),
			),
		).toEqual([
			[
				{
					a: 1,
				},
				7,
			],
			[
				{
					a: 'ç',
				},
			],
		])
	})

	it('aborts the chunk being written when the read fails', async () => {
		const url = await serve(csvFile)

		await expect(
			services.transfer.split((job) => {
				job
					.fromUrl(url, {
						format: 'csv',
					})
					.rows(100)
					.toUpload(storage.port)
					.maxFileSize(20)
			}),
		).rejects.toBeInstanceOf(FileTooLargeError)
	})

	it('aborts the open chunk when the body breaks off mid-file', async () => {
		const server = createServer((_request, response) => {
			response.writeHead(200)
			response.write(`a\n${'1\n'.repeat(40_000)}`)

			// Breaks off once the second chunk is open (the first closed at
			// 30 000 rows), however slow the machine: a fixed delay could fire
			// between the two, with no chunk open.
			const breakOff = setInterval(() => {
				if (storage.uploads.size === 2) {
					response.destroy()
				}
			}, 10)

			response.on('close', () => clearInterval(breakOff))
		})

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		servers.push({
			close: () =>
				new Promise<void>((resolve) => {
					server.closeAllConnections()
					server.close(() => resolve())
				}),
			ranges: [],
			url: '',
		})

		const { port } = server.address() as AddressInfo

		await expect(
			services.transfer.split((job) => {
				job
					.fromUrl(`http://127.0.0.1:${port}/file`, {
						format: 'csv',
					})
					.rows(30_000)
					.toUpload(storage.port)
			}),
		).rejects.toMatchObject({
			code: 'http.unreachable',
		})
		const uploads = [
			...storage.uploads.values(),
		]

		expect(uploads.every((upload) => upload.completed || upload.aborted)).toBe(
			true,
		)
		expect(uploads.filter((upload) => upload.aborted)).toHaveLength(1)
	})

	it.each([
		[
			'source_missing',
			(job: SplitJob) => job.rows(1),
		],
		[
			'sink_missing',
			(job: SplitJob) =>
				job.fromUrl('https://x.test/f', {
					format: 'csv',
				}),
		],
		[
			'rows_invalid',
			(job: SplitJob) =>
				job
					.fromUrl('https://x.test/f', {
						format: 'csv',
					})
					.toUpload(storage.port)
					.rows(0),
		],
	])('refuses a split with %s', async (problem, configure) => {
		await expect(services.transfer.split(configure)).rejects.toMatchObject({
			problem,
		})
	})
})
