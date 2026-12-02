--- This file contains the commands to create a database from scratch

CREATE TABLE `jobs` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `requestId` char(36) not null,
  `username` varchar(255) not null,
  `status` text check (`status` in ('accepted', 'running', 'running_with_errors', 'successful', 'failed', 'canceled', 'paused', 'previewing', 'complete_with_errors')) not null,
  `message` varchar(4096) not null,
  `progress` integer not null,
  `batchesCompleted` integer not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  `request` varchar(4096) not null default 'unknown',
  `isAsync` boolean,
  `numInputGranules` integer not null default 0,
  `collectionIds` text not null,
  `ignoreErrors` boolean not null,
  `destination_url` varchar(8192),
  `service_name` varchar(255),
  `provider_id` varchar(255),
  `original_data_size` double precision,
  `output_data_size` double precision,
  `request_checksum` varchar(255)
);

CREATE TABLE `job_links` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `href` varchar(4096) not null,
  `type` varchar(255),
  `title` varchar(255),
  `rel` varchar(255),
  `temporalStart` datetime,
  `temporalEnd` datetime,
  `bbox` varchar(255),
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID) REFERENCES jobs(jobID)
);

CREATE TABLE `job_messages` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `url` varchar(4096) not null,
  `message` varchar(4096) not null,
  `level` varchar(255) check (
  `level` in (
    'error',
    'warning'
  )
  ) not null default 'error',
  `message_category` varchar(255),
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID) REFERENCES jobs(jobID)
);

CREATE TABLE `raw_labels` (
  `id` integer not null primary key autoincrement,
  `value` varchar(255) not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  UNIQUE(value)
);

CREATE TABLE `jobs_raw_labels` (
  `id` integer not null primary key autoincrement,
  `job_id` char(36) not null,
  `label_id` integer not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(job_id) REFERENCES jobs(jobID)
  FOREIGN KEY(label_id) REFERENCES raw_labels(id)
  UNIQUE(job_id, label_id)
);

CREATE TABLE `users_labels` (
  `id` integer not null primary key autoincrement,
  `username` varchar(255) not null,
  `value` varchar(255) not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  UNIQUE(username, value)
);

CREATE TABLE `work_items` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `workflowStepIndex` integer not null,
  `scrollID` varchar(4096),
  `serviceID` varchar(255) not null,
  `status` varchar(255) check (`status` in ('ready', 'queued', 'running', 'successful', 'failed', 'canceled', 'warning')) not null,
  `message_category` varchar(255),
  `stacCatalogLocation` varchar(255),
  `totalItemsSize` double precision not null default 0,
  `outputItemSizesJson` text,
  `retryCount` integer not null default 0,
  `duration` float not null default -1.0,
  `pod_duration` float not null default -1.0,
  `download_stats` text,
  `sortIndex` integer not null default 0,
  `startedAt` datetime,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID) REFERENCES jobs(jobID)
  FOREIGN KEY(jobID, workflowStepIndex) REFERENCES workflow_steps(jobID, stepIndex)
);

CREATE TABLE `workflow_steps` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `serviceID` varchar(255) not null,
  `stepIndex` integer not null,
  `workItemCount` integer not null,
  `hasAggregatedOutput` boolean not null default false,
  `isBatched` boolean not null default false,
  `is_complete` boolean not null default false,
  `is_sequential` boolean not null default false,
  `always_wait_for_prior_step` boolean not null default false,
  `maxBatchInputs` integer,
  `maxBatchSizeInBytes` integer,
  `operation` text not null,
  `completed_work_item_count` integer not null default 0,
  `progress_weight` float not null default 1.0,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID) REFERENCES jobs(jobID),
  UNIQUE(jobID, stepIndex)
);

CREATE TABLE `batches` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `serviceID` varchar(255) not null,
  `batchID` integer not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID, serviceID) REFERENCES workflow_steps(jobID, serviceID)
);

