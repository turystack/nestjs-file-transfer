import { FileMalformedError } from '@/file-transfer.errors.js'
import type { FileEncoding } from '@/file-transfer.types.js'

/** Joins chunks into one array. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
	if (chunks.length === 1 && chunks[0]) {
		return chunks[0]
	}

	let length = 0

	for (const chunk of chunks) {
		length += chunk.byteLength
	}

	const joined = new Uint8Array(length)
	let at = 0

	for (const chunk of chunks) {
		joined.set(chunk, at)
		at += chunk.byteLength
	}

	return joined
}

/** The encoding of a file and the length of its BOM, from its first bytes. */
export type DetectedEncoding = {
	bom_length: number
	encoding: FileEncoding
}

const UTF8_BOM = [
	0xef,
	0xbb,
	0xbf,
]

/**
 * Decides the encoding from the first bytes, trusting nothing the browser
 * said: a UTF-8 or UTF-16LE BOM names it; without one, bytes that decode as
 * UTF-8 are UTF-8, and anything else is Windows-1252 (a spreadsheet saved as
 * plain "CSV"). A UTF-16BE file is refused.
 */
export function detectEncoding(sample: Uint8Array): DetectedEncoding {
	const startsWithUtf8Bom = UTF8_BOM.every(
		(byte, index) => sample[index] === byte,
	)

	if (startsWithUtf8Bom) {
		return {
			bom_length: 3,
			encoding: 'utf-8',
		}
	}

	if (sample[0] === 0xff && sample[1] === 0xfe) {
		return {
			bom_length: 2,
			encoding: 'utf-16le',
		}
	}

	if (sample[0] === 0xfe && sample[1] === 0xff) {
		throw new FileMalformedError('encoding_not_supported')
	}

	const decodesAsUtf8 = isUtf8(sample)

	return {
		bom_length: 0,
		encoding: decodesAsUtf8 ? 'utf-8' : 'windows-1252',
	}
}

/**
 * The length of a UTF-8 BOM at the head of a file that must be UTF-8 (JSON,
 * JSONL); a UTF-16 BOM is refused. Bytes that are not UTF-8 further on are
 * caught where they are decoded.
 */
export function utf8BomLength(sample: Uint8Array): number {
	if (
		(sample[0] === 0xff && sample[1] === 0xfe) ||
		(sample[0] === 0xfe && sample[1] === 0xff)
	) {
		throw new FileMalformedError('encoding_not_supported')
	}

	const startsWithUtf8Bom = UTF8_BOM.every(
		(byte, index) => sample[index] === byte,
	)

	return startsWithUtf8Bom ? 3 : 0
}

/** Whether the bytes decode as UTF-8; a sequence cut at the end still counts. */
function isUtf8(sample: Uint8Array): boolean {
	try {
		new TextDecoder('utf-8', {
			fatal: true,
		}).decode(sample, {
			stream: true,
		})

		return true
	} catch {
		return false
	}
}

/** The first bytes of a stream, and the whole stream again, sample included. */
export type Sampled = {
	chunks: AsyncIterable<Uint8Array>
	sample: Uint8Array
}

/**
 * Reads chunks until `size` bytes (or the end) are in hand, without losing
 * them: the returned `chunks` yields the sampled ones first, then the rest.
 */
export async function sampleBytes(
	source: AsyncIterable<Uint8Array>,
	size: number,
): Promise<Sampled> {
	const iterator = source[Symbol.asyncIterator]()
	const held: Uint8Array[] = []
	let length = 0
	let done = false

	while (length < size) {
		const next = await iterator.next()

		if (next.done) {
			done = true
			break
		}

		held.push(next.value)
		length += next.value.byteLength
	}

	async function* replay(): AsyncGenerator<Uint8Array> {
		try {
			for (const chunk of held.splice(0)) {
				yield chunk
			}

			while (!done) {
				const next = await iterator.next()

				if (next.done) {
					done = true
					break
				}

				yield next.value
			}
		} finally {
			if (!done) {
				await iterator.return?.()
			}
		}
	}

	return {
		chunks: replay(),
		sample: concatBytes(held),
	}
}

/** Drops the first `count` bytes of a stream. */
export async function* skipBytes(
	source: AsyncIterable<Uint8Array>,
	count: number,
): AsyncGenerator<Uint8Array> {
	let left = count

	for await (const chunk of source) {
		if (left >= chunk.byteLength) {
			left -= chunk.byteLength
			continue
		}

		yield left > 0 ? chunk.subarray(left) : chunk
		left = 0
	}
}

/** Windows-1252 at 0x80–0x9F, where it differs from Latin-1. */
const WINDOWS_1252_HIGH = [
	0x20ac,
	0x81,
	0x201a,
	0x192,
	0x201e,
	0x2026,
	0x2020,
	0x2021,
	0x2c6,
	0x2030,
	0x160,
	0x2039,
	0x152,
	0x8d,
	0x17d,
	0x8f,
	0x90,
	0x2018,
	0x2019,
	0x201c,
	0x201d,
	0x2022,
	0x2013,
	0x2014,
	0x2dc,
	0x2122,
	0x161,
	0x203a,
	0x153,
	0x9d,
	0x17e,
	0x178,
]

/**
 * Decodes Windows-1252. Node's `TextDecoder('windows-1252')` decodes as
 * Latin-1 — `€` (0x80) comes out as U+0080 — so the 32 bytes where the two
 * differ are mapped here.
 */
export function decodeWindows1252(bytes: Uint8Array): string {
	let text = ''

	for (let at = 0; at < bytes.byteLength; at += 8192) {
		const codes = Array.from(bytes.subarray(at, at + 8192), (byte) =>
			byte >= 0x80 && byte <= 0x9f
				? (WINDOWS_1252_HIGH[byte - 0x80] as number)
				: byte,
		)

		text += String.fromCharCode(...codes)
	}

	return text
}

/** A whole-buffer decoder for an encoding the reader detects. */
export function decoderFor(
	encoding: FileEncoding,
): (bytes: Uint8Array) => string {
	if (encoding === 'windows-1252') {
		return decodeWindows1252
	}

	const decoder = new TextDecoder(encoding)

	return (bytes) => decoder.decode(bytes)
}
