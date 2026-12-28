import { dataTransferStorageContexts } from '@acme/data-transfer'
import {
	defineStorageContexts,
	type InferStorageContexts,
} from '@turystack/nestjs-storage'

export const storageContexts = defineStorageContexts({
	...dataTransferStorageContexts,
})

declare module '@turystack/nestjs-storage' {
	interface StorageContextMap
		extends InferStorageContexts<typeof storageContexts> {}
}
