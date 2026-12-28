import type { HttpClientOptions } from '@turystack/nestjs-http'

import {
	DEFAULT_BATCH_SIZE,
	DEFAULT_MAX_ROW_BYTES,
	DEFAULT_PART_SIZE,
	MIN_PART_SIZE,
} from '@/file-transfer.constants.js'
import { FileFormatNotSupportedError } from '@/file-transfer.errors.js'
import type {
	DataTransferFormat,
	FileFormatHandler,
	FileTransferModuleOptions,
} from '@/file-transfer.types.js'

/** The module options, validated and with their defaults. */
export type ResolvedOptions = {
	batchSize: number
	formats: ReadonlyMap<DataTransferFormat, FileFormatHandler>
	maxRowBytes: number
	partSize: number
}

/**
 * The lib's http client before the app's options: absolute `https` URLs
 * only (presigned URLs vary by host), private hosts blocked, retry on `GET`
 * (until the headers) and `PUT` (a part is idempotent by number), and a
 * minute per attempt — a part is 8 MiB.
 */
export const DEFAULT_HTTP_OPTIONS: HttpClientOptions = {
	absoluteUrls: {
		protocols: [
			'https',
		],
	},
	retry: {
		methods: [
			'GET',
			'PUT',
		],
	},
	timeout: 60_000,
}

/** The app's http options over the defaults, section by section. */
export function httpOptionsOf(
	http: HttpClientOptions | undefined,
): HttpClientOptions {
	return {
		...DEFAULT_HTTP_OPTIONS,
		...http,
	}
}

const isPositiveInteger = (value: number): boolean => {
	const isInteger = Number.isInteger(value)

	return isInteger && value > 0
}

/** Validates the options at boot: a mistake fails the app, not a job. */
export function resolveOptions(
	options: FileTransferModuleOptions,
): ResolvedOptions {
	const formats = new Map<DataTransferFormat, FileFormatHandler>()

	for (const handler of options.formats) {
		const registered = formats.has(handler.format)

		if (registered) {
			throw new Error(
				`[FileTransferModule] format '${handler.format}' is registered twice`,
			)
		}

		formats.set(handler.format, handler)
	}

	if (formats.size === 0) {
		throw new Error(
			'[FileTransferModule] no format is registered — pass formats: [csvFormat(), …]',
		)
	}

	const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
	const partSize = options.partSize ?? DEFAULT_PART_SIZE
	const maxRowBytes = options.maxRowBytes ?? DEFAULT_MAX_ROW_BYTES

	const batchSizeValid = isPositiveInteger(batchSize)

	if (!batchSizeValid) {
		throw new Error('[FileTransferModule] batchSize must be a positive integer')
	}

	const partSizeIsInteger = Number.isInteger(partSize)

	if (!partSizeIsInteger || partSize < MIN_PART_SIZE) {
		throw new Error(
			`[FileTransferModule] partSize must be an integer of at least ${MIN_PART_SIZE} bytes (5 MiB)`,
		)
	}

	const maxRowBytesValid = isPositiveInteger(maxRowBytes)

	if (!maxRowBytesValid) {
		throw new Error(
			'[FileTransferModule] maxRowBytes must be a positive integer',
		)
	}

	return {
		batchSize,
		formats,
		maxRowBytes,
		partSize,
	}
}

/** The handler of a format, or `FileFormatNotSupportedError`. */
export function handlerFor(
	options: ResolvedOptions,
	format: DataTransferFormat,
): FileFormatHandler {
	const handler = options.formats.get(format)

	if (!handler) {
		throw new FileFormatNotSupportedError(format)
	}

	return handler
}