CREATE TABLE `batch_items` (
  `id` integer not null primary key autoincrement,
  `jobID` char(36) not null,
  `serviceID` varchar(255) not null,
  `batchID` integer,
  `stacItemUrl` char(4096),
  `itemSize` double precision not null default 0,
  `sortIndex` integer not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(jobID, serviceID) REFERENCES workflow_steps(jobID, serviceID)
);

CREATE TABLE `user_work` (
  `id` integer not null primary key autoincrement,
  `username` varchar(255) not null,
  `service_id` varchar(255) not null,
  `ready_count` integer not null default 0,
  `running_count` integer not null default 0,
  `job_id` char(36) not null,
  `is_async` boolean,
  `last_worked` datetime not null,
  `average_duration` integer,
  `completed_count` integer not null default 0,
  `failed_count` integer not null default 0,
  `failed_sum_duration_ms` bigint not null default 0,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  FOREIGN KEY(job_id) REFERENCES jobs(jobID),
  UNIQUE(job_id, service_id)
);

CREATE TABLE `user_work_history` (
  `id` integer not null primary key autoincrement,
  `job_id` char(36) not null,
  `service_id` varchar(255) not null,
  `username` varchar(255) not null,
  `is_async` boolean,
  `completed_count` integer not null default 0,
  `sum_duration_ms` bigint not null default 0,
  `failed_count` integer not null default 0,
  `failed_sum_duration_ms` bigint not null default 0,
  `first_worked_at` datetime,
  `retired_at` datetime not null,
  `createdAt` datetime not null,
  `updatedAt` datetime not null,
  UNIQUE(job_id, service_id)
);

CREATE TABLE `service_deployment` (
  `enabled` boolean,
  `message` varchar(4096),
  `updatedAt` datetime not null
);

INSERT INTO service_deployment (enabled, message, updatedAt) VALUES (true, '', CURRENT_TIMESTAMP);

CREATE TABLE `service_deployments` (
  `id` integer not null primary key autoincrement,
  `deployment_id` char(36) not null,
  `username` varchar(255) not null,
  `service` varchar(255) not null,
  `tag` varchar(255) not null,
  `regression_test_version` varchar(255),
  `status` text check (`status` in ('running', 'successful', 'failed')) not null,
  `message` varchar(4096),
  `createdAt` datetime not null,
  `updatedAt` datetime not null
);

CREATE TABLE `work_items_stats` (
  `minute` datetime not null,
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `duration_count` bigint not null default 0,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `retry_count` bigint not null default 0,
  `sum_items_size` double precision not null default 0,
  `pod_duration_count` bigint not null default 0,
  `sum_pod_duration_ms` bigint not null default 0,
  `max_pod_duration_ms` bigint not null default 0,
  `duration_bucket_0` bigint not null default 0,
  `duration_bucket_1` bigint not null default 0,
  `duration_bucket_2` bigint not null default 0,
  `duration_bucket_3` bigint not null default 0,
  `duration_bucket_4` bigint not null default 0,
  `duration_bucket_5` bigint not null default 0,
  `duration_bucket_6` bigint not null default 0,
  `duration_bucket_7` bigint not null default 0,
  PRIMARY KEY (`minute`, `service_id`, `status`)
);

CREATE TABLE `work_items_stats_hourly` (
  `hour` datetime not null,
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `duration_count` bigint not null default 0,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `retry_count` bigint not null default 0,
  `sum_items_size` double precision not null default 0,
  `pod_duration_count` bigint not null default 0,
  `sum_pod_duration_ms` bigint not null default 0,
  `max_pod_duration_ms` bigint not null default 0,
  `duration_bucket_0` bigint not null default 0,
  `duration_bucket_1` bigint not null default 0,
  `duration_bucket_2` bigint not null default 0,
  `duration_bucket_3` bigint not null default 0,
  `duration_bucket_4` bigint not null default 0,
  `duration_bucket_5` bigint not null default 0,
  `duration_bucket_6` bigint not null default 0,
  `duration_bucket_7` bigint not null default 0,
  PRIMARY KEY (`hour`, `service_id`, `status`)
);

