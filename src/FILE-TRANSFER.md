# File transfer

Bulk import and export, in stream, under the Data Transfer domain (`modeling-pattern-skill/14-model-data-transfer.md`). The domain owns jobs, records, permissions and events; this lib reads, transforms, validates and writes files, and hands back every row in the shape of `data_transfer_record`.

**Everything is recorded.** Every row read or exported becomes a record, `succeeded` or `failed` — a row the parser cannot read, a row the schema refuses, a row the resource refuses. No row is ever filtered out.

| Lib | Role |
|---|---|
| `@turystack/nestjs-storage` | **Signs.** The download URL, and the four multipart calls. Never moves bytes. |
| `@turystack/nestjs-http` | **Carries.** `stream(url)` with `Range` to read; `put` of a binary part, with retry. |
| `@turystack/nestjs-file-transfer` | **Runs the loop.** Takes URLs and ports; reads, transforms, validates and writes by batch; writes the trail; keeps the deadline; resumes. Knows no S3. |

## Setup

Register the module once, in the app root of the worker:

```ts
import { FileTransferModule } from '@turystack/nestjs-file-transfer'
import { csvFormat } from '@turystack/nestjs-file-transfer/csv'
import { jsonFormat } from '@turystack/nestjs-file-transfer/json'
import { jsonlFormat } from '@turystack/nestjs-file-transfer/jsonl'

// worker app module
FileTransferModule.register({
  formats: [csvFormat(), jsonlFormat(), jsonFormat()],
  batchSize: 500, // default; a job's batchSize wins
})

// or read the configuration — the async form
FileTransferModule.register(fileTransferOptions)

function fileTransferOptions(config: ConfigService): FileTransferModuleOptions {
  return {
    formats: [csvFormat(), jsonlFormat()],
    http: { timeout: Number(config.get('FILE_TRANSFER_TIMEOUT_MILLISECONDS')) },
  }
}
```

- **The module is global.** `FileTransferService`, `FileReaderService` and `FileWriterService` are injectable anywhere once it is registered. The factory form needs `ConfigModule` (`@turystack/nestjs-config`); without it the boot fails. There is no separate `registerAsync`: the factory is the async form, as in every `@turystack` module.
- **Formats come from subpaths.** Each pulls only its parser: `/csv` needs `csv-parse` and `csv-stringify`, `/json` needs `stream-json`, `/jsonl` needs nothing. A job in a format the module was not given fails with `FileFormatNotSupportedError`.
- **Its own http client.** The module registers the client `file_transfer` with `HttpModule.forFeature`, inside itself — the lib is the adapter here, so the client stays in the module that uses it (backend pattern, ADP-4). Defaults: absolute `https` URLs only, private hosts blocked (`absoluteUrls`), retry on `GET` (until the headers) and `PUT` (a part is idempotent by number), 60 s per attempt (a part is 8 MiB), the body's idle timeout of `nestjs-http` (30 s). `http` replaces those options key by key. The name `file_transfer` is taken: another `forFeature('file_transfer')` in the same app fails the boot.
- **Boot checks.** No format, a format registered twice, a `batchSize` or `maxRowBytes` that is not a positive integer, or a `partSize` under 5 MiB fail the boot.

### The upload port

The destination of an export is a port of this lib, not the storage: the lib depends on `nestjs-http`, never on `nestjs-storage`. The app binds the port to the storage's multipart methods, per job:

```ts
// src/adapters/data-transfer/storage-object-uploads.ts
@Injectable()
export class StorageObjectUploads {
  constructor(private readonly storageService: StorageService) {}

  for(job: DataTransferJob): ObjectUploadPort {
    return new JobObjectUpload(this.storageService, 'DATA_TRANSFER_RESULT_CONTACT', job)
  }
}

class JobObjectUpload implements ObjectUploadPort {
  constructor(private readonly storageService: StorageService, private readonly context: StorageContextName, private readonly job: DataTransferJob) {}

  // every call carries the targets: the storage refuses a key buildFinalKey did not build from them
  private get targets() { return { targetId: this.job.organization_id, secondaryTargetId: this.job.data_transfer_job_id } }

  async create({ content_type, file_name }: CreateInput) {
    const { key, uploadId } = await this.storageService.createMultipartUpload({ context: this.context, contentType: contentTypeOf(content_type), fileName: file_name ?? 'export', ...this.targets })
    return { key, upload_id: uploadId }
  }
  signPart({ key, upload_id, part_number }: PartInput) { return this.storageService.signUploadPart({ context: this.context, key, uploadId: upload_id, partNumber: part_number, ...this.targets }) }
  async complete({ key, upload_id, parts }: CompleteInput) { const { sizeBytes } = await this.storageService.completeMultipartUpload({ context: this.context, key, uploadId: upload_id, parts: parts.map(toStoragePart), ...this.targets }); return { size_bytes: sizeBytes } }
  abort({ key, upload_id }: AbortInput) { return this.storageService.abortMultipartUpload({ context: this.context, key, uploadId: upload_id, ...this.targets }) }
}

function toStoragePart(part: UploadedPart) {
  return { partNumber: part.part_number, etag: part.etag }
}
```

