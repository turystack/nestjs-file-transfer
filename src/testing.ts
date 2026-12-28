import { createHash } from 'node:crypto'
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import { BadRequestError, NotFoundError } from '@turystack/exceptions'
import type { HttpClientOptions } from '@turystack/nestjs-http'

import { concatBytes } from '@/file-transfer.bytes.js'
import { MIN_PART_SIZE } from '@/file-transfer.constants.js'
import type {
	ObjectUploadPort,
	RowResult,
	TrailSink,
} from '@/file-transfer.types.js'

/**
 * The lib's http options for a test against a local server: plain `http`
 * and a loopback host, which the defaults refuse.
 */
export const LOCAL_HTTP_OPTIONS: HttpClientOptions = {
	absoluteUrls: {
		blockPrivateHosts: false,
		protocols: [
			'http',
		],
	},
	retry: {
		baseDelay: 0,
		methods: [
			'GET',
			'PUT',
		],
	},
}

/** A trail held in memory, upserting by `row_number` like the real table. */
export type MemoryTrail<T> = {
	/** Every record, by row number — the last write wins. */
	records: Map<number, RowResult<T>>
	sink: TrailSink<T>
	/** The size of each `write` call, in order. */
	writes: number[]
}

export function createMemoryTrail<T>(): MemoryTrail<T> {
	const records = new Map<number, RowResult<T>>()
	const writes: number[] = []

	return {
		records,
		sink: {
			write: async (batch) => {
				writes.push(batch.length)

				for (const record of batch) {
					records.set(record.row_number, record)
				}
			},
		},
		writes,
	}
}

/** One multipart upload the fake storage holds. */
export type FakeUpload = {
	aborted: boolean
	completed: boolean
	content_type: string
	file_name?: string
	key: string
	/** Each part received, by number: its size and MD5 (and bytes, when kept). */
	parts: Map<
		number,
		{
			bytes?: Uint8Array
			etag: string
			size: number
		}
	>
}

/** A local stand-in for S3 multipart, behind an {@link ObjectUploadPort}. */
export type ObjectUploadServer = {
	close(): Promise<void>
	/** Completed objects by key: their bytes when kept, always their size. */
	objects: Map<
		string,
		{
			bytes?: Uint8Array
			size: number
		}
	>
	port: ObjectUploadPort
	/** Every upload, by `upload_id`. */
	uploads: Map<string, FakeUpload>
	/** Base URL of the server. */
	url: string
}

function readRequest(request: IncomingMessage): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = []

		request.on('data', (chunk: Buffer) => chunks.push(chunk))
		request.on('end', () => resolve(concatBytes(chunks)))
		request.on('error', reject)
	})
}

/**
 * Starts a fake multipart storage on 127.0.0.1: `signPart` gives a URL on it,
 * a PUT there stores the part and answers its `ETag`, and `complete` applies
 * S3's rules — parts sorted, every part but the last at least 5 MiB
 * (`EntityTooSmall`). `keepBytes: false` keeps only sizes and digests, for a
 * file of hundreds of MB.
 */
export async function startObjectUploadServer(
	options: { keepBytes?: boolean } = {},
): Promise<ObjectUploadServer> {
	const keepBytes = options.keepBytes ?? true
	const uploads = new Map<string, FakeUpload>()
	const objects = new Map<
		string,
		{
			bytes?: Uint8Array
			size: number
		}
	>()
	let next = 0

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		const match = /^\/parts\/([^/]+)\/(\d+)/.exec(request.url ?? '')
		const upload = match ? uploads.get(match[1] as string) : undefined

		if (request.method !== 'PUT' || !match || !upload || upload.aborted) {
			response.writeHead(404).end()

			return
		}

		const bytes = await readRequest(request)
		const etag = `"${createHash('md5').update(bytes).digest('hex')}"`

		upload.parts.set(Number(match[2]), {
			...(keepBytes && {
				bytes,
			}),
			etag,
			size: bytes.byteLength,
		})
		response
			.writeHead(200, {
				etag,
			})
			.end()
	}

	const server = createServer((request, response) => {
		handle(request, response).catch(() => response.writeHead(500).end())
	})

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const uploadOf = (upload_id: string): FakeUpload => {
		const upload = uploads.get(upload_id)

		if (!upload) {
			throw new NotFoundError(
				'No such upload.',
				undefined,
				'testing.no_such_upload',
			)
		}

		return upload
	}

	const port: ObjectUploadPort = {
		abort: async ({ upload_id }) => {
			const upload = uploadOf(upload_id)

			upload.aborted = true
			upload.parts.clear()
		},
		complete: async ({ parts, upload_id }) => {
			const upload = uploadOf(upload_id)
			const sorted = [
				...parts,
			].sort((a, b) => a.part_number - b.part_number)
			const stored = sorted.map((part) => {
				const held = upload.parts.get(part.part_number)

				if (!held || held.etag !== part.etag) {
					throw new BadRequestError(
						'Invalid part.',
						undefined,
						'testing.invalid_part',
					)
				}

				return held
			})

			for (const part of stored.slice(0, -1)) {
				if (part.size < MIN_PART_SIZE) {
					throw new BadRequestError(
						'A part is too small.',
						undefined,
						'testing.entity_too_small',
					)
				}
			}

			const size = stored.reduce((sum, part) => sum + part.size, 0)

			upload.completed = true
			objects.set(upload.key, {
				...(keepBytes && {
					bytes: concatBytes(
						stored.map((part) => part.bytes ?? new Uint8Array(0)),
					),
				}),
				size,
			})

			return {
				size_bytes: size,
			}
		},
		create: async ({ content_type, file_name }) => {
			next += 1

			const upload_id = `upload-${next}`
			const key = `results/${next}/${file_name ?? 'file'}`

			uploads.set(upload_id, {
				aborted: false,
				completed: false,
				content_type,
				...(file_name !== undefined && {
					file_name,
				}),
				key,
				parts: new Map(),
			})

			return {
				key,
				upload_id,
			}
		},
		signPart: async ({ part_number, upload_id }) => ({
			url: `${url}/parts/${upload_id}/${part_number}?X-Amz-Signature=test`,
		}),
	}

	return {
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
		objects,
		port,
		uploads,
		url,
	}
}
