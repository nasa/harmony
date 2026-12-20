const INDEX_NAME = 'jobs_username_id_index';

exports.config = { transaction: false };

exports.up = async function (knex) {
  await knex.raw(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS ?? ON jobs (username, id)',
    [INDEX_NAME]
  );
};

exports.down = async function (knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [INDEX_NAME]);
};
