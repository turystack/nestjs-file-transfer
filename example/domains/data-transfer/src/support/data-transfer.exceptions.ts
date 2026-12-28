import { createExceptions } from '@turystack/exceptions'

export const dataTransferExceptions = createExceptions((e) =>
	e.module('data_transfer', {
		conflict: [
			'job_already_final',
		],
		forbidden: [
			'out_of_scope',
		],
		internalServerError: [
			'content_type_not_offered',
			'direction_mismatch',
			'mapping_missing',
			'resume_missing',
			'source_missing',
		],
	}),
)
