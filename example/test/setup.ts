import 'reflect-metadata'

// The publisher refuses to boot without the bus the workers stack injects.
process.env.EVENT_BUS_NAME = 'test-acme-events'