`contentTypeOf` narrows the lib's `content_type` (a string) to the context's allowed types — the storage types `contentType` per context — and refuses any other. `CreateInput`, `PartInput`, `CompleteInput` and `AbortInput` are the parameter types of `ObjectUploadPort` (`Parameters<ObjectUploadPort['signPart']>[0]`, …). The use-case asks the injected `StorageObjectUploads` for the job's port — never builds one itself. The key comes from the storage's `create`, and the lib returns it in `upload.key` for the job to keep.

## Import

```ts
@Injectable()
export class ImportContacts {
  constructor(
    private readonly fileTransfer: FileTransferService,
    private readonly contactSink: ContactSink,          // DataSink<ContactRow>, over the resource's port
    private readonly records: DataTransferRecordSink,   // binds a TrailSink to the job
  ) {}

  private readonly toContact = rowFromSchema(contactRowSchema, mapContact)

  run(job: DataTransferJob, sourceUrl: string, resume?: ResumePosition): Promise<ImportResult> {
    return this.fileTransfer.import(this.configure.bind(this, job, sourceUrl, resume))
  }

  private configure(job: DataTransferJob, sourceUrl: string, resume: ResumePosition | undefined, transfer: ImportJob) {
    transfer
      .fromUrl(sourceUrl, { format: job.format })   // signDownload's URL, or any https link
      .columns(job.mapping)                         // column → file header
      .transform(this.toContact)
      .to(this.contactSink)                         // succeeded rows only
      .trail(this.records.for(job))                 // every row
      .resumeFrom(resume)                           // undefined = first invocation
      .deadline(this.deadlineOf(job))               // stops between batches
      .batchSize(500)
      .maxFileSize(this.maxFileSizeOf(job))
      .onProgress(this.logProgress)
  }
}

// module-private, named — never an inline lambda in the chain
function mapContact(values: SourceValues): z.input<typeof contactRowSchema> {
  return { name: String(values.name ?? ''), email: String(values.email ?? ''), company: String(values.company ?? '') }
}
```

Each batch, in order:

1. **Read.** Rows come from the file in stream. `columns` reads each row by the job's mapping — `{ name: 'nome' }` is *column → file header*, the `mapping` the job keeps. Without it, rows come by file header.
2. **Transform.** A row the parser could not read becomes `failed` with the parser's code. The others go through the transform, which returns a `RowResult`: `rowFromSchema(schema, map)`, or `rowSucceeded(data, context)` / `rowFailed(errors, context)` by hand.
3. **Apply.** The `succeeded` rows of the batch go to the `DataSink` in one call. It answers the rows it refused (`[{ row_number, errors }]`, `[]` when none); those turn `failed`.
4. **Record.** Every row of the batch goes to the `TrailSink` in one call.
5. **Deadline.** Past the deadline, the import stops here and returns `completed: false`.

When reading fails mid-file — a file that cannot be read further, a connection that broke, the size ceiling — the rows already handed over are applied and recorded first, then the error goes on. Rows the parser held but had not handed over are not recorded; the job fails anyway, and a resume reads them again.

The sink is idempotent per row: the resource's create is keyed by `<data_transfer_job_id>:<row_number>` (`DTR-4`), never by the record id: the sink runs before the trail, so the row has no record yet when it is created. A batch cut by a crash after step 3 is applied again by the next invocation and lands the same rows.

## Export

```ts
@Injectable()
export class ExportProducts {
  constructor(
    private readonly fileTransfer: FileTransferService,
    private readonly products: ProductSource,           // DataSource<Product>, over the port
    private readonly records: DataTransferRecordSink,
    private readonly objectUploads: StorageObjectUploads,
  ) {}

  run(job: DataTransferJob): Promise<ExportResult> {
    return this.fileTransfer.export(this.configure.bind(this, job))
  }

  private configure(job: DataTransferJob, transfer: ExportJob) {
    transfer
      .from(this.products.for(job))
      .transform(toProductRow)
      .toUpload(this.objectUploads.for(job), { format: job.format, columns: job.columns, file_name: job.file_name })
      .resumeFrom(job.result_upload ?? undefined)   // the UploadState of the last invocation
      .maxFileSize(this.maxFileSizeOf(job))
      .trail(this.records.for(job))
      .deadline(this.deadlineOf(job))
      .batchSize(500)
  }
}

function toProductRow(product: Product, context: TransformContext): RowResult<ProductRow> {
  if (product.price === null) {
    return rowFailed([{ column: 'price', code: 'price_missing' }], context)
  }
  return rowSucceeded({ id: product.id, name: product.name, price: product.price }, context)
}
```

