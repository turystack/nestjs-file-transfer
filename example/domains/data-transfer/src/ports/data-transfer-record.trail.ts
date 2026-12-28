import { Injectable } from '@nestjs/common'
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import type {
	DataTransferRecordStatus,
	RowResult,
	TrailSink,
} from '@turystack/nestjs-file-transfer'

import type { DataTransferJob } from '../entities/data-transfer-job/data-transfer-job.entity.js'
import type { DataTransferCounts } from '../entities/data-transfer-job/data-transfer-job.types.js'
import { DataTransferRecord } from '../entities/data-transfer-record/data-transfer-record.entity.js'

/**
 * Rows per `upsertMany`. One statement binds every column of every row, and
 * Postgres stops at 65 535 parameters — 5 957 rows of the 11 columns it writes,
 * past which the repository refuses the call instead of splitting it.
 */
const RECORDS_PER_STATEMENT = 5000

/**
 * Binds the lib's trail to `data_transfer_record`, per job. A batch is
 * upserted on `(data_transfer_job_id, row_number)` in one statement (two,
 * past `RECORDS_PER_STATEMENT`): a batch read again — after a crash, or the
 * tail an export re-reads — writes the same records, never a second one. The
 * lib hands each row of a batch once, so no two rows share the key.
 */
@Injectable()
export class DataTransferRecordTrail {
	constructor(
		@InjectRepository('data_transfer_record')
		private readonly data_transfer_record: Repository<'data_transfer_record'>,
	) {}

	for<T>(job: DataTransferJob): TrailSink<T> {
		return {
			write: this.write.bind(this, job),
		}
	}

	/** The job's counts, always from its records — never stored (`DTR-6`). */
	async counts(job: DataTransferJob): Promise<DataTransferCounts> {
		const [succeeded, failed] = await Promise.all([
			this.countOf(job, 'succeeded'),
			this.countOf(job, 'failed'),
		])

		return {
			failed,
			succeeded,
			total: succeeded + failed,
		}
	}

	private countOf(
		job: DataTransferJob,
		status: DataTransferRecordStatus,
	): Promise<number> {
		return this.data_transfer_record.count({
			where: (fields, { and, eq }) =>
				and(
					eq(fields.data_transfer_job_id, job.data_transfer_job_id),
					eq(fields.status, status),
				),
		})
	}

	private async write<T>(
		job: DataTransferJob,
		records: readonly RowResult<T>[],
	): Promise<void> {
		for (
			let start = 0;
			start < records.length;
			start += RECORDS_PER_STATEMENT
		) {
			await this.data_transfer_record.upsertMany({
				data: records
					.slice(start, start + RECORDS_PER_STATEMENT)
					.map((record) => DataTransferRecord.of(job, record)),
				target: [
					'data_transfer_job_id',
					'row_number',
				],
				// The scope, as on every upsert of a tenant's table.
				where: (fields, { eq }) =>
					eq(fields.organization_id, job.organization_id),
			})
		}
	}
}
