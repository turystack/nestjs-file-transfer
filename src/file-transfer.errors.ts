import {
	BadGatewayError,
	InternalServerError,
	isAppError,
	UnprocessableEntityError,
} from '@turystack/exceptions'

import type {
	DataTransferFailureCode,
	DataTransferFormat,
} from '@/file-transfer.types.js'

/*
 * Each class carries the stable code `file_transfer.<name>` on its instance
 * `code` (and as the class' static `code`) and a fixed human `message`,
 * keeping its category's status and `instanceof`. `AppErrorTransform` answers
 * them as `{ status_code, code, message }`. What an operator needs — the
 * format, the sizes, the offset, the problem — sits on plain fields, written
 * to the log line and never to the body. No class keeps a URL: a presigned
 * URL carries its signature in the query.
 */

/** The job asked for a format no handler in `FileTransferModule` reads or writes. HTTP 422. */
export class FileFormatNotSupportedError extends UnprocessableEntityError {
	static readonly code = 'file_transfer.format_not_supported'

	/** The format asked for — for the log line, not the API body. */
	readonly format: string

	constructor(format: DataTransferFormat | string) {
		super(
			'This file format is not supported.',
			undefined,
			FileFormatNotSupportedError.code,
		)
		this.format = format
	}
}

/**
 * The file is above the size the job allows: the source announced or sent
 * more bytes than `maxFileSize`, or the export wrote more. HTTP 422. The job
 * closes `failed` with `failure_code: 'file_too_large'`.
 */
export class FileTooLargeError extends UnprocessableEntityError {
	static readonly code = 'file_transfer.file_too_large'

	/** The ceiling, in bytes — for the log line, not the API body. */
	readonly maxSizeBytes: number

	/** The size reached or announced when the ceiling was crossed. */
	readonly sizeBytes: number

	constructor(maxSizeBytes: number, sizeBytes: number) {
		super('The file is too large.', undefined, FileTooLargeError.code)
		this.maxSizeBytes = maxSizeBytes
		this.sizeBytes = sizeBytes
	}
}

/** Why a byte-range resume could not continue. */
export type FileRangeProblem = 'offset_beyond_size' | 'range_mismatch'

/**
 * The source cannot serve the byte range a resume asked for: it answered a
 * range that starts elsewhere (`range_mismatch`), or the file is shorter than
 * the offset (`offset_beyond_size` — it changed since the last invocation).
 * HTTP 502. A source that ignores `Range` and sends the whole file is not
 * this error: the reader skips the bytes already read.
 */
export class FileRangeNotSupportedError extends BadGatewayError {
	static readonly code = 'file_transfer.range_not_supported'

	/** The byte offset asked for — for the log line, not the API body. */
	readonly offset: number

	readonly problem: FileRangeProblem

	constructor(offset: number, problem: FileRangeProblem) {
		super(
			'The file cannot be resumed from where it stopped.',
			undefined,
			FileRangeNotSupportedError.code,
		)
		this.offset = offset
		this.problem = problem
	}
}

/** What made a file unreadable as a whole. */
export type FileMalformedProblem =
	| 'duplicate_header'
	| 'encoding_not_supported'
	| 'invalid_csv'
	| 'invalid_json'
	| 'no_header'
	| 'row_too_large'
	| 'unclosed_quote'

/**
 * The file cannot be read past a point: an unclosed quote swallows the rest
 * of a CSV, a JSON syntax error ends the array, a CSV row above `maxRowBytes`
 * cannot be held. HTTP 422. A row that is merely invalid is not this error —
 * it becomes a `failed` record and the reading goes on.
 */
export class FileMalformedError extends UnprocessableEntityError {
	static readonly code = 'file_transfer.file_malformed'

	readonly problem: FileMalformedProblem

	constructor(problem: FileMalformedProblem) {
		super('The file could not be read.', undefined, FileMalformedError.code)
		this.problem = problem
	}
}

/** The calling code broke the job's contract. */
export type FileTransferJobProblem =
	| 'batch_size_invalid'
	| 'columns_missing'
	| 'errors_empty'
	| 'format_unseekable'
	| 'max_file_size_invalid'
	| 'part_size_invalid'
	| 'parts_exhausted'
	| 'rejection_unknown_row'
	| 'resume_invalid'
	| 'rows_invalid'
	| 'row_number_mismatch'
	| 'sink_missing'
	| 'source_missing'
	| 'trail_missing'
	| 'transform_missing'
	| 'upload_completed'

