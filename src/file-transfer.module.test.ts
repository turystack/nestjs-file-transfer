import { Test } from '@nestjs/testing'
import { ConfigModule } from '@turystack/nestjs-config'
import {
	getHttpClientToken,
	type HttpClient,
	HttpUrlNotAllowedError,
} from '@turystack/nestjs-http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { FileReaderService } from '@/file-reader.service.js'
import {
	DEFAULT_BATCH_SIZE,
	DEFAULT_MAX_ROW_BYTES,
	DEFAULT_PART_SIZE,
	FILE_TRANSFER_HTTP_CLIENT,
	FILE_TRANSFER_OPTIONS,
} from '@/file-transfer.constants.js'
import { FileTransferModule } from '@/file-transfer.module.js'
import {
	DEFAULT_HTTP_OPTIONS,
	httpOptionsOf,
	type ResolvedOptions,
	resolveOptions,
} from '@/file-transfer.options.js'
import { FileTransferService } from '@/file-transfer.service.js'
import { FileWriterService } from '@/file-writer.service.js'

import { csvFormat } from '@/csv/index.js'
import { jsonFormat } from '@/json/index.js'
import { jsonlFormat } from '@/jsonl/index.js'

afterEach(() => {
	vi.unstubAllEnvs()
})

describe('FileTransferModule.register', () => {
	it('provides the three services, with the defaults', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FileTransferModule.register({
					formats: [
						csvFormat(),
					],
				}),
			],
		}).compile()

		expect(moduleRef.get(FileTransferService)).toBeInstanceOf(
			FileTransferService,
		)
		expect(moduleRef.get(FileReaderService)).toBeInstanceOf(FileReaderService)
		expect(moduleRef.get(FileWriterService)).toBeInstanceOf(FileWriterService)
		expect(moduleRef.get<ResolvedOptions>(FILE_TRANSFER_OPTIONS)).toMatchObject(
			{
				batchSize: DEFAULT_BATCH_SIZE,
				maxRowBytes: DEFAULT_MAX_ROW_BYTES,
				partSize: DEFAULT_PART_SIZE,
			},
		)

		await moduleRef.close()
	})

	it('registers its own client that takes https URLs only, private hosts blocked', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				FileTransferModule.register({
					formats: [
						csvFormat(),
					],
				}),
			],
		}).compile()
		const http = moduleRef.get<HttpClient>(
			getHttpClientToken(FILE_TRANSFER_HTTP_CLIENT),
		)

		await expect(http.stream('http://127.0.0.1:1/file')).rejects.toBeInstanceOf(
			HttpUrlNotAllowedError,
		)
		await expect(http.stream('https://127.0.0.1:1/file')).rejects.toMatchObject(
			{
				cause: 'private_host',
			},
		)

		await moduleRef.close()
	})

	it('reads its options from a config factory', async () => {
		vi.stubEnv('FILE_TRANSFER_BATCH_SIZE', '250')

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.register({
					envFilePath: false,
					schema: {
						FILE_TRANSFER_BATCH_SIZE: z.string(),
					},
				}),
				FileTransferModule.register((config) => ({
					batchSize: Number(config.get('FILE_TRANSFER_BATCH_SIZE')),
					formats: [
						csvFormat(),
						jsonFormat(),
						jsonlFormat(),
					],
					http: {
						timeout: 5_000,
					},
				})),
			],
		}).compile()

		expect(
			moduleRef.get<ResolvedOptions>(FILE_TRANSFER_OPTIONS).batchSize,
		).toBe(250)

		await moduleRef.close()
	})

	it('fails the boot when the factory form has no ConfigModule', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					FileTransferModule.register(() => ({
						formats: [
							csvFormat(),
						],
					})),
				],
			}).compile(),
		).rejects.toThrow(/requires ConfigModule/)
	})
})

describe('resolveOptions', () => {
	it.each([
		[
			{
				formats: [],
			},
			/no format is registered/,
		],
		[
			{
				formats: [
					csvFormat(),
					csvFormat(),
				],
			},
			/registered twice/,
		],
		[
			{
				batchSize: 0,
				formats: [
					csvFormat(),
				],
			},
			/batchSize/,
		],
		[
			{
				formats: [
					csvFormat(),
				],
				partSize: 1024,
			},
			/partSize/,
		],
		[
			{
				formats: [
					csvFormat(),
				],
				maxRowBytes: -1,
			},
			/maxRowBytes/,
		],
	])('refuses %o', (options, message) => {
		expect(() => resolveOptions(options)).toThrow(message)
	})
})

describe('httpOptionsOf', () => {
	it('lays the app options over the defaults, key by key', () => {
		expect(httpOptionsOf(undefined)).toEqual(DEFAULT_HTTP_OPTIONS)
		expect(
			httpOptionsOf({
				timeout: 1,
			}),
		).toEqual({
			...DEFAULT_HTTP_OPTIONS,
			timeout: 1,
		})
	})
})
