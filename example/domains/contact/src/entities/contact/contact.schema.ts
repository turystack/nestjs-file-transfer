import { PrefixedIdSchema } from '@turystack/fields'
import { z } from 'zod'

export const contactSchema = z.object({
	company: z.string().nullable(),
	contact_id: PrefixedIdSchema('cnt'),
	created_at: z.date(),
	data_transfer_row_key: z.string().nullable(),
	deleted_at: z.date().nullable(),
	email: z.string(),
	name: z.string(),
	organization_id: PrefixedIdSchema('org'),
	updated_at: z.date(),
	workspace_id: PrefixedIdSchema('wks').nullable(),
})

/**
 * A contact as a file carries it, both ways: what an import accepts and what
 * an export writes — so an exported file imports back.
 */
export const contactTransferRowSchema = z.object({
	company: z.string().trim().transform(blankToNull),
	email: z.email(),
	name: z.string().trim().min(1),
})

/**
 * What an export of contacts may be narrowed by — the catalogue entry's filter
 * schema (`DTR-2`). Every key is optional, `{}` exports everything; an
 * unknown key is refused, never ignored.
 */
export const contactExportFiltersSchema = z
	.object({
		company: z.string().trim().min(1).optional(),
	})
	.strict()

function blankToNull(value: string): string | null {
	return value === '' ? null : value
}
