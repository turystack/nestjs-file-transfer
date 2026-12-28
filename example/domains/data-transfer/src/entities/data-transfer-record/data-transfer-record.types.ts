import type { RowResult } from '@turystack/nestjs-file-transfer'

/** What the lib hands the trail for one row: the record, before it has an id. */
export type DataTransferRowOutcome = Pick<
	RowResult<unknown>,
	'errors' | 'row_number' | 'row_values' | 'status'
>