Each batch: transform every item; record every row; write the `succeeded` ones. A `failed` row is not in the file but is in the trail. A `succeeded` row's `row_values` are the cells as written — its CSV `columns` with formulas defused, or the whole row for JSON/JSONL.

`DataSource.stream({ resume_from })` yields the rows from that row number on, **always in the same order** (a key, never an unordered scan): a resumed export asks for the row after the last one uploaded. `count()`, when given, is reported as `Progress.total`.

## Split

```ts
const { chunks, total } = await this.fileTransfer.split(this.configureSplit.bind(this, job, sourceUrl))

private configureSplit(job: DataTransferJob, sourceUrl: string, split: SplitJob) {
  split
    .fromUrl(sourceUrl, { format: job.format })
    .rows(100_000)
    .toUpload(this.objectUploads.for(job), { file_name: chunkName })
}

function chunkName(index: number): string {
  return `chunk-${index}.csv`
}
```

For a fan-out when a file does not fit in a few continuations: the file is cut into chunks of `rows` rows, one upload each, and each chunk is imported by its own invocation with `.rowOffset(chunk.row_offset)` — the records keep the original row numbers, so they share the job's `(data_transfer_job_id, row_number)` space.

- CSV and JSONL chunks are **the original bytes**, cut at row boundaries; a CSV chunk starts with the original BOM and header. A row that would fail to import fails the same way in its chunk — a split never drops nor repairs one.
- A JSON chunk is an array of the original elements, re-serialized (an element that is not an object stays as it was).
- A row is carried whole: a JSONL line above `maxRowBytes` plus the parser's 8 MiB read-ahead fails the split (`FileMalformedError`, `row_too_large`) instead of being held — the import would record it `failed`, the split cannot carry it without holding it.
- A split has no deadline and no resume. On any failure, the chunk being written is aborted and the error rethrown; chunks already completed stay — give their keys a prefix of the job's (the port decides the key) so a failed split is cleaned by prefix.

## Signatures

```ts
FileTransferModule.register(options: FileTransferModuleOptions | ((config: ConfigService) => FileTransferModuleOptions)): DynamicModule

type FileTransferModuleOptions = {
  formats: readonly FileFormatHandler[]   // csvFormat(), jsonlFormat(), jsonFormat()
  batchSize?: number                      // 500
  partSize?: number                       // 8 MiB, at least 5 MiB
  maxRowBytes?: number                    // 1 MiB
  http?: HttpClientOptions                // over the client's defaults
}

class FileTransferService {
  import(configure: (job: ImportJob) => void): Promise<ImportResult>
  export(configure: (job: ExportJob) => void): Promise<ExportResult>
  split(configure: (job: SplitJob) => void): Promise<SplitResult>
}

class ImportJob<T> {
  fromUrl(url: string, options: { format: DataTransferFormat; csv?: CsvReadOptions; maxRowBytes?: number }): this
  columns(mapping: Record<string, string>): this               // column → file header
  transform<U>(transform: RowTransform<SourceValues, U>): ImportJob<U>
  to(sink: DataSink<T>): this
  trail(sink: TrailSink<T>): this
  resumeFrom(position: ResumePosition | number | undefined): this
  deadline(at: Date | number): this
  batchSize(size: number): this
  maxFileSize(bytes: number): this
  rowOffset(rows: number): this
  onProgress(listener: (progress: Progress) => void | Promise<void>): this
}

class ExportJob<S, T extends ExportRow> {
  from<S2>(source: DataSource<S2>): ExportJob<S2, T>
  transform<U extends ExportRow>(transform: RowTransform<S, U>): ExportJob<S, U>
  toUpload(target: ObjectUploadPort, options: { format: DataTransferFormat; columns?: readonly string[]; csv?: CsvWriteOptions; file_name?: string; partSize?: number }): this
  resumeFrom(upload: UploadState | undefined): this
  maxFileSize(bytes: number): this
  trail(sink: TrailSink<T>): this
  deadline(at: Date | number): this
  batchSize(size: number): this
  onProgress(listener: ProgressListener): this
}

class SplitJob {
  fromUrl(url: string, options: { format: DataTransferFormat; csv?: CsvReadOptions; maxRowBytes?: number }): this
  rows(count: number): this
  toUpload(target: ObjectUploadPort, options?: { file_name?: (index: number) => string; partSize?: number }): this
  maxFileSize(bytes: number): this
}

class FileReaderService {
  open(url: string, options: ReaderOptions): FileReader
}
class FileReader {
  stream(): AsyncGenerator<ParsedRow>     // { row_number, values, errors, end_offset }
  metadata(): FileMetadata | null          // encoding, bom, delimiter, headers, size, status of the read
  bytesRead(): number                      // bytes received by the read (not the header GET)
}

class FileWriterService {
  open(target: ObjectUploadPort, options: WriterOptions): Promise<FileWriter>
}
class FileWriter {
  write(rows: readonly { row_number: number; values: ExportRow }[]): Promise<void>
  pause(through: number): Promise<UploadState>
  close(through: number): Promise<UploadState>
  abort(): Promise<void>
  state(): UploadState
}

rowFromSchema<S extends z.ZodType, I = SourceValues>(schema: S, map?: (input: I, context: TransformContext) => z.input<S>): RowTransform<I, z.output<S>>
rowSucceeded<T>(data: T, context: TransformContext): RowResult<T>
rowFailed<T>(errors: [DataTransferRowError, ...DataTransferRowError[]], context: TransformContext): RowResult<T>
failureCodeOf(error: unknown): 'file_too_large' | 'processing_error'
isTerminalFailure(error: unknown): boolean   // the export aborted its upload
```

