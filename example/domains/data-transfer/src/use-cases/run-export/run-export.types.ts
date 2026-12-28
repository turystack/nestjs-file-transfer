import type { DataTransferJob } from '../../entities/data-transfer-job/data-transfer-job.entity.js'

export type RunExportInput = {
	data_transfer_job_id: DataTransferJob['data_transfer_job_id']
	/** The event's scope, checked against the job. */
	organization_id: DataTransferJob['organization_id']
	/** Stop between batches past it: the invocation's budget, less a margin. */
	deadline: Date
	/** The queue will not deliver this message again: a failure gives the job up. */
	last_attempt: boolean
}
