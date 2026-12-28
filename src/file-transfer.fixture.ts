import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import { Test } from '@nestjs/testing'
import { getHttpClientToken } from '@turystack/nestjs-http'
import { createHttpTestingModule } from '@turystack/nestjs-http/testing'

import { FileReaderService } from '@/file-reader.service.js'
import { FILE_TRANSFER_HTTP_CLIENT } from '@/file-transfer.constants.js'
import { FileTransferModule } from '@/file-transfer.module.js'
import { httpOptionsOf } from '@/file-transfer.options.js'
import { FileTransferService } from '@/file-transfer.service.js'
import type { FileTransferModuleOptions } from '@/file-transfer.types.js'
import { FileWriterService } from '@/file-writer.service.js'
import { LOCAL_HTTP_OPTIONS } from '@/testing.js'

import { csvFormat } from '@/csv/index.js'
import { jsonFormat } from '@/json/index.js'
import { jsonlFormat } from '@/jsonl/index.js'

/** A local file server and what it was asked. */
export type FileServer = {
	close(): Promise<void>
	/** The `Range` header of every GET, `null` when absent. */
	ranges: (string | null)[]
	url: string
}

type ServeOptions = {
	/** Bytes per `write`, each followed by a pause, to force chunk boundaries. */
	chunkSize?: number
	/** Honour `Range` (206/416). Default true. */
	ranges?: boolean
}

const pause = () => new Promise((resolve) => setImmediate(resolve))

/** Waits for `drain`, or `close` when the client went away — whichever comes first. */
function drained(response: ServerResponse): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			response.off('drain', done)
			response.off('close', done)
			resolve()
		}

		response.once('drain', done)
		response.once('close', done)
	})
}

async function writeAll(
	response: ServerResponse,
	chunks: AsyncIterable<Uint8Array>,
): Promise<void> {
	for await (const chunk of chunks) {
		if (response.destroyed) {
			return
		}

		const accepted = response.write(chunk)

		if (!accepted) {
			await drained(response)
		}

		await pause()
	}

	response.end()
}

async function* sliced(
	bytes: Uint8Array,
	size: number,
): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < bytes.byteLength; at += size) {
		yield bytes.subarray(at, at + size)
	}
}

async function listen(
	handler: (request: IncomingMessage, response: ServerResponse) => void,
	ranges: (string | null)[],
): Promise<FileServer> {
	const server = createServer(handler)

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	return {
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
		ranges,
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/file?X-Amz-Signature=test`,
	}
}

/** Serves `bytes` at `url`, with `Range` support unless turned off. */
export function serveBytes(
	bytes: Uint8Array,
	options: ServeOptions = {},
): Promise<FileServer> {
	const ranges: (string | null)[] = []
	const chunkSize = options.chunkSize ?? 64 * 1024

	return listen((request, response) => {
		const range = request.headers.range ?? null

		ranges.push(range)

		const start = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0)

		if (range && options.ranges !== false) {
			if (start >= bytes.byteLength) {
				response
					.writeHead(416, {
						'content-range': `bytes */${bytes.byteLength}`,
					})
					.end()

				return
			}

			response.writeHead(206, {
				'content-length': String(bytes.byteLength - start),
				'content-range': `bytes ${start}-${bytes.byteLength - 1}/${bytes.byteLength}`,
			})
			void writeAll(response, sliced(bytes.subarray(start), chunkSize))

			return
		}

		response.writeHead(200, {
			'content-length': String(bytes.byteLength),
		})
		void writeAll(response, sliced(bytes, chunkSize))
	}, ranges)
}

/** Serves a generated body of unknown length (no `Range`, no `Content-Length`). */
export function serveGenerated(
	produce: () => AsyncIterable<Uint8Array>,
): Promise<FileServer> {
	const ranges: (string | null)[] = []

	return listen((request, response) => {
		ranges.push(request.headers.range ?? null)
		response.writeHead(200)
		void writeAll(response, produce())
	}, ranges)
}

/** Answers every GET with fixed headers and body. */
export function serveRaw(
	status: number,
	headers: Record<string, string>,
	body = '',
): Promise<FileServer> {
	const ranges: (string | null)[] = []

	return listen((request, response) => {
		ranges.push(request.headers.range ?? null)
		response.writeHead(status, headers).end(body)
	}, ranges)
}

/** Chunks of `size` bytes, for a format read without HTTP. */
export async function* chunksOf(
	bytes: Uint8Array,
	size: number,
): AsyncGenerator<Uint8Array> {
	yield* sliced(bytes, size)
}

export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
	const items: T[] = []

	for await (const item of source) {
		items.push(item)
	}

	return items
}

export const bytesOf = (text: string): Uint8Array =>
	new TextEncoder().encode(text)

export const textOf = (bytes: Uint8Array | undefined): string =>
	new TextDecoder().decode(bytes)

/**
 * The three services, from the module wired to the local servers. The http
 * client is the testing one, silent, with the real network let through for
 * the local servers.
 */
export async function createTransfer(
	options: Partial<FileTransferModuleOptions> = {},
) {
	const http = createHttpTestingModule({
		[FILE_TRANSFER_HTTP_CLIENT]: httpOptionsOf(LOCAL_HTTP_OPTIONS),
	})

	http.agent.enableNetConnect()

	const moduleRef = await Test.createTestingModule({
		imports: [
			FileTransferModule.register({
				formats: [
					csvFormat(),
					jsonFormat(),
					jsonlFormat(),
				],
				http: LOCAL_HTTP_OPTIONS,
				...options,
			}),
		],
	})
		.overrideProvider(getHttpClientToken(FILE_TRANSFER_HTTP_CLIENT))
		.useValue(http.client(FILE_TRANSFER_HTTP_CLIENT))
		.compile()

	return {
		close: async () => {
			await moduleRef.close()
			await http.close()
		},
		reader: moduleRef.get(FileReaderService),
		transfer: moduleRef.get(FileTransferService),
		writer: moduleRef.get(FileWriterService),
	}
}