### The contract

The types the model, this lib and react-ui share, in the model's spelling. The closed sets are Zod schemas exported beside their types (`dataTransferFormatSchema`, `dataTransferRowErrorSchema`, …) — the parity gate between the three reads them.

```ts
type DataTransferRowError = { column: string | null; code: string }   // null = whole row; never a message
type DataTransferRecord<T> = {
  row_number: number                                                   // 1 = first row under the header
  row_values: Partial<Record<keyof T & string, string | number | boolean | null>>
  status: 'pending' | 'succeeded' | 'failed'
  errors: DataTransferRowError[]                                       // [] unless failed
}
type DataTransferJobStatus = 'queued' | 'running' | 'succeeded' | 'failed'
type DataTransferFormat = 'csv' | 'json' | 'jsonl'
type DataTransferFailureCode = 'file_too_large' | 'processing_error'
type DataTransferPreview = { headers: string[]; rows: Record<string, string>[]; delimiter?: string; encoding: string }

type RowResult<T> = Omit<DataTransferRecord<T>, 'status'> &
  ({ status: 'succeeded'; data: T } | { status: 'failed'; data: null })   // never pending

type ImportResult = {
  total: number; succeeded: number; failed: number      // this invocation only
  completed: boolean                                     // false = stopped at the deadline
  resume_from?: number                                   // next row number
  resume_offset?: number                                 // CSV/JSONL: its byte offset
}
type ExportResult = Omit<ImportResult, 'resume_offset'> & { upload: UploadState }
type UploadState = {
  key: string; upload_id: string; parts: { part_number: number; etag: string }[]
  size_bytes: number; rows_written: number; last_row_number: number; completed: boolean
  stalls: number                                         // invocations in a row without a part
}
type DataSink<T> = { write(rows: readonly RowSucceeded<T>[]): Promise<readonly RowRejection[]> }
type TrailSink<T> = { write(records: readonly RowResult<T>[]): Promise<void> }
type DataSource<S> = { stream(input: { resume_from: number }): AsyncIterable<S>; count?(): Promise<number> }
type ObjectUploadPort = { create; signPart; complete; abort }   // see "The upload port"
```

The counters cover one invocation: rows reprocessed after a stop count again. The job's counts come from the records (`DTR-6`).

`DataTransferPreview` is the browser's: the preview reads the first 64 KB with `File.slice`, and nothing reaches the server at that step. The lib has no preview route and no `preview()`.

## Rules

### `rowFromSchema` codes

`safeParse` decides; each broken rule becomes `{ column, code }` — the first segment of the issue's path, `null` for the whole row — once per column and code. Never Zod's message: the frontend translates the code.

| The issue | `code` |
|---|---|
| Any rule broken by a value left blank (absent, `null`, `''`, spaces) | `required` |
| `invalid_format` (`z.email()`, `z.url()`, `z.uuid()` …) | `invalid_<format>` (`invalid_email`); a regex: `invalid_format` |
| A refine with `params: { code }` | that code (`price_missing`) |
| A table id (`PrefixedIdSchema('org')` of `@turystack/fields`), not of its table | `wrong_id_prefix` — another table's id; `invalid_id` — no id at all |
| A refine without it | `invalid` |
| Any other | Zod's code: `invalid_type`, `too_small`, `too_big`, `invalid_value` … |

