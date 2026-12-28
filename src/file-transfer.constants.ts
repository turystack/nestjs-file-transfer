/** The name of the http client `FileTransferModule` registers for itself. */
export const FILE_TRANSFER_HTTP_CLIENT = 'file_transfer'

/** DI token of the resolved module options. */
export const FILE_TRANSFER_OPTIONS = Symbol('FILE_TRANSFER_OPTIONS')

/** S3 refuses a part below this size, except the last one. */
export const MIN_PART_SIZE = 5 * 1024 * 1024

/** A part is uploaded once the buffer reaches this size, at a row boundary. */
export const DEFAULT_PART_SIZE = 8 * 1024 * 1024

/** Rows transformed, applied and recorded together. */
export const DEFAULT_BATCH_SIZE = 500

/** A single row larger than this is not held in memory. */
export const DEFAULT_MAX_ROW_BYTES = 1024 * 1024

/** Bytes read before the encoding and the delimiter are decided. */
export const SAMPLE_BYTES = 64 * 1024

/** S3 numbers parts 1 to 10,000. */
export const MAX_PART_NUMBER = 10_000

/**
 * Invocations in a row that stop at the deadline without uploading a part:
 * an export that cannot produce 5 MiB before its deadline would loop on
 * continuations forever, so the third one fails it.
 */
export const MAX_STALLS = 3
