import path from 'node:path'

import { defineConfig } from 'vitest/config'

const here = import.meta.dirname

export default defineConfig({
	// Outside the example: a cache under it would be one more folder to ignore.
	cacheDir: path.resolve(here, '../node_modules/.vite-example'),
	resolve: {
		alias: {
			'@acme/contact': path.resolve(here, 'domains/contact/src'),
			'@acme/data-transfer': path.resolve(here, 'domains/data-transfer/src'),
			'@acme/database': path.resolve(here, 'packages/database/src'),
			'@acme/events': path.resolve(here, 'packages/events/src'),
			// No AWS: the publisher's EventBridge client becomes a recorder.
			'@aws-sdk/client-eventbridge': path.resolve(
				here,
				'test/support/eventbridge.fake.ts',
			),
		},
		// The @turystack libs from npm and this lib (linked, reading its own
		// node_modules) carry their own copies. One worker holds one Nest and
		// one zod.
		dedupe: [
			'@nestjs/common',
			'@nestjs/core',
			'reflect-metadata',
			'rxjs',
			'zod',
		],
	},
	test: {
		// One Postgres for every file: they take turns, each emptying it.
		fileParallelism: !process.env.E2E_DATABASE_URL,
		include: [
			'test/**/*.test.ts',
		],
		root: here,
		// Through Vite, so the dedupe above and the EventBridge alias reach the
		// @turystack libs installed from npm, which Node would load on its own.
		server: {
			deps: {
				inline: [
					/@turystack\//,
				],
			},
		},
		setupFiles: [
			'./test/setup.ts',
		],
		testTimeout: 120_000,
	},
})