The parser's own codes: `column_count_mismatch` (CSV, whole row), `invalid_encoding` (CSV field, JSONL line), `invalid_json` and `invalid_row` (JSONL line, JSON element that is not an object), `row_too_large` (JSONL line). The resource's (`contact_email_taken`) are the sink's.

### Batches and the trail

- Rows go in batches of `batchSize` (job → module → 500): the sink and the trail are called once per batch, the trail with every row of it.
- The trail **upserts** on `(data_transfer_job_id, row_number)`. A rerun — a resume after a crash, a reprocessed tail of an export — writes the same rows again, never twice.
- `Progress` comes after each batch: rows processed, succeeded and failed in this invocation, the last row number, bytes received from the source in this invocation (import, the parser's read-ahead included) or uploaded and buffered (export).

### Deadline

The deadline is checked **between batches only**. The batch in hand is applied and recorded, then the job stops and returns `completed: false`. A Lambda of 15 minutes runs with a deadline of ~13: the last batch has the remaining two to finish. The worker keeps where it stopped on the job and publishes a continuation that carries ids only; the next invocation reads the position from the job.

### Resume

**Import.** `resume_from` is the next row number; `resume_offset` is the **byte offset right after the last row processed** — where that next row starts, in the file's bytes. The job keeps both (`resume_from`, `resume_offset`), and the next invocation passes them back: `.resumeFrom({ row_number: resume_from, byte_offset: resume_offset })`.

- CSV and JSONL resume with `Range: bytes=<offset>-`. The offset is always a row boundary the parser itself reported — after the record's line break, never inside a quoted field, even one holding line breaks — so the next row starts at the first byte of the range.
- A CSV resume first reads the header: a GET from byte 0 that stops (cancels the body) right after it. Encoding, BOM and delimiter are decided again from the file's first bytes.
- A source that ignores `Range` (answers 200) sends the whole file: the bytes before the offset are counted and dropped, unparsed. A 416 at exactly the file's size means the previous invocation reached the end: nothing to read, `completed: true`. A 416 elsewhere, a 206 that starts at another offset, or a whole body (200) that ends before the offset fail with `FileRangeNotSupportedError` — the file changed.
- **Only a row number** (a fresh invocation that knows the highest `row_number` recorded, not the offset): `.resumeFrom(row_number)` reads from the start and skips the rows before it. Correct, only slower.
- **JSON** cannot resume by bytes: it re-reads from the start and skips. `resume_offset` is never set; a `byte_offset` for JSON fails with `FileTransferInvalidJobError` (`format_unseekable`).

**Export.** The multipart upload stays open between invocations. `ExportResult.upload` is its state — `key`, `upload_id`, the parts with their ETags, the rows and bytes inside them — and the job keeps it (`.resumeFrom(upload)` next time). Each invocation signs its parts as it goes: a part URL is signed just before its PUT, so no URL outlives the invocation.

- Only what reached the storage counts. At the deadline, a buffer of 5 MiB or more goes up as a part; a smaller one cannot (S3 refuses a small part that is not the last) and is dropped. `resume_from` is then the row after the last one uploaded; the next invocation re-reads, re-transforms and re-records those rows (upserted), and writes them again.
- A new file starts with its head (CSV: BOM and header; JSON: `[`) only while nothing was uploaded; a resumed JSON file continues with a `,`.
- **Progress or failure.** An invocation that stops without uploading a part made no progress (less than 5 MiB written before its deadline). `upload.stalls` counts them in a row; the third fails the export with `FileExportStalledError` instead of looping on continuations forever. Give the invocation more time, a faster source, or fewer columns.
- **Abort on a terminal failure only.** The lib aborts the upload, then rethrows, when the failure ends the export for good (`isTerminalFailure`): the size ceiling (`FileTooLargeError` → `failure_code: 'file_too_large'`), a stalled export, a broken job contract, a format not offered, a storage that does not confirm parts. Anything else — the network after its retries, the port, the trail's database, a bug in the transform — rethrows and **leaves the upload open**: a redelivery of the same invocation resumes from the `UploadState` the job kept (parts re-sent under the same numbers replace the old ones). When the worker gives the job up, it marks it `failed` and aborts the upload itself, `port.abort({ key, upload_id })` from the kept state.
- If the abort fails too, the error is `FileUploadAbortFailedError`, which names both codes (the codes only — the log rules keep a cause as its code); the parts stay until the bucket's `AbortIncompleteMultipartUpload` rule drops them (STORAGE.md).
- Reopening a completed upload fails (`upload_completed`).

### Parts

Parts are cut at row boundaries once the buffer reaches `partSize` (8 MiB), at most 10,000 of them (`parts_exhausted` past that — 80 GB at 8 MiB): every part but the last is at least 5 MiB, as S3 requires, and a part never splits a row. The buffer is one allocation of about a part, reused. Each part is `PUT` with the http client's retry — the body is a buffer, so a retry resends the same bytes to the same part number. A response without `ETag` fails with `FileUploadEtagMissingError`.

### Formats

| Format | Reading | Writing |
|---|---|---|
| `csv` (`csv-parse` · `csv-stringify`) | BOM, encoding (UTF-8, UTF-16LE, Windows-1252) and delimiter (`,` `;` tab `\|`) detected from the first 64 KB; quotes and line breaks inside a field; blank lines skipped; a row with too few or too many fields is `failed`; a header named twice fails the file (`duplicate_header`), an empty header (a trailing delimiter) is kept and its column not read | Quotes what needs it, CRLF, a UTF-8 BOM (`csv.bom`, default on), `columns` as the header; formulas defused |
| `jsonl` (no dependency) | One object per line, UTF-8, a blank line skipped, CRLF accepted; a bad line is a `failed` row | One object per line |
| `json` (`stream-json`) | A top-level array; each element assembled alone; an element that is not an object is a `failed` row | An array, one element per line |

- **Detection is the worker's.** The browser detects for the preview; the worker detects again from the bytes and trusts nothing it was told. Pass `csv: { delimiter, encoding }` only for a format you fixed yourself (a supplier's feed), never the browser's guess. Without a BOM, a sample that decodes as UTF-8 is UTF-8 and anything else is Windows-1252 (a spreadsheet saved as plain "CSV"). A sample of plain ASCII settles nothing (`encoding_settled: false`): UTF-8 is assumed until the first field that is not ASCII — if it decodes, the file is UTF-8 and a later field that does not is `invalid_encoding`; if it does not, the file is Windows-1252 from there on, which reads the same for everything before (ASCII). A split chunk decides for itself the same way; a UTF-16BE file fails (`encoding_not_supported`). Node's `TextDecoder('windows-1252')` decodes as Latin-1, so the lib maps the 0x80–0x9F range itself (`€`, `“`, `–` …).
- **Why these parsers.** `csv-parse` reports the exact byte count after each record (`info.bytes`), over raw bytes, which is what makes the byte-range resume exact; `csv-stringify` is its writer from the same project. `stream-json` assembles one array element at a time with backpressure. JSONL needs no parser: `\n` never occurs inside a UTF-8 sequence, so a line split is exact.
- **The whole file fails** (`FileMalformedError`) only when reading cannot go on: an unclosed quote (it swallows the rest of the CSV), a JSON syntax error, a CSV header missing, a CSV row above `maxRowBytes`. The records written before stay; the rows the parser held but had not handed over are not recorded — the job is `failed` anyway.

