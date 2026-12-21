-- GET /v1/jobs/:id looks runs up by job id, also after BullMQ has dropped the job itself.
CREATE INDEX IF NOT EXISTS idx_runs_job_id ON session_runs (job_id) WHERE job_id IS NOT NULL;
