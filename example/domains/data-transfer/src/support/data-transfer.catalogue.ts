import { defineStorageContexts } from '@turystack/nestjs-storage'

import type { DataTransferResourceName } from '../entities/data-transfer-job/data-transfer-job.types.js'

const MiB = 1024 * 1024

/** What a transferred file may be, by format — the storage checks it at every signature. */
export const DATA_TRANSFER_CONTENT_TYPES = [
	'application/json',
	'application/x-ndjson',
	'text/csv',
] as const

/**
 * The catalogue entry's limits and storage (`DTR-2`). The rows themselves
 * are the resource's port (`DataTransferResourcePort`).
 */
export const dataTransferCatalogue = {
	contact: {
		max_file_size: 50 * MiB,
		result_context: 'DATA_TRANSFER_RESULT_CONTACT',
		source_context: 'DATA_TRANSFER_SOURCE_CONTACT',
	},
} as const satisfies Record<
	DataTransferResourceName,
	{
		max_file_size: number
		result_context: string
		source_context: string
	}
>

/**
 * One pair of contexts per resource: the source a person uploads, the
 * result a person downloads. Each carries the resource's permission (`STG-2`).
 */
export const dataTransferStorageContexts = defineStorageContexts({
	DATA_TRANSFER_RESULT_CONTACT: {
		allowedContentTypes: DATA_TRANSFER_CONTENT_TYPES,
		buildFinalKey: resultKey,
		download: {
			permission: 'console:contact.export',
		},
		maxSizeBytes: dataTransferCatalogue.contact.max_file_size,
		slug: 'data-transfer-result-contact',
		visibility: 'PRIVATE',
	},
	DATA_TRANSFER_SOURCE_CONTACT: {
		allowedContentTypes: DATA_TRANSFER_CONTENT_TYPES,
		buildFinalKey: sourceKey,
		maxSizeBytes: dataTransferCatalogue.contact.max_file_size,
		slug: 'data-transfer-source-contact',
		upload: {
			permission: 'console:contact.import',
		},
		visibility: 'PRIVATE',
	},
})

function resultKey({
	basename,
	secondaryTargetId,
	targetId,
}: {
	basename: string
	secondaryTargetId?: string
	targetId?: string
}): string {
	return `organizations/${targetId}/data-transfer-result/${secondaryTargetId}/${basename}`
}

function sourceKey({
	basename,
	secondaryTargetId,
	targetId,
}: {
	basename: string
	secondaryTargetId?: string
	targetId?: string
}): string {
	return `organizations/${targetId}/data-transfer-source/${secondaryTargetId}/${basename}`
}
