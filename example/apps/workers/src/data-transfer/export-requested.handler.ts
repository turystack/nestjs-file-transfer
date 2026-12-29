import {
	DataTransferRecordTrail,
	RunExportUseCase,
	StorageObjectUploads,
} from '@acme/data-transfer'
import { DataTransferExportRequested } from '@acme/events'
import { Module } from '@nestjs/common'
import { Handler, Serverless } from '@turystack/nestjs-events/workers'

import {
	DATA_TRANSFER_MAX_RECEIVE,
	DataTransferDelivery,
	dataTransferResourceProviders,
} from './data-transfer.delivery.js'

import { workersInfra } from '../workers.infra.js'

@Handler(
	'eventbridge-sqs',
	{
		deduplication: {
			disabled:
				'the job keeps the state of its upload and a finished job runs nothing: a repeated delivery writes the same file',
		},
		event: DataTransferExportRequested,
	},
	{
		function: {
			memory: '1 GB',
			timeout: '15 minutes',
		},
		queue: {
			batchSize: 1,
			maxReceive: DATA_TRANSFER_MAX_RECEIVE,
		},
	},
)
export class ExportRequestedHandler {
	constructor(
		private readonly runExportUseCase: RunExportUseCase,
		private readonly delivery: DataTransferDelivery,
	) {}

	async execute(event: DataTransferExportRequested) {
		await this.runExportUseCase.execute({
			data_transfer_job_id: event.data_transfer_job_id,
			deadline: this.delivery.deadline(),
			last_attempt: this.delivery.isLastAttempt(),
			organization_id: event.organization_id,
		})
	}
}

/** The handler's closure (`ARC-TOP-3`): what it runs, never the infra. */
@Module({
	providers: [
		ExportRequestedHandler,
		DataTransferDelivery,
		RunExportUseCase,
		DataTransferRecordTrail,
		StorageObjectUploads,
		...dataTransferResourceProviders,
	],
})
export class ExportRequestedModule {}

@Module({
	imports: [
		...workersInfra,
		ExportRequestedModule,
	],
})
class ExportRequestedLambda {}

export const handler = Serverless.create(ExportRequestedLambda)
