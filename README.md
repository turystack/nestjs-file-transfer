<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-file-transfer</h1>
  <p>Bulk import and export of CSV, JSON and JSONL for NestJS, streamed and resumable.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-file-transfer"><img src="https://img.shields.io/npm/v/@turystack/nestjs-file-transfer" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-file-transfer/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-file-transfer/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-file-transfer/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-file-transfer/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-file-transfer/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-file-transfer/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-file-transfer/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-file-transfer/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-file-transfer">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-file-transfer">npm</a> ·
    <a href="https://github.com/turystack/nestjs-file-transfer/issues">Issues</a>
  </p>
</div>

## What it solves

Bulk import and export for NestJS: streams CSV, JSON and JSONL from a URL and to a multipart upload, records every row, stops before a deadline and resumes by byte range.

- **Files larger than the memory:** rows are read and written as a stream, in batches.
- **Every row recorded:** what went in, what was refused and why.
- **Made for a deadline:** a job stops before it, and the next run resumes by byte range.
- **One parser per entry:** only the formats you import are installed.

## Installation

```bash
pnpm add @turystack/nestjs-file-transfer
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @turystack/exceptions @turystack/nestjs-config @turystack/nestjs-http reflect-metadata zod
```

Formats, one per subpath, each with its own parser: `csv-parse` and `csv-stringify` for `@turystack/nestjs-file-transfer/csv`, `stream-json` for `/json`. `/jsonl` needs nothing.

## Example

```ts
import { Injectable, Module } from '@nestjs/common'
import {
  type DataSink,
  FileTransferModule,
  FileTransferService,
  type ImportResult,
  rowFromSchema,
} from '@turystack/nestjs-file-transfer'
import { csvFormat } from '@turystack/nestjs-file-transfer/csv'
import { z } from 'zod'

const contactSchema = z.object({ email: z.email(), name: z.string().min(1) })

type Contact = z.output<typeof contactSchema>

@Injectable()
export class ImportContacts {
  constructor(private readonly fileTransfer: FileTransferService) {}

  run(url: string, contacts: DataSink<Contact>): Promise<ImportResult> {
    return this.fileTransfer.import((job) => {
      job
        .fromUrl(url, { format: 'csv' })
        .columns({ email: 'E-mail', name: 'Name' }) // column → file header
        .transform(
          rowFromSchema(contactSchema, (row) => ({
            email: String(row.email ?? ''),
            name: String(row.name ?? ''),
          })),
        )
        .to(contacts) // the rows that passed
    })
  }
}

@Module({
  imports: [FileTransferModule.register({ formats: [csvFormat()] })],
  providers: [ImportContacts],
})
export class AppModule {}
```

## Documentation

Options, API reference and examples: [`src/FILE-TRANSFER.md`](src/FILE-TRANSFER.md), published at

**https://tury.dev/libs/nestjs-file-transfer**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-file-transfer/blob/main/LICENSE) © Turystack
