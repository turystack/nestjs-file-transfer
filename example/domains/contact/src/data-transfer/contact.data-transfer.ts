import type {
	DataTransferJob,
	DataTransferResourcePort,
} from '@acme/data-transfer'
import { Injectable } from '@nestjs/common'
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import {
	type DataSink,
	type DataSource,
	type ExportJob,
	type ImportJob,
	type RowRejection,
	type RowSucceeded,
	rowFromSchema,
	type SourceValues,
} from '@turystack/nestjs-file-transfer'
import type { z } from 'zod'

import { Contact } from '../entities/contact/contact.entity.js'
import {
	contactExportFiltersSchema,
	contactTransferRowSchema,
} from '../entities/contact/contact.schema.js'
import type { ContactTransferRow } from '../entities/contact/contact.types.js'

/** Read in pages of this many, in `contact_id` order — a prefixed id, time first, so creation order. */
const PAGE_SIZE = 1000

type ExportedContact = Pick<Contact, 'company' | 'email' | 'name'>

/** The row code a resource refusal records; the frontend translates it. */
const EMAIL_TAKEN = 'contact_email_taken'

/**
 * The contact entry of the Data Transfer catalogue: how a file row becomes a
 * contact, and which contacts an export writes, in which order.
 */
@Injectable()
export class ContactDataTransfer implements DataTransferResourcePort {
	private readonly toContactRow = rowFromSchema(
		contactTransferRowSchema,
		fromFileRow,
	)

	private readonly toExportRow = rowFromSchema(
		contactTransferRowSchema,
		fromContact,
	)

	constructor(
		@InjectRepository('contact')
		private readonly contact: Repository<'contact'>,
	) {}

	configureImport(transfer: ImportJob, job: DataTransferJob) {
		return transfer.transform(this.toContactRow).to(this.sinkFor(job))
	}

	configureExport(transfer: ExportJob, job: DataTransferJob) {
		return transfer.from(this.sourceFor(job)).transform(this.toExportRow)
	}

	private sinkFor(job: DataTransferJob): DataSink<ContactTransferRow> {
		return {
			write: this.create.bind(this, job),
		}
	}

	private sourceFor(job: DataTransferJob): DataSource<ExportedContact> {
		return {
			stream: this.stream.bind(this, job),
		}
	}

	/**
	 * Creates a batch, one row at a time, as an upsert on the row's key: a
	 * batch run again, or by two invocations at once, lands one contact per
	 * row. An email another contact holds — removed ones included, the unique
	 * index keeps theirs — refuses the row; the index on
	 * `(organization_id, email)` backs that read against a racing writer.
	 */
	private async create(
		job: DataTransferJob,
		rows: readonly RowSucceeded<ContactTransferRow>[],
	): Promise<RowRejection[]> {
		const rejections: RowRejection[] = []

		for (const row of rows) {
			const rejection = await this.createOne(job, row)

			if (rejection) {
				rejections.push(rejection)
			}
		}

		return rejections
	}

	private async createOne(
		job: DataTransferJob,
		row: RowSucceeded<ContactTransferRow>,
	): Promise<RowRejection | undefined> {
		const data_transfer_row_key = Contact.dataTransferRowKey(
			job.data_transfer_job_id,
			row.row_number,
		)

		const taken = await this.contact.exists({
			where: (fields, { and, eq, isNull, ne, or }) =>
				and(
					eq(fields.organization_id, job.organization_id),
					eq(fields.email, row.data.email),
					or(
						isNull(fields.data_transfer_row_key),
						ne(fields.data_transfer_row_key, data_transfer_row_key),
					),
				),
			withDeleted: true,
		})

		if (taken) {
			return {
				errors: [
					{
						code: EMAIL_TAKEN,
						column: 'email',
					},
				],
				row_number: row.row_number,
			}
		}

		await this.contact.upsert({
			data: {
				company: row.data.company,
				data_transfer_row_key,
				email: row.data.email,
				name: row.data.name,
				organization_id: job.organization_id,
				workspace_id: job.workspace_id,
			},
			target: [
				'data_transfer_row_key',
			],
			// The scope: a key that matched another organization's contact
			// fails the write instead of moving that contact into this one.
			where: (fields, { eq }) =>
				eq(fields.organization_id, job.organization_id),
		})

		return undefined
	}

	/**
	 * The job's contacts from `resume_from` on, always in `contact_id` order,
	 * as they stood when the job was requested: its organization (and
	 * workspace), its frozen `filters`, created before it, and not removed
	 * before it. A contact
	 * created or removed mid-export moves no row of a continuation — which is
	 * why the read sees removed rows (`withDeleted`) and judges them by
	 * `deleted_at`. Only a physical delete (`purge*`) still shifts them, so
	 * contacts are removed by soft delete.
	 */
	private async *stream(
		job: DataTransferJob,
		{
			resume_from,
		}: {
			resume_from: number
		},
	): AsyncGenerator<ExportedContact> {
		const filters = contactExportFiltersSchema.parse(job.filters ?? {})
		let after: Contact['contact_id'] | undefined
		let offset = resume_from - 1

		while (true) {
			const page = await this.contact.findMany({
				limit: PAGE_SIZE,
				offset,
				orderBy: (fields, { asc }) => [
					asc(fields.contact_id),
				],
				where: (fields, { and, eq, gt, isNull, lte, or }) =>
					and(
						eq(fields.organization_id, job.organization_id),
						job.workspace_id === null
							? undefined
							: eq(fields.workspace_id, job.workspace_id),
						filters.company === undefined
							? undefined
							: eq(fields.company, filters.company),
						lte(fields.created_at, job.created_at),
						or(
							isNull(fields.deleted_at),
							gt(fields.deleted_at, job.created_at),
						),
						after === undefined ? undefined : gt(fields.contact_id, after),
					),
				withDeleted: true,
			})

			yield* page.map(exportedOf)

			const last = page.at(-1)

			if (page.length < PAGE_SIZE || !last) {
				return
			}

			after = last.contact_id
			offset = 0
		}
	}
}

function fromFileRow(
	values: SourceValues,
): z.input<typeof contactTransferRowSchema> {
	return {
		company: textOf(values.company),
		email: textOf(values.email),
		name: textOf(values.name),
	}
}

/**
 * What an export reads of a contact: the transferable columns only. A row the
 * export refuses is recorded with these values, never the internal ones.
 */
function exportedOf(contact: Contact): ExportedContact {
	return {
		company: contact.company,
		email: contact.email,
		name: contact.name,
	}
}

function fromContact(
	contact: ExportedContact,
): z.input<typeof contactTransferRowSchema> {
	return {
		company: contact.company ?? '',
		email: contact.email,
		name: contact.name,
	}
}

/** A CSV cell is text already; a JSON number or boolean is read as its text. */
function textOf(value: unknown): string {
	if (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return String(value)
	}

	return ''
}
