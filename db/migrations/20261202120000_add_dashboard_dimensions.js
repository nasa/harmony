// Adds dimensions and metrics to the admin dashboard stats tables (see
// services/harmony/app/models/work-items-stats.ts):
//   - work_items records the time the service pod reported spending on a work item (pod_duration),
//     separately from the total duration, which also includes the update queue and processing, and
//     a summary of the downloads the service made (download_stats)
//   - the service and user level stats get pod duration metrics
//   - the user level stats and job stats are also keyed by service chain (the job's service_name)
//     and collection, so the dashboard can break work down and filter by them
//   - the job stats get a duration histogram, for job duration percentiles
//   - a new table family aggregates the downloads by host (download site)
// Rows aggregated before this migration have '' for the new key columns.

// The number of job duration histogram buckets (see JOB_DURATION_BUCKET_UPPER_BOUNDS_MS)
const NUM_JOB_DURATION_BUCKETS = 8;

/**
 * Adds the pod duration metric columns
 * @param t - the knex table builder
 */
function addPodDurationColumns(t) {
  t.bigInteger('pod_duration_count').notNullable().defaultTo(0);
  t.bigInteger('sum_pod_duration_ms').notNullable().defaultTo(0);
  t.bigInteger('max_pod_duration_ms').notNullable().defaultTo(0);
}

exports.up = async function up(knex) {
  await knex.schema.alterTable('work_items', (t) => {
    t.float('pod_duration').notNullable().defaultTo(-1);
    t.text('download_stats');
  });

  for (const table of ['work_items_stats', 'work_items_stats_hourly']) {
    await knex.schema.alterTable(table, addPodDurationColumns);
  }

  for (const [table, timeColumn] of [['user_work_items_stats', 'minute'], ['user_work_items_stats_hourly', 'hour']]) {
    await knex.schema.alterTable(table, (t) => {
      t.string('service_chain').notNullable().defaultTo('');
      t.string('collection', 1024).notNullable().defaultTo('');
      addPodDurationColumns(t);
      t.dropPrimary();
    });
    await knex.schema.alterTable(table, (t) => {
      t.primary([timeColumn, 'username', 'service_chain', 'collection', 'service_id', 'status']);
      t.index(['service_chain', timeColumn]);
    });
  }

  for (const [table, timeColumn] of [['job_stats', 'minute'], ['job_stats_hourly', 'hour']]) {
    await knex.schema.alterTable(table, (t) => {
      t.string('service_chain').notNullable().defaultTo('');
      t.string('collection', 1024).notNullable().defaultTo('');
      for (let i = 0; i < NUM_JOB_DURATION_BUCKETS; i++) {
        t.bigInteger(`job_duration_bucket_${i}`).notNullable().defaultTo(0);
      }
      t.dropPrimary();
    });
    await knex.schema.alterTable(table, (t) => {
      t.primary([timeColumn, 'username', 'service_chain', 'collection', 'is_async', 'status']);
    });
  }

  for (const [table, timeColumn] of [['work_items_download_stats', 'minute'], ['work_items_download_stats_hourly', 'hour']]) {
    await knex.schema.createTable(table, (t) => {
      t.timestamp(timeColumn).notNullable();
      t.string('service_id').notNullable();
      t.string('host').notNullable();
      // the status of the work items that made the downloads
      t.string('status').notNullable();
      t.bigInteger('work_item_count').notNullable().defaultTo(0);
      t.bigInteger('download_count').notNullable().defaultTo(0);
      t.double('sum_bytes').notNullable().defaultTo(0);
      t.bigInteger('sum_download_ms').notNullable().defaultTo(0);
      t.bigInteger('max_download_ms').notNullable().defaultTo(0);
      t.primary([timeColumn, 'service_id', 'host', 'status']);
      t.index(['host', timeColumn]);
    });
  }
};

exports.down = async function down(knex) {
  for (const table of ['work_items_download_stats', 'work_items_download_stats_hourly']) {
    await knex.schema.dropTableIfExists(table);
  }

  // the rows that only differ by the removed key columns are combined back into one
  for (const [table, timeColumn] of [['job_stats', 'minute'], ['job_stats_hourly', 'hour']]) {
    await knex.raw(`
      CREATE TEMPORARY TABLE ${table}_combined AS
      SELECT ${timeColumn}, username, is_async, status, SUM(count) AS count,
        SUM(sum_duration_ms) AS sum_duration_ms, MAX(max_duration_ms) AS max_duration_ms,
        SUM(sum_granules) AS sum_granules, SUM(sum_input_size) AS sum_input_size,
        SUM(sum_output_size) AS sum_output_size
      FROM ${table} GROUP BY 1, 2, 3, 4`);
    await knex(table).del();
    await knex.schema.alterTable(table, (t) => {
      t.dropPrimary();
      t.dropColumn('service_chain');
      t.dropColumn('collection');
      for (let i = 0; i < NUM_JOB_DURATION_BUCKETS; i++) {
        t.dropColumn(`job_duration_bucket_${i}`);
      }
    });
    await knex.raw(`INSERT INTO ${table} SELECT * FROM ${table}_combined`);
    await knex.raw(`DROP TABLE ${table}_combined`);
    await knex.schema.alterTable(table, (t) => {
      t.primary([timeColumn, 'username', 'is_async', 'status']);
    });
  }

  for (const [table, timeColumn] of [['user_work_items_stats', 'minute'], ['user_work_items_stats_hourly', 'hour']]) {
    await knex.raw(`
      CREATE TEMPORARY TABLE ${table}_combined AS
      SELECT ${timeColumn}, username, service_id, status, SUM(count) AS count,
        SUM(duration_count) AS duration_count, SUM(sum_duration_ms) AS sum_duration_ms,
        MAX(max_duration_ms) AS max_duration_ms, SUM(retry_count) AS retry_count,
        SUM(sum_items_size) AS sum_items_size
      FROM ${table} GROUP BY 1, 2, 3, 4`);
    await knex(table).del();
    await knex.schema.alterTable(table, (t) => {
      t.dropIndex(['service_chain', timeColumn]);
      t.dropPrimary();
      t.dropColumn('service_chain');
      t.dropColumn('collection');
      for (const column of ['pod_duration_count', 'sum_pod_duration_ms', 'max_pod_duration_ms']) {
        t.dropColumn(column);
      }
    });
    await knex.raw(`INSERT INTO ${table} SELECT * FROM ${table}_combined`);
    await knex.raw(`DROP TABLE ${table}_combined`);
    await knex.schema.alterTable(table, (t) => {
      t.primary([timeColumn, 'username', 'service_id', 'status']);
    });
  }

  for (const table of ['work_items_stats', 'work_items_stats_hourly']) {
    await knex.schema.alterTable(table, (t) => {
      for (const column of ['pod_duration_count', 'sum_pod_duration_ms', 'max_pod_duration_ms']) {
        t.dropColumn(column);
      }
    });
  }

  await knex.schema.alterTable('work_items', (t) => {
    t.dropColumn('pod_duration');
    t.dropColumn('download_stats');
  });
};
