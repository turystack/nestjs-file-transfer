/**
 * Stands in for `@aws-sdk/client-eventbridge` (aliased in vitest.config.ts):
 * every `PutEvents` entry the publisher sends is kept here, in order.
 */
export type SentEntry = {
	Detail: string
	DetailType: string
	EventBusName: string
	Source: string
}

export const sentEntries: SentEntry[] = []

export class PutEventsCommand {
	constructor(
		readonly input: {
			Entries: SentEntry[]
		},
	) {}
}

export class EventBridgeClient {
	async send(command: PutEventsCommand) {
		sentEntries.push(...command.input.Entries)

		return {
			Entries: command.input.Entries.map(() => ({
				EventId: 'event',
			})),
			FailedEntryCount: 0,
		}
	}
}
