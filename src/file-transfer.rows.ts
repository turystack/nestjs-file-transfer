import type { z } from 'zod'

import { FileTransferInvalidJobError } from '@/file-transfer.errors.js'
import type {
	DataTransferCell,
	DataTransferRowError,
	RowResult,
	RowTransform,
	RowValues,
	SourceValues,
	TransformContext,
} from '@/file-transfer.types.js'

/**
 * A value as a record stores it: strings, finite numbers, booleans and null
 * as they are; `undefined` is null; a date is its ISO string; anything else
 * (an object, an array, a bigint) its JSON or string form.
 */
export function toCell(value: unknown): DataTransferCell {
	if (value === null || value === undefined) {
		return null
	}

	if (typeof value === 'string' || typeof value === 'boolean') {
		return value
	}

	if (typeof value === 'number') {
		const finite = Number.isFinite(value)

		return finite ? value : String(value)
	}

	if (value instanceof Date) {
		const time = value.getTime()
		const invalidDate = Number.isNaN(time)

		return invalidDate ? null : value.toISOString()
	}

	if (typeof value === 'object') {
		return JSON.stringify(value)
	}

	return String(value)
}

/** The top-level cells of a value; `{}` when it is not a plain object. */
export function toRowValues(value: unknown): RowValues {
	const isArray = Array.isArray(value)

	if (value === null || typeof value !== 'object' || isArray) {
		return {}
	}

	const cells: Record<string, DataTransferCell> = {}

	for (const [key, cell] of Object.entries(value)) {
		if (cell !== undefined) {
			cells[key] = toCell(cell)
		}
	}

	return cells
}

/** A `succeeded` row: `data` is the transformed row, `errors` is `[]`. */
export function rowSucceeded<T>(
	data: T,
	context: TransformContext,
): RowResult<T> {
	return {
		data,
		errors: [],
		row_number: context.row_number,
		row_values: {
			...context.row_values,
		} as RowResult<T>['row_values'],
		status: 'succeeded',
	}
}

/** A `failed` row: at least one error, `data` is null. */
export function rowFailed<T = never>(
	errors: readonly [
		DataTransferRowError,
		...DataTransferRowError[],
	],
	context: TransformContext,
): RowResult<T> {
	if (errors.length === 0) {
		throw new FileTransferInvalidJobError('errors_empty')
	}

	return {
		data: null,
		errors: errors.map((error) => ({
			code: error.code,
			column: error.column,
		})),
		row_number: context.row_number,
		row_values: {
			...context.row_values,
		} as RowResult<T>['row_values'],
		status: 'failed',
	}
}

/** Whether a value counts as not filled in: absent, null, or blank text. */
function isBlank(value: unknown): boolean {
	if (value === undefined || value === null) {
		return true
	}

	if (typeof value !== 'string') {
		return false
	}

	const trimmed = value.trim()

	return trimmed === ''
}

/** The value at an issue's path inside the parsed input. */
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
	let current: unknown = input

	for (const key of path) {
		if (current === null || typeof current !== 'object') {
			return undefined
		}

		current = (current as Record<PropertyKey, unknown>)[key]
	}

	return current
}

/**
 * The code a Zod issue becomes. A value left blank is `required`, whatever
 * rule it broke; a format is `invalid_<format>` (`invalid_email`); a refine
 * names its code with `params: { code }`; anything else keeps Zod's code.
 */
function codeOfIssue(issue: z.core.$ZodIssue, input: unknown): string {
	if (issue.code === 'custom') {
		const code = issue.params?.code

		return typeof code === 'string' && code !== '' ? code : 'invalid'
	}

	const blank = isBlank(valueAt(input, issue.path))

	if (blank) {
		return 'required'
	}

	if (issue.code === 'invalid_format') {
		return issue.format === 'regex'
			? 'invalid_format'
			: `invalid_${issue.format}`
	}

	return issue.code
}

/** One error per column and code, in the order Zod reported them. */
function errorsOf(
	issues: readonly z.core.$ZodIssue[],
	input: unknown,
): DataTransferRowError[] {
	const seen = new Set<string>()
	const errors: DataTransferRowError[] = []

	for (const issue of issues) {
		const head = issue.path[0]
		const column = typeof head === 'string' ? head : null
		const code = codeOfIssue(issue, input)
		const key = `${column ?? ''}\u0000${code}`

		const alreadySeen = seen.has(key)

		if (!alreadySeen) {
			seen.add(key)
			errors.push({
				code,
				column,
			})
		}
	}

	return errors
}

/**
 * A transform from a Zod schema: `map` turns the row into the schema's input
 * (left out, the row goes as is), `safeParse` decides. Valid → `succeeded`
 * with the parsed data, typed as the schema's output; invalid → `failed`,
 * one `{ column, code }` per broken column — never Zod's message.
 *
 * @example
 * ```ts
 * private readonly toContact = rowFromSchema(contactRowSchema, mapContact)
 * ```
 */
export function rowFromSchema<S extends z.ZodType, I = SourceValues>(
	schema: S,
	map?: (input: I, context: TransformContext) => z.input<S>,
): RowTransform<I, z.output<S>> {
	return async (input, context) => {
		const candidate: unknown = map ? map(input, context) : input
		const parsed = await schema.safeParseAsync(candidate)

		if (parsed.success) {
			return rowSucceeded(parsed.data, context)
		}

		const [first, ...rest] = errorsOf(parsed.error.issues, candidate)

		return rowFailed(
			first
				? [
						first,
						...rest,
					]
				: [
						{
							code: 'invalid',
							column: null,
						},
					],
			context,
		)
	}
}
