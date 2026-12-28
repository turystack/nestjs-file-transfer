import { type DynamicModule, Module } from '@nestjs/common'
import { ConfigService } from '@turystack/nestjs-config'
import { HttpModule } from '@turystack/nestjs-http'

import { FileReaderService } from '@/file-reader.service.js'
import {
	FILE_TRANSFER_HTTP_CLIENT,
	FILE_TRANSFER_OPTIONS,
} from '@/file-transfer.constants.js'
import { httpOptionsOf, resolveOptions } from '@/file-transfer.options.js'
import { FileTransferService } from '@/file-transfer.service.js'
import type { FileTransferModuleOptions } from '@/file-transfer.types.js'
import { FileWriterService } from '@/file-writer.service.js'

/** Options as a plain object, or a factory that reads `ConfigService`. */
export type FileTransferOptionsInput =
	| FileTransferModuleOptions
	| ((config: ConfigService) => FileTransferModuleOptions)

function optionsOf(
	input: FileTransferOptionsInput,
	config: ConfigService | undefined,
): FileTransferModuleOptions {
	if (typeof input !== 'function') {
		return input
	}

	if (!config) {
		throw new Error(
			'[FileTransferModule] register((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
		)
	}

	return input(config)
}

@Module({})
export class FileTransferModule {
	/**
	 * Registers the file transfer globally, once, in the app root (or the
	 * worker's): `FileTransferService`, `FileReaderService` and
	 * `FileWriterService` are then injectable anywhere.
	 *
	 * The module registers its own http client, `file_transfer`, with
	 * `HttpModule.forFeature`: absolute `https` URLs only, private hosts
	 * blocked, retry on `GET` and `PUT`. `http` replaces those options key by
	 * key. Options accept a plain object or a `(config) => options` factory
	 * (requires `ConfigModule`) — the async form.
	 */
	static register(options: FileTransferOptionsInput): DynamicModule {
		const http =
			typeof options === 'function'
				? (config: ConfigService) => httpOptionsOf(options(config).http)
				: httpOptionsOf(options.http)

		return {
			exports: [
				FileReaderService,
				FileTransferService,
				FileWriterService,
			],
			global: true,
			imports: [
				HttpModule.forFeature(FILE_TRANSFER_HTTP_CLIENT, http),
			],
			module: FileTransferModule,
			providers: [
				{
					inject: [
						{
							optional: true,
							token: ConfigService,
						},
					],
					provide: FILE_TRANSFER_OPTIONS,
					useFactory: (config?: ConfigService) =>
						resolveOptions(optionsOf(options, config)),
				},
				FileReaderService,
				FileTransferService,
				FileWriterService,
			],
		}
	}
}