### Memory

Memory does not grow with the file. The import holds one batch of rows and the parser's read-ahead; the export holds one batch and one part buffer. Measured live (after a forced collection, heap plus array buffers) on synthetic files, in `file-transfer.memory.test.ts`:

| File | Import | Export (8 MiB parts, fake storage in-process) |
|---|---|---|
| 64 MB | +3–7 MB | +13–46 MB |
| 256 MB | +1–7 MB | +16–65 MB |
| 512 MB | +2–9 MB | +19–44 MB |
| 1 GB | +0–10 MB | +14–64 MB |

A split of a 256 MB JSON or JSONL file, sampled every 250 ms: +2 MB and +7 MB.

The suite runs 256 MB and asserts +32 MB (import) and +96 MB (export and both splits); `FILE_TRANSFER_MEMORY_MB=1024` runs the roadmap's 1 GB with the same code (the row above, ~35 s). One row is held whole: `maxRowBytes` (1 MiB) bounds it — a JSONL line above it is dropped as `row_too_large`, a CSV record above it fails the file. A JSON element is assembled whole and is not bounded by it.

### Security and limits

- **Formula injection.** The CSV writer prefixes `'` to a text value starting with `=`, `+`, `-`, `@`, tab or carriage return (OWASP), so a spreadsheet shows it instead of running it. A number is written as is (`-2`); the text `"-2"` becomes `'-2`. `csv: { escapeFormulas: false }` turns it off — a split never escapes, it copies bytes.
- **The only business limit is the file's size** (`max_file_size` per resource in the catalogue). Import: the presigned POST already refuses a larger upload; the worker checks again — a `Content-Length`/`Content-Range` above `maxFileSize` fails before the first row, and a body of unknown size fails once its bytes pass it. Export: the writer counts the bytes it writes and fails when the next row would pass the limit. Both: `FileTooLargeError`, `failure_code: 'file_too_large'`. There is no row-count limit.
- **URLs.** The client takes absolute `https` URLs only and refuses private hosts (`http.url_not_allowed`); no error and no log line keeps a URL's query, where a presigned URL carries its signature (HTTP.md, *Absolute URLs*).

