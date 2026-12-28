import { Entity } from '@turystack/entity'
import type { z } from 'zod'

import type { contactSchema } from './contact.schema.js'

type Row = z.infer<typeof contactSchema>

@Entity('contact.contact')
export class Contact {
	contact_id!: Row['contact_id']

	organization_id!: Row['organization_id']
	workspace_id!: Row['workspace_id']

	name!: Row['name']
	email!: Row['email']
	company!: Row['company']
	data_transfer_row_key!: Row['data_transfer_row_key']

	created_at!: Row['created_at']
	updated_at!: Row['updated_at']
	deleted_at!: Row['deleted_at']

	constructor(row: Row) {
		Object.assign(this, row)
	}

	/**
	 * The idempotency key of a contact created by an import row (`DTR-4`): the
	 * same row of the same job creates one contact, however often it is run.
	 */
	static dataTransferRowKey(
		data_transfer_job_id: string,
		row_number: number,
	): string {
		return `${data_transfer_job_id}:${row_number}`
	}
}
