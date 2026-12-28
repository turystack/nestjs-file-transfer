import { WorkersModule } from '@turystack/nestjs-events/workers'

/** The one registration every handler imports: the infra CLI requires them equal. */
export const AcmeWorkersModule = WorkersModule.register({
	adapter: 'aws',
	infra: {
		bucket: 'files',
	},
	project: 'acme',
})
