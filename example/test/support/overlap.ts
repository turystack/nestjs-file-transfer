type Read = (...args: unknown[]) => Promise<unknown>

/**
 * Holds the next `copies` reads of `table` until all of them have answered, so
 * invocations started together find the same row. Without it, on a real
 * database, one may finish before the other has read: that is one delivery
 * after the other, not two at once.
 */
export function overlapReads(table: object, copies: number): void {
	const target = table as {
		findByIdOrThrow: Read
	}
	const read = target.findByIdOrThrow.bind(table)
	let waiting = copies
	let release: () => void = () => undefined
	const everyone = new Promise<void>((resolve) => {
		release = resolve
	})

	target.findByIdOrThrow = async (...args) => {
		const row = await read(...args)

		waiting -= 1

		if (waiting <= 0) {
			release()
		}

		await everyone

		return row
	}
}
