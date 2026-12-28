import { ContactDataTransfer } from '@acme/contact'
import {
	DATA_TRANSFER_RESOURCES,
	type DataTransferResources,
} from '@acme/data-transfer'
import { Injectable, type Provider } from '@nestjs/common'
import { ConfigService } from '@turystack/nestjs-config'
import { ClockService, ContextService } from '@turystack/nestjs-context'

/** Deliveries of one message before the DLQ: the last one gives the job up. */
export const DATA_TRANSFER_MAX_RECEIVE = 3

/**
 * What the Lambda delivery adds to the operation: when this invocation must
 * stop, and whether the queue will deliver the message again.
 */
@Injectable()
export class DataTransferDelivery {
	constructor(
		private readonly clock: ClockService,
		private readonly config: ConfigService,
		private readonly context: ContextService,
	) {}

	deadline(): Date {
		return this.clock.in(
			this.config.get('DATA_TRANSFER_INVOCATION_BUDGET_MILLISECONDS'),
		)
	}

	/** Before this instant, a job nobody wrote is stalled. */
	stalledBefore(): Date {
		return this.clock.in(
			-this.config.get('DATA_TRANSFER_STALLED_AFTER_MILLISECONDS'),
		)
	}

	/** `@turystack/nestjs-events` puts SQS's receive count on the record's context. */
	isLastAttempt(): boolean {
		const attempt = Number(this.context.get()?.attributes?.attempt ?? '1')

		return attempt >= DATA_TRANSFER_MAX_RECEIVE
	}
}

/** The catalogue: one port per resource, keyed by its name (`ADP-5`). */
export const dataTransferResourceProviders: Provider[] = [
	ContactDataTransfer,
	{
		inject: [
			ContactDataTransfer,
		],
		provide: DATA_TRANSFER_RESOURCES,
		useFactory: resourcesOf,
	},
]

function resourcesOf(contact: ContactDataTransfer): DataTransferResources {
	return {
		contact,
	}
}
