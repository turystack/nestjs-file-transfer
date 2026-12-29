import {
	RequeueStalledJobsUseCase,
	StorageObjectUploads,
} from '@acme/data-transfer'
import { Module } from '@nestjs/common'
import { Handler, Serverless } from '@turystack/nestjs-events/workers'

import { DataTransferDelivery } from './data-transfer.delivery.js'

import { workersInfra } from '../workers.infra.js'

/** The cadence is the scheduler's (`BGH-6`): the code only sweeps once. */
@Handler(
	'schedule',
	{
		deduplication: {
			disabled:
				'the sweep claims each stalled job before requesting it: a repeated run finds none',
		},
	},
	{
		trigger: {
			schedule: 'rate(5 minutes)',
		},
	},
)
export class RequeueStalledJobsHandler {
	constructor(
		private readonly requeueStalledJobsUseCase: RequeueStalledJobsUseCase,
		private readonly delivery: DataTransferDelivery,
	) {}

	async execute() {
		await this.requeueStalledJobsUseCase.execute({
			stalled_before: this.delivery.stalledBefore(),
		})
	}
}

/** The handler's closure (`ARC-TOP-3`): what it runs, never the infra. */
@Module({
	providers: [
		RequeueStalledJobsHandler,
		DataTransferDelivery,
		RequeueStalledJobsUseCase,
		StorageObjectUploads,
	],
})
export class RequeueStalledJobsModule {}

@Module({
	imports: [
		...workersInfra,
		RequeueStalledJobsModule,
	],
})
class RequeueStalledJobsLambda {}

export const handler = Serverless.create(RequeueStalledJobsLambda)
