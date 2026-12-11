BEGIN;

CREATE TABLE IF NOT EXISTS radar_alert (
  organization_id uuid NOT NULL,
  observation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('nova oferta','novo anúncio','página alterada')),
  muted_at timestamptz,
  PRIMARY KEY (organization_id, observation_id, kind),
  FOREIGN KEY (organization_id, observation_id) REFERENCES radar_observation(organization_id,id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS radar_week (
  organization_id uuid NOT NULL REFERENCES organization(id),
  week_start date NOT NULL,
  week_end date NOT NULL,
  prepared_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, week_start),
  CHECK (week_end = week_start + 6)
);

CREATE TABLE IF NOT EXISTS radar_job_state (
  name text PRIMARY KEY,
  last_attempt timestamptz NOT NULL,
  last_success timestamptz,
  failures integer NOT NULL DEFAULT 0
);

COMMIT;