## Errors

| `code` | Class | Status | When | On the error (log only) |
|---|---|---|---|---|
| `file_transfer.format_not_supported` | `FileFormatNotSupportedError` | 422 | The job's format has no handler in the module | `format` |
| `file_transfer.file_too_large` | `FileTooLargeError` | 422 | The source or the export passes `maxFileSize` | `maxSizeBytes`, `sizeBytes` |
| `file_transfer.range_not_supported` | `FileRangeNotSupportedError` | 502 | A resume's range starts elsewhere, or the file is shorter than the offset | `offset`, `problem` (`range_mismatch` · `offset_beyond_size`) |
| `file_transfer.file_malformed` | `FileMalformedError` | 422 | Reading cannot go on | `problem` (`unclosed_quote` · `invalid_json` · `no_header` · `duplicate_header` · `row_too_large` · `encoding_not_supported` · `invalid_csv`) |
| `file_transfer.export_stalled` | `FileExportStalledError` | 500 | Three invocations in a row stopped without uploading a part | `invocations` |
| `file_transfer.invalid_job` | `FileTransferInvalidJobError` | 500 | The calling code broke the job's contract | `problem` (`source_missing` · `transform_missing` · `sink_missing` · `trail_missing` · `columns_missing` · `batch_size_invalid` · `part_size_invalid` · `max_file_size_invalid` · `resume_invalid` · `format_unseekable` · `rejection_unknown_row` · `row_number_mismatch` · `errors_empty` · `rows_invalid` · `upload_completed` · `parts_exhausted`) |
| `file_transfer.etag_missing` | `FileUploadEtagMissingError` | 502 | A part's PUT answered no `ETag` | `partNumber` |
| `file_transfer.upload_abort_failed` | `FileUploadAbortFailedError` | 500 | An export failed and its abort failed too | `failure`, `abortFailure` (codes) |

