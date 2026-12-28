import { generateId } from '@turystack/fields/id'
import type { z } from 'zod'

import { Contact } from './contact.entity.js'
import type { contactSchema } from './contact.schema.js'

type Row = z.infer<typeof contactSchema>

const CREATED_AT = new Date('2026-10-01T12:00:00.000Z')

export function mockContact(overrides: Partial<Row> = {}): Contact {
	return new Contact({
		company: 'Northwind',
		contact_id: generateId('cnt'),
		created_at: CREATED_AT,
		data_transfer_row_key: null,
		deleted_at: null,
		email: 'rafael@northwind.example',
		name: 'Rafael',
		organization_id: generateId('org'),
		updated_at: CREATED_AT,
		workspace_id: null,
		...overrides,
	})
}