CREATE TABLE `user_work_items_stats` (
  `minute` datetime not null,
  `username` varchar(255) not null,
  `service_chain` varchar(255) not null default '',
  `collection` varchar(1024) not null default '',
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `duration_count` bigint not null default 0,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `retry_count` bigint not null default 0,
  `sum_items_size` double precision not null default 0,
  `pod_duration_count` bigint not null default 0,
  `sum_pod_duration_ms` bigint not null default 0,
  `max_pod_duration_ms` bigint not null default 0,
  PRIMARY KEY (`minute`, `username`, `service_chain`, `collection`, `service_id`, `status`)
);

CREATE TABLE `user_work_items_stats_hourly` (
  `hour` datetime not null,
  `username` varchar(255) not null,
  `service_chain` varchar(255) not null default '',
  `collection` varchar(1024) not null default '',
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `duration_count` bigint not null default 0,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `retry_count` bigint not null default 0,
  `sum_items_size` double precision not null default 0,
  `pod_duration_count` bigint not null default 0,
  `sum_pod_duration_ms` bigint not null default 0,
  `max_pod_duration_ms` bigint not null default 0,
  PRIMARY KEY (`hour`, `username`, `service_chain`, `collection`, `service_id`, `status`)
);

CREATE TABLE `work_items_failure_stats` (
  `minute` datetime not null,
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `message_category` varchar(255) not null,
  `count` integer not null,
  PRIMARY KEY (`minute`, `service_id`, `status`, `message_category`)
);

CREATE TABLE `work_items_failure_stats_hourly` (
  `hour` datetime not null,
  `service_id` varchar(255) not null,
  `status` varchar(255) not null,
  `message_category` varchar(255) not null,
  `count` integer not null,
  PRIMARY KEY (`hour`, `service_id`, `status`, `message_category`)
);

CREATE TABLE `job_stats` (
  `minute` datetime not null,
  `username` varchar(255) not null,
  `service_chain` varchar(255) not null default '',
  `collection` varchar(1024) not null default '',
  `is_async` boolean not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `sum_granules` bigint not null default 0,
  `sum_input_size` double precision not null default 0,
  `sum_output_size` double precision not null default 0,
  `job_duration_bucket_0` bigint not null default 0,
  `job_duration_bucket_1` bigint not null default 0,
  `job_duration_bucket_2` bigint not null default 0,
  `job_duration_bucket_3` bigint not null default 0,
  `job_duration_bucket_4` bigint not null default 0,
  `job_duration_bucket_5` bigint not null default 0,
  `job_duration_bucket_6` bigint not null default 0,
  `job_duration_bucket_7` bigint not null default 0,
  PRIMARY KEY (`minute`, `username`, `service_chain`, `collection`, `is_async`, `status`)
);

CREATE TABLE `job_stats_hourly` (
  `hour` datetime not null,
  `username` varchar(255) not null,
  `service_chain` varchar(255) not null default '',
  `collection` varchar(1024) not null default '',
  `is_async` boolean not null,
  `status` varchar(255) not null,
  `count` integer not null,
  `sum_duration_ms` bigint not null default 0,
  `max_duration_ms` bigint not null default 0,
  `sum_granules` bigint not null default 0,
  `sum_input_size` double precision not null default 0,
  `sum_output_size` double precision not null default 0,
  `job_duration_bucket_0` bigint not null default 0,
  `job_duration_bucket_1` bigint not null default 0,
  `job_duration_bucket_2` bigint not null default 0,
  `job_duration_bucket_3` bigint not null default 0,
  `job_duration_bucket_4` bigint not null default 0,
  `job_duration_bucket_5` bigint not null default 0,
  `job_duration_bucket_6` bigint not null default 0,
  `job_duration_bucket_7` bigint not null default 0,
  PRIMARY KEY (`hour`, `username`, `service_chain`, `collection`, `is_async`, `status`)
);

CREATE TABLE `work_items_download_stats` (
  `minute` datetime not null,
  `service_id` varchar(255) not null,
  `host` varchar(255) not null,
  `status` varchar(255) not null,
  `work_item_count` bigint not null default 0,
  `download_count` bigint not null default 0,
  `sum_bytes` double precision not null default 0,
  `sum_download_ms` bigint not null default 0,
  `max_download_ms` bigint not null default 0,
  PRIMARY KEY (`minute`, `service_id`, `host`, `status`)
);

