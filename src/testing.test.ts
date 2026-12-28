import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MIN_PART_SIZE } from '@/file-transfer.constants.js'
import {
	createMemoryTrail,
	type ObjectUploadServer,
	startObjectUploadServer,
} from '@/testing.js'

let storage: ObjectUploadServer

beforeEach(async () => {
	storage = await startObjectUploadServer({
		keepBytes: false,
	})
})

afterEach(async () => {
	await storage.close()
})

async function putPart(url: string, size: number): Promise<string> {
	const response = await fetch(url, {
		body: new Uint8Array(size),
		method: 'PUT',
	})

	return response.headers.get('etag') ?? ''
}

describe('startObjectUploadServer', () => {
	it('refuses a small part that is not the last, as S3 does', async () => {
		const { key, upload_id } = await storage.port.create({
			content_type: 'text/csv',
		})
		const parts = [
			{
				etag: await putPart(
					(
						await storage.port.signPart({
							key,
							part_number: 1,
							upload_id,
						})
					).url,
					10,
				),
				part_number: 1,
			},
			{
				etag: await putPart(
					(
						await storage.port.signPart({
							key,
							part_number: 2,
							upload_id,
						})
					).url,
					10,
				),
				part_number: 2,
			},
		]

		await expect(
			storage.port.complete({
				key,
				parts,
				upload_id,
			}),
		).rejects.toMatchObject({
			code: 'testing.entity_too_small',
		})
		expect(key).toBe('results/1/file')
	})

	it('keeps sizes only, and refuses an unknown part or upload', async () => {
		const { key, upload_id } = await storage.port.create({
			content_type: 'text/csv',
			file_name: 'a.csv',
		})
		const { url } = await storage.port.signPart({
			key,
			part_number: 1,
			upload_id,
		})
		const etag = await putPart(url, MIN_PART_SIZE)

		await expect(
			storage.port.complete({
				key,
				parts: [
					{
						etag: '"other"',
						part_number: 1,
					},
				],
				upload_id,
			}),
		).rejects.toMatchObject({
			code: 'testing.invalid_part',
		})
		expect(
			await storage.port.complete({
				key,
				parts: [
					{
						etag,
						part_number: 1,
					},
				],
				upload_id,
			}),
		).toEqual({
			size_bytes: MIN_PART_SIZE,
		})
		expect(storage.objects.get(key)).toEqual({
			size: MIN_PART_SIZE,
		})
		await expect(
			storage.port.abort({
				key,
				upload_id: 'nope',
			}),
		).rejects.toMatchObject({
			code: 'testing.no_such_upload',
		})
		expect(
			(
				await fetch(`${storage.url}/parts/nope/1`, {
					method: 'PUT',
				})
			).status,
		).toBe(404)
	})
})

describe('createMemoryTrail', () => {
	it('upserts by row number and counts the writes', async () => {
		const trail = createMemoryTrail<{
			a: number
		}>()
		const record = {
			data: {
				a: 1,
			},
			errors: [],
			row_number: 1,
			row_values: {},
			status: 'succeeded' as const,
		}

		await trail.sink.write([
			record,
		])
		await trail.sink.write([
			record,
		])

		expect(trail.records.size).toBe(1)
		expect(trail.writes).toEqual([
			1,
			1,
		])
	})
})
