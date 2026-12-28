import { describeEnvNamesInDocs } from '@turystack/nestjs-config/testing'

// the docs name the trigger `schedule` in lowercase, so no uppercase word
// is left that only looks like an env name
describeEnvNamesInDocs({
	testFileUrl: import.meta.url,
})