/**
 * A job built or fed against its contract — no source, no trail, a sink that
 * rejects a row it was not given, a transform that returns another row's
 * number. HTTP 500: our code composed it, not the caller of our API.
 */
export class FileTransferInvalidJobError extends InternalServerError {
	static readonly code = 'file_transfer.invalid_job'

	readonly problem: FileTransferJobProblem

	constructor(problem: FileTransferJobProblem) {
		super(
			'The file transfer job is misconfigured.',
			undefined,
			FileTransferInvalidJobError.code,
		)
		this.problem = problem
	}
}

/**
 * An export stopped at its deadline several invocations in a row without
 * uploading a part: each produced less than 5 MiB, which S3 cannot take as
 * a part that is not the last, so the next invocation would start over
 * again. HTTP 500 — give the invocation more time or a faster source.
 */
export class FileExportStalledError extends InternalServerError {
	static readonly code = 'file_transfer.export_stalled'

	/** Invocations in a row without a part — for the log line. */
	readonly invocations: number

	constructor(invocations: number) {
		super(
			'The export is not making progress.',
			undefined,
			FileExportStalledError.code,
		)
		this.invocations = invocations
	}
}

/**
 * The storage answered a part's PUT without an `ETag`, which the completion
 * needs. HTTP 502. A browser PUT sees it only when the bucket's CORS exposes
 * it; the worker's server-side PUT always should.
 */
export class FileUploadEtagMissingError extends BadGatewayError {
	static readonly code = 'file_transfer.etag_missing'

	readonly partNumber: number

	constructor(partNumber: number) {
		super(
			'The storage did not confirm a part of the file.',
			undefined,
			FileUploadEtagMissingError.code,
		)
		this.partNumber = partNumber
	}
}

/**
 * An export failed and aborting its multipart upload failed too: the parts
 * stay until the bucket's `AbortIncompleteMultipartUpload` rule drops them.
 * HTTP 500. `failure` is the code of what failed the export (or its class
 * name), `abortFailure` the abort's — both for the log line.
 */
export class FileUploadAbortFailedError extends InternalServerError {
	static readonly code = 'file_transfer.upload_abort_failed'

	readonly abortFailure: string

	readonly failure: string

	constructor(failure: unknown, abortFailure: unknown) {
		super(
			'The file transfer failed and its partial upload was not discarded.',
			undefined,
			FileUploadAbortFailedError.code,
		)
		this.failure = codeOf(failure)
		this.abortFailure = codeOf(abortFailure)
	}
}

/** An error's stable code, or its class name when it has none. */
function codeOf(error: unknown): string {
	const isKnownAppError = isAppError(error)

	if (isKnownAppError) {
		return error.code
	}

	return error instanceof Error ? error.name : 'unknown'
}

/**
 * The `failure_code` a job closes with after `error`: `file_too_large` when
 * the size ceiling failed it, `processing_error` for anything else.
 */
export function failureCodeOf(error: unknown): DataTransferFailureCode {
	if (
		error instanceof FileTooLargeError ||
		(error instanceof FileUploadAbortFailedError &&
			error.failure === FileTooLargeError.code)
	) {
		return 'file_too_large'
	}

	return 'processing_error'
}

/**
 * Aborts an upload after `error` failed it, then rethrows `error`. When the
 * abort fails too, both are reported as {@link FileUploadAbortFailedError}.
 */
export async function abortAndRethrow(
	error: unknown,
	abort: () => Promise<void>,
): Promise<never> {
	try {
		await abort()
	} catch (abortError) {
		throw new FileUploadAbortFailedError(error, abortError)
	}

	throw error
}

/**
 * Whether `error` ends the export for good, so the lib aborts its upload:
 * the size ceiling, a stalled export, a job built against its contract, a
 * format not offered, a storage that does not confirm parts. Anything else —
 * the network, the port, the trail, a bug in the transform — leaves the
 * upload open for a retry of the same invocation; the worker aborts it when
 * it gives the job up.
 */
export function isTerminalFailure(error: unknown): boolean {
	return (
		error instanceof FileTooLargeError ||
		error instanceof FileExportStalledError ||
		error instanceof FileTransferInvalidJobError ||
		error instanceof FileFormatNotSupportedError ||
		error instanceof FileUploadEtagMissingError
	)
}
