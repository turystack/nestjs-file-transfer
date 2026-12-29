import { DataTransferRecordTrail, RunImportUseCase } from '@acme/data-transfer'
import { DataTransferImportRequested } from '@acme/events'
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
				'every row is keyed by job and row number, and a finished job runs nothing: a repeated delivery lands the same rows',
		},
		event: DataTransferImportRequested,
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
export class ImportRequestedHandler {
	constructor(
		private readonly runImportUseCase: RunImportUseCase,
		private readonly delivery: DataTransferDelivery,
	) {}

	async execute(event: DataTransferImportRequested) {
		await this.runImportUseCase.execute({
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
		ImportRequestedHandler,
		DataTransferDelivery,
		RunImportUseCase,
		DataTransferRecordTrail,
		...dataTransferResourceProviders,
	],
})
export class ImportRequestedModule {}

@Module({
	imports: [
		...workersInfra,
		ImportRequestedModule,
	],
})
class ImportRequestedLambda {}

export const handler = Serverless.create(ImportRequestedLambda)
