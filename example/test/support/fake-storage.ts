import type { ObjectUploadServer } from '@turystack/nestjs-file-transfer/testing'
import type {
	AbortMultipartUploadInput,
	CompleteMultipartUploadInput,
	CreateMultipartUploadInput,
	SignDownloadInput,
	SignUploadPartInput,
} from '@turystack/nestjs-storage'

import type { SourceServer } from './source-server.js'

type Method =
	| 'abortMultipartUpload'
	| 'completeMultipartUpload'
	| 'createMultipartUpload'
	| 'signDownload'
	| 'signUploadPart'

/**
 * `StorageService` without S3: downloads are signed on the source server,
 * the four multipart calls go to the lib's local multipart server. Every call
 * is kept with its input — the context and the targets included — and a
 * method can be made to fail once.
 */
export class FakeStorage {
	readonly calls: {
		input: unknown
		method: Method
	}[] = []

	private readonly failures: {
		error: Error
		method: Method
	}[] = []

	constructor(
		private readonly source: SourceServer,
		private readonly uploads: ObjectUploadServer,
	) {}

	failNext(method: Method, error: Error): void {
		this.failures.push({
			error,
			method,
		})
	}

	async signDownload(input: SignDownloadInput) {
		this.call('signDownload', input)

		return {
			downloadUrl: this.source.urlOf(input.key),
			expiresIn: 60,
			fileName: input.fileName ?? input.key,
		}
	}

	async createMultipartUpload(input: CreateMultipartUploadInput) {
		this.call('createMultipartUpload', input)

		const { key, upload_id } = await this.uploads.port.create({
			content_type: input.contentType,
			file_name: input.fileName,
		})

		return {
			fileName: input.fileName,
			key,
			uploadId: upload_id,
		}
	}

	async signUploadPart(input: SignUploadPartInput) {
		this.call('signUploadPart', input)

		const { url } = await this.uploads.port.signPart({
			key: input.key,
			part_number: input.partNumber,
			upload_id: input.uploadId,
		})

		return {
			expiresIn: 900,
			url,
		}
	}

	async completeMultipartUpload(input: CompleteMultipartUploadInput) {
		this.call('completeMultipartUpload', input)

		const { size_bytes } = await this.uploads.port.complete({
			key: input.key,
			parts: input.parts.map((part) => ({
				etag: part.etag,
				part_number: part.partNumber,
			})),
			upload_id: input.uploadId,
		})

		return {
			key: input.key,
			sizeBytes: size_bytes ?? 0,
		}
	}

	async abortMultipartUpload(input: AbortMultipartUploadInput) {
		this.call('abortMultipartUpload', input)

		await this.uploads.port.abort({
			key: input.key,
			upload_id: input.uploadId,
		})
	}

	private call(method: Method, input: unknown): void {
		this.calls.push({
			input,
			method,
		})

		const index = this.failures.findIndex(
			(failure) => failure.method === method,
		)

		if (index >= 0) {
			const [failure] = this.failures.splice(index, 1)

			throw failure?.error
		}
	}
}
