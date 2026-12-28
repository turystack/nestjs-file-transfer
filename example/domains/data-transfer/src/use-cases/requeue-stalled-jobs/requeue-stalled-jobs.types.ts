export type RequeueStalledJobsInput = {
	/**
	 * A job not written since this instant has no invocation alive: longer
	 * ago than any invocation can run, plus a margin.
	 */
	stalled_before: Date
}
