import { describe, expect, it } from 'vitest'

import {
	dataTransferCellSchema,
	dataTransferFailureCodeSchema,
	dataTransferFormatSchema,
	dataTransferJobStatusSchema,
	dataTransferPreviewSchema,
	dataTransferRecordStatusSchema,
	dataTransferRowErrorSchema,
} from '@/file-transfer.types.js'

describe('the shared contract', () => {
	it('spells the closed sets as the model does', () => {
		expect(dataTransferFormatSchema.options).toEqual([
			'csv',
			'json',
			'jsonl',
		])
		expect(dataTransferJobStatusSchema.options).toEqual([
			'queued',
			'running',
			'succeeded',
			'failed',
		])
		expect(dataTransferRecordStatusSchema.options).toEqual([
			'pending',
			'succeeded',
			'failed',
		])
		expect(dataTransferFailureCodeSchema.options).toEqual([
			'file_too_large',
			'processing_error',
		])
		expect(dataTransferFormatSchema.safeParse('xlsx').success).toBe(false)
	})

	it('takes a row error as a column and a code, never a message', () => {
		expect(
			dataTransferRowErrorSchema.parse({
				code: 'invalid_email',
				column: 'email',
			}),
		).toEqual({
			code: 'invalid_email',
			column: 'email',
		})
		expect(
			dataTransferRowErrorSchema.safeParse({
				code: '',
				column: null,
			}).success,
		).toBe(false)
	})

	it('takes cells and the browser preview', () => {
		expect(
			[
				'a',
				1,
				true,
				null,
			].every((cell) => dataTransferCellSchema.safeParse(cell).success),
		).toBe(true)
		expect(dataTransferCellSchema.safeParse({}).success).toBe(false)
		expect(
			dataTransferPreviewSchema.safeParse({
				delimiter: ';',
				encoding: 'utf-8',
				headers: [
					'nome',
				],
				rows: [
					{
						nome: 'Rafael',
					},
				],
			}).success,
		).toBe(true)
	})
})
