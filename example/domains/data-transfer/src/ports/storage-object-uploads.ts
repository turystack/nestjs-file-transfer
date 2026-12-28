import { Injectable } from '@nestjs/common'
import type {
	ObjectUploadPort,
	UploadedPart,
} from '@turystack/nestjs-file-transfer'
import { StorageService } from '@turystack/nestjs-storage'

import type { DataTransferJob } from '../entities/data-transfer-job/data-transfer-job.entity.js'
import {
	DATA_TRANSFER_CONTENT_TYPES,
	dataTransferCatalogue,
} from '../support/data-transfer.catalogue.js'
import { dataTransferExceptions } from '../support/data-transfer.exceptions.js'

type CreateInput = Parameters<ObjectUploadPort['create']>[0]
type PartInput = Parameters<ObjectUploadPort['signPart']>[0]
type CompleteInput = Parameters<ObjectUploadPort['complete']>[0]
type AbortInput = Parameters<ObjectUploadPort['abort']>[0]

type ResultContext =
	(typeof dataTransferCatalogue)[keyof typeof dataTransferCatalogue]['result_context']

/**
 * Binds the lib's upload port to the storage's multipart methods, per job.
 * The storage only signs; the lib PUTs the bytes.
 */
@Injectable()
export class StorageObjectUploads {
	constructor(private readonly storage: StorageService) {}

	for(job: DataTransferJob): JobObjectUploadPort {
		return new JobObjectUpload(
			this.storage,
			dataTransferCatalogue[job.resource].result_context,
			job,
		)
	}
}

/** One job's port, for one invocation: it also knows the upload it opened. */
export type JobObjectUploadPort = ObjectUploadPort & {
	/** The upload `create` opened in this invocation, if any. */
	opened(): AbortInput | undefined
}

/** Every call carries the job's targets: the storage refuses a key built for others. */
class JobObjectUpload implements JobObjectUploadPort {
	private created: AbortInput | undefined

	private readonly targets: {
		secondaryTargetId: string
		targetId: string
	}

	constructor(
		private readonly storage: StorageService,
		private readonly context: ResultContext,
		job: DataTransferJob,
	) {
		this.targets = {
			secondaryTargetId: job.data_transfer_job_id,
			targetId: job.organization_id,
		}
	}

	async create({ content_type, file_name }: CreateInput) {
		const { key, uploadId } = await this.storage.createMultipartUpload({
			contentType: contentTypeOf(content_type),
			context: this.context,
			fileName: file_name ?? 'export',
			...this.targets,
		})

		this.created = {
			key,
			upload_id: uploadId,
		}

		return this.created
	}

	opened(): AbortInput | undefined {
		return this.created
	}

	signPart({ key, part_number, upload_id }: PartInput) {
		return this.storage.signUploadPart({
			context: this.context,
			key,
			partNumber: part_number,
			uploadId: upload_id,
			...this.targets,
		})
	}

	async complete({ key, parts, upload_id }: CompleteInput) {
		const { sizeBytes } = await this.storage.completeMultipartUpload({
			context: this.context,
			key,
			parts: parts.map(toStoragePart),
			uploadId: upload_id,
			...this.targets,
		})

		return {
			size_bytes: sizeBytes,
		}
	}

	abort({ key, upload_id }: AbortInput) {
		return this.storage.abortMultipartUpload({
			context: this.context,
			key,
			uploadId: upload_id,
			...this.targets,
		})
	}
}

function toStoragePart(part: UploadedPart) {
	return {
		etag: part.etag,
		partNumber: part.part_number,
	}
}

function contentTypeOf(
	content_type: string,
): (typeof DATA_TRANSFER_CONTENT_TYPES)[number] {
	const offered = DATA_TRANSFER_CONTENT_TYPES.find(
		(type) => type === content_type,
	)

	if (!offered) {
		throw new dataTransferExceptions.contentTypeNotOffered({
			content_type,
		})
	}

	return offered
}
