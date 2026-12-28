import { appendFileSync } from 'node:fs'
import v8 from 'node:v8'
import { runInNewContext } from 'node:vm'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	bytesOf,
	createTransfer,
	type FileServer,
	serveGenerated,
} from '@/file-transfer.fixture.js'
import { rowSucceeded } from '@/file-transfer.rows.js'
import type {
	DataSource,
	SourceValues,
	TrailSink,
	TransformContext,
} from '@/file-transfer.types.js'
import { type ObjectUploadServer, startObjectUploadServer } from '@/testing.js'

/*
 * Memory stays flat whatever the file's size: a file several times larger
 * than the bound goes through, and the heap plus the buffers never grow past
 * it. 256 MB by default (FILE_TRANSFER_MEMORY_MB to change it); the roadmap's
 * 1 GB runs the same code, only longer.
 */
const MB = 1024 * 1024
const FILE_MB = Number(process.env.FILE_TRANSFER_MEMORY_MB ?? 256)
/*
 * Live growth on a 256 MB file, up and down with no trend: import 0–33 MB,
 * export 13–73 MB
 * (one part buffer, the PUT in flight, and the fake storage reading it in
 * the same process). A leak of the rows would be the file's size.
 */
const IMPORT_BOUND_MB = 64
const EXPORT_BOUND_MB = 96
const ROW_BYTES = 1024
const ROWS = (FILE_MB * MB) / ROW_BYTES

/** One CSV row of exactly ROW_BYTES bytes. */
function csvRow(id: number): string {
	const head = `${id},`

	return `${head}${'x'.repeat(ROW_BYTES - head.length - 1)}\n`
}

/** Rows as JSON or JSONL, ROW_BYTES each, in chunks of 64 rows. */
async function* generatedJson(lines: boolean): AsyncGenerator<Uint8Array> {
	if (!lines) {
		yield bytesOf('[')
	}

	const note = 'x'.repeat(ROW_BYTES - 32)

	for (let id = 1; id <= ROWS; id += 64) {
		let chunk = ''

		for (let at = id; at < id + 64 && at <= ROWS; at += 1) {
			const row = JSON.stringify({
				id: at,
				note,
			})

			chunk += lines ? `${row}\n` : `${at === 1 ? '' : ','}${row}`
		}

		yield bytesOf(chunk)
	}

	if (!lines) {
		yield bytesOf(']')
	}
}

async function* generatedCsv(): AsyncGenerator<Uint8Array> {
	yield bytesOf('id,note\n')

	const perChunk = 64

	for (let id = 1; id <= ROWS; id += perChunk) {
		let chunk = ''

		for (let at = id; at < id + perChunk && at <= ROWS; at += 1) {
			chunk += csvRow(at)
		}

		yield bytesOf(chunk)
	}
}

/**
 * The collector, reached without restarting the worker with `--expose-gc`:
 * live memory is what is left after a collection, not what V8 has not swept
 * yet.
 */
v8.setFlagsFromString('--expose-gc')

const collect = runInNewContext('gc') as () => void

/**
 * The peak of live heap + array buffers, measured after a collection every
 * tenth batch.
 */
function memoryProbe() {
	const live = () => {
		collect()

		const usage = process.memoryUsage()

		return usage.heapUsed + usage.arrayBuffers
	}
	const baseline = live()
	const samples: number[] = []
	let batches = 0

	return {
		/** Samples every 250 ms while `work` runs — for a split, which has no batches. */
		during: async <T>(work: Promise<T>): Promise<T> => {
			const timer = setInterval(() => {
				samples.push(live())
			}, 250)

			try {
				return await work
			} finally {
				clearInterval(timer)
			}
		},
		growthMb: () => (Math.max(baseline, ...samples) - baseline) / MB,
		report: (label: string) => {
			const file = process.env.FILE_TRANSFER_MEMORY_REPORT

			if (file) {
				appendFileSync(
					file,
					`${JSON.stringify({
						file_mb: FILE_MB,
						label,
						samples_mb: samples.map((sample) =>
							Math.round((sample - baseline) / MB),
						),
					})}\n`,
				)
			}
		},
		sample: () => {
			batches += 1

			if (batches % 10 === 0) {
				samples.push(live())
			}
		},
	}
}

function keepRow(values: SourceValues, context: TransformContext) {
	return rowSucceeded(values, context)
}

/** Counts records without holding them. */
function countingTrail(): {
	count: () => number
	sink: TrailSink<unknown>
} {
	let count = 0

	return {
		count: () => count,
		sink: {
			write: async (records) => {
				count += records.length
			},
		},
	}
}

let server: FileServer
let storage: ObjectUploadServer
let services: Awaited<ReturnType<typeof createTransfer>>

beforeAll(async () => {
	server = await serveGenerated(generatedCsv)
	storage = await startObjectUploadServer({
		keepBytes: false,
	})
	services = await createTransfer()
})

afterAll(async () => {
	await services.close()
	await server.close()
	await storage.close()
})

describe(`memory: a ${FILE_MB} MB file`, () => {
	it('imports in constant memory', async () => {
		const probe = memoryProbe()
		const trail = countingTrail()

		const result = await services.transfer.import((job) => {
			job
				.fromUrl(server.url, {
					format: 'csv',
				})
				.transform(keepRow)
				.to({
					write: async () => [],
				})
				.trail(trail.sink)
				.batchSize(1_000)
				.onProgress(probe.sample)
		})

		expect(result.total).toBe(ROWS)
		expect(trail.count()).toBe(ROWS)
		probe.report('import')
		expect(probe.growthMb()).toBeLessThan(IMPORT_BOUND_MB)
	}, 300_000)

	it('exports in constant memory', async () => {
		const probe = memoryProbe()
		const source: DataSource<number> = {
			stream: async function* ({ resume_from }) {
				for (let id = resume_from; id <= ROWS; id += 1) {
					yield id
				}
			},
		}

		const result = await services.transfer.export((job) => {
			job
				.from(source)
				.transform((id, context) =>
					rowSucceeded(
						{
							id,
							note: 'y'.repeat(ROW_BYTES - 16),
						},
						context,
					),
				)
				.toUpload(storage.port, {
					format: 'jsonl',
				})
				.trail(countingTrail().sink)
				.batchSize(1_000)
				.onProgress(probe.sample)
		})

		expect(result.upload.size_bytes).toBeGreaterThan(FILE_MB * MB)
		probe.report('export')
		expect(probe.growthMb()).toBeLessThan(EXPORT_BOUND_MB)
	}, 300_000)

	it.each([
		'json',
		'jsonl',
	] as const)(
		'splits %s in constant memory',
		async (format) => {
			const source = await serveGenerated(() =>
				generatedJson(format === 'jsonl'),
			)
			const probe = memoryProbe()

			try {
				const result = await probe.during(
					services.transfer.split((job) => {
						job
							.fromUrl(source.url, {
								format,
							})
							.rows(ROWS / 4)
							.toUpload(storage.port)
					}),
				)

				expect(result.total).toBe(ROWS)
				expect(result.chunks).toHaveLength(4)
				probe.report(`split ${format}`)
				expect(probe.growthMb()).toBeLessThan(EXPORT_BOUND_MB)
			} finally {
				await source.close()
			}
		},
		300_000,
	)
})
