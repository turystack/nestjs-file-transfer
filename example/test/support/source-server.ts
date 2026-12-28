import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * The bucket's GET, on 127.0.0.1: serves the files by key and honours
 * `Range: bytes=<start>-` as S3 does — 206 with `Content-Range`, or 416 with the
 * size in `Content-Range` past the end. Every request's range is kept, so a test
 * can see that a continuation read from its byte offset.
 */
export type SourceServer = {
	close(): Promise<void>
	files: Map<string, Uint8Array>
	/** The `Range` header of each GET, `null` for a whole read. */
	ranges: (string | null)[]
	urlOf(key: string): string
}

export async function startSourceServer(): Promise<SourceServer> {
	const files = new Map<string, Uint8Array>()
	const ranges: (string | null)[] = []

	const server = createServer(serve)

	function serve(request: IncomingMessage, response: ServerResponse): void {
		const key = decodeURIComponent(
			new URL(request.url ?? '/', 'http://local').pathname.slice(1),
		)
		const file = files.get(key)

		if (request.method !== 'GET' || !file) {
			response.writeHead(404).end()
			return
		}

		const range = request.headers.range ?? null

		ranges.push(range)

		if (range === null) {
			response
				.writeHead(200, {
					'content-length': String(file.byteLength),
				})
				.end(file)
			return
		}

		const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? Number.NaN)

		if (!Number.isInteger(start) || start >= file.byteLength) {
			response
				.writeHead(416, {
					'content-range': `bytes */${file.byteLength}`,
				})
				.end()
			return
		}

		response
			.writeHead(206, {
				'content-length': String(file.byteLength - start),
				'content-range': `bytes ${start}-${file.byteLength - 1}/${file.byteLength}`,
			})
			.end(file.subarray(start))
	}

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

	return {
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
		files,
		ranges,
		urlOf: (key) => `${base}/${encodeURIComponent(key)}?X-Amz-Signature=test`,
	}
}
