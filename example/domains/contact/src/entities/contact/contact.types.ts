import type { z } from 'zod'

import type { contactTransferRowSchema } from './contact.schema.js'

export type ContactTransferRow = z.output<typeof contactTransferRowSchema>
