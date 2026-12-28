import type { DataTransferCell } from '@/file-transfer.types.js'

/** A value starting with one of these is a formula to a spreadsheet. */
const FORMULA_START = /^[=+\-@\t\r]/

/**
 * A text cell a spreadsheet would run, prefixed with `'` so it is shown
 * instead (OWASP's CSV injection advice). Numbers, booleans and null are
 * left alone: `-2` the number is data, `"-2"` the text is defused.
 */
export function defuseFormula(value: DataTransferCell): DataTransferCell {
	if (typeof value !== 'string') {
		return value
	}

	const isFormula = FORMULA_START.test(value)

	return isFormula ? `'${value}` : value
}