Each is an `AppError` from `@turystack/exceptions` with its stable `code` (also the class' static `code`), a fixed human `message`, and its category's status and `instanceof`. Nothing goes to `metadata`: the body is `{ status_code, code, message }`, and the plain fields reach the log line only. The transport's errors are `nestjs-http`'s, unchanged (`http.unreachable`, `http.idle_timeout`, `http.url_not_allowed` …), as are the port's.

These run in a worker, not behind a route. When the worker gives a job up — at once for a terminal failure, after its retries for any other — it closes the job `failed` with `failureCodeOf(error)` (`file_too_large` for `FileTooLargeError`, `processing_error` for anything else) and, for an export whose failure was not terminal, aborts the upload from the kept state. Records already written stay.

## Testing

`@turystack/nestjs-file-transfer/testing` has the doubles a worker's tests need:

```ts
import { createMemoryTrail, LOCAL_HTTP_OPTIONS, startObjectUploadServer } from '@turystack/nestjs-file-transfer/testing'

const storage = await startObjectUploadServer()          // a local S3 multipart: port, uploads, objects
const trail = createMemoryTrail<ContactRow>()            // upserts by row_number; writes = each batch's size

const moduleRef = await Test.createTestingModule({
  imports: [FileTransferModule.register({ formats: [csvFormat()], http: LOCAL_HTTP_OPTIONS })],
}).compile()
```

- `startObjectUploadServer({ keepBytes })` serves the part URLs on 127.0.0.1, answers each PUT with its MD5 as `ETag`, and applies S3's rules at `complete`: parts sorted, ETags matched, every part but the last at least 5 MiB (`testing.entity_too_small`). `keepBytes: false` keeps sizes only, for a file of hundreds of MB.
- `LOCAL_HTTP_OPTIONS` lets the client reach a local server (`http`, loopback); the defaults refuse both.
- To silence the client's log lines, override it with the testing client of `nestjs-http`, letting the real network through for the local servers:

```ts
const http = createHttpTestingModule({ file_transfer: { ...LOCAL_HTTP_OPTIONS } })
http.agent.enableNetConnect()
Test.createTestingModule({ imports: [FileTransferModule.register({ formats, http: LOCAL_HTTP_OPTIONS })] })
  .overrideProvider(getHttpClientToken(FILE_TRANSFER_HTTP_CLIENT))
  .useValue(http.client(FILE_TRANSFER_HTTP_CLIENT))
```

A test of a resumed read needs a server that honours `Range` (206, and 416 with `Content-Range: bytes */<size>`); `MockAgent` answers a body in one piece, so chunk boundaries and a body broken halfway need a real socket.

## Reference worker

`example/`, at the root of this package's repository, is a worker that compiles and is tested end to end, outside the published package: the Data Transfer domain reduced to its two tables, one resource (`contact`), the two SQS → Lambda handlers, and the sweep that requeues a stalled job.

| Piece | Where |
|---|---|
| `import_requested` / `export_requested` handlers, `Serverless.create` | `example/apps/workers/src/data-transfer/*.handler.ts` |
| Deadline from the invocation budget, last delivery from SQS's receive count | `example/apps/workers/src/data-transfer/data-transfer.delivery.ts` |
| One invocation of an import / an export | `example/domains/data-transfer/src/use-cases/run-*/` |
| Recovery sweep (`schedule`) | `example/apps/workers/src/data-transfer/requeue-stalled-jobs.handler.ts`, `…/use-cases/requeue-stalled-jobs/` |
| Trail (upsert on `(data_transfer_job_id, row_number)`) and counts (`DTR-6`) | `example/domains/data-transfer/src/ports/data-transfer-record.trail.ts` |
| Upload port over the storage's multipart | `example/domains/data-transfer/src/ports/storage-object-uploads.ts` |
| The resource: sink keyed by `<data_transfer_job_id>:<row_number>`, ordered source | `example/domains/contact/src/data-transfer/contact.data-transfer.ts` |

- **State lives on the job.** The events carry ids only; an invocation reads `resume_from`/`resume_offset` (import) or `result_upload` (export) from the job, and writes the next position — and asks for the next invocation — only if the job is still as it found it (`updated_at`). A late or duplicated delivery that finds the job moved on stops quietly: the invocation that moved it carries the job.
- **Giving up.** A failure the next delivery cannot fix — a terminal one (`isTerminalFailure`; for an import also `FileMalformedError` and `FileRangeNotSupportedError`) — or any failure on the queue's last delivery closes the job `failed` with `failureCodeOf(error)` and aborts the export's upload. Before that, a failure is rethrown for SQS; an upload the invocation opened with nothing on the job pointing at it is aborted first, so a retry never leaves one behind.
- **Recovery sweep.** The next invocation is asked for after the write, at most once. A `schedule` handler (`requeue-stalled-jobs.handler.ts`) finds `queued`/`running` jobs not written for longer than any invocation runs, claims each by moving its `updated_at`, adds 1 to `requeue_count` and publishes its request again. Past 3 requests in a row with nothing moving the job, it fails the job with `processing_error` and aborts the export's upload; every move by an invocation resets the count. That is why the worker writes `updated_at` only when it starts, stops and closes — never per batch: it is the version every move is guarded by (`DTR-4`).
- **Export order.** The source reads in `contact_id` order, under the job's frozen `filters` (the resource's filter schema, an unknown key refused), the contacts that existed, and were not removed, when the job was requested — it reads soft-deleted rows and judges them by `deleted_at` — so a contact created or removed mid-export moves no row of a continuation.
- **The test needs no AWS.** It boots each handler's own module through `Serverless.create` with a test root (tables in memory, a storage that signs against `node:http` servers, EventBridge recorded) and invokes the lambda with raw SQS and Scheduler events. It covers a whole import; an import stopped at the deadline and resumed by byte range; a batch rerun after a crash; a continuation delivered again late and two copies at once; a file above the limit and a failure on the last delivery; an export over three invocations to the same bytes as one, with contacts removed in between; a failed first export invocation leaving no upload open; an export given up on its last delivery; filters; and the sweep, with overlapping runs and its ceiling.

## Peer dependencies

| Package | Version | When needed |
|---|---|---|
| `@nestjs/common` · `@nestjs/core` · `reflect-metadata` | `^11.0.0` · `^11.0.0` · `^0.2.0` | Always |
| `@turystack/exceptions` | `^1.0.0` | Always — the coded errors |
| `@turystack/nestjs-config` | `^1.0.0` | Always — `ConfigService` is the factory form's injection token |
| `@turystack/nestjs-http` | `^1.0.0` (with `stream` and `absoluteUrls`) | Always — the transport |
| `zod` | `^4.0.0` | Always — the contract schemas and `rowFromSchema` |
| `csv-parse` · `csv-stringify` | `^7.0.0` · `^6.9.0` | Only for `/csv` |
| `stream-json` | `^3.7.0` | Only for `/json` |