CREATE TABLE `work_items_download_stats_hourly` (
  `hour` datetime not null,
  `service_id` varchar(255) not null,
  `host` varchar(255) not null,
  `status` varchar(255) not null,
  `work_item_count` bigint not null default 0,
  `download_count` bigint not null default 0,
  `sum_bytes` double precision not null default 0,
  `sum_download_ms` bigint not null default 0,
  `max_download_ms` bigint not null default 0,
  PRIMARY KEY (`hour`, `service_id`, `host`, `status`)
);

CREATE TABLE `run_watermarks` (
  `id` integer not null primary key autoincrement,
  `name` varchar(255) not null UNIQUE,
  `last_run_at` datetime not null
);

INSERT INTO run_watermarks (name, last_run_at) VALUES ('work_item_stats_update', CURRENT_TIMESTAMP);

-- Note this is not a full list of the indices, we rely on the database migrations to create
-- all the indexes in Postgres
CREATE INDEX jobs_jobID_idx ON jobs(jobID);
CREATE INDEX jobs_updatedAt_id ON jobs(updatedAt);
CREATE INDEX jobs_status_idx ON jobs(status);
CREATE INDEX jobs_username_idx ON jobs(jobID, username);
CREATE INDEX job_links_jobID_idx ON job_links(jobID);
CREATE INDEX job_links_jobID_id_idx ON job_links(jobID, id);
CREATE INDEX job_messages_jobID_idx ON job_messages(jobID);
CREATE INDEX job_messages_level_idx ON job_messages(level);
CREATE INDEX job_messages_message_category_idx ON job_messages(message_category);
CREATE INDEX work_items_jobID_idx ON work_items(jobID);
CREATE INDEX work_items_serviceID_idx ON work_items(serviceID);
CREATE INDEX work_items_status_idx ON work_items(status);
CREATE INDEX work_items_message_category_idx ON work_items(message_category);
CREATE INDEX workflow_steps_jobID_idx ON workflow_steps(jobID);
CREATE INDEX workflow_steps_jobID_StepIndex_idx ON workflow_steps(jobID, stepIndex);
CREATE INDEX workflow_steps_serviceID_idx ON workflow_steps(serviceID);
CREATE INDEX batch_jobID_service_ID_batchID ON batches(jobID, serviceID, batchID);
CREATE INDEX batch_items_jobID_service_ID_batchID ON batch_items(jobID, serviceID, batchID);
CREATE INDEX service_deployments_deployment_id_idx ON service_deployments(deployment_id);
CREATE INDEX work_items_updated_at_status_service_idx ON work_items(updatedAt, status, serviceID);
CREATE INDEX work_items_stats_service_status_minute_idx ON work_items_stats(service_id, status, minute);
CREATE INDEX work_items_stats_hourly_service_hour_idx ON work_items_stats_hourly(service_id, hour);
CREATE INDEX user_work_items_stats_username_minute_idx ON user_work_items_stats(username, minute);
CREATE INDEX user_work_items_stats_service_minute_idx ON user_work_items_stats(service_id, minute);
CREATE INDEX user_work_items_stats_hourly_username_hour_idx ON user_work_items_stats_hourly(username, hour);
CREATE INDEX user_work_items_stats_hourly_service_hour_idx ON user_work_items_stats_hourly(service_id, hour);
CREATE INDEX work_items_failure_stats_service_minute_idx ON work_items_failure_stats(service_id, minute);
CREATE INDEX work_items_failure_stats_hourly_service_hour_idx ON work_items_failure_stats_hourly(service_id, hour);
CREATE INDEX job_stats_username_minute_idx ON job_stats(username, minute);
CREATE INDEX job_stats_hourly_username_hour_idx ON job_stats_hourly(username, hour);
CREATE INDEX user_work_history_username_service_id_retired_at_idx ON user_work_history(username, service_id, retired_at);
CREATE INDEX user_work_history_retired_at_idx ON user_work_history(retired_at);
