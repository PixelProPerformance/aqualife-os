BEGIN;

CREATE TABLE IF NOT EXISTS radar_access (
  organization_id uuid NOT NULL REFERENCES organization(id),
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS radar_company (
  organization_id uuid NOT NULL REFERENCES organization(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('pendente','validado','arquivado')),
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS radar_company_name ON radar_company (organization_id, lower(name));

CREATE TABLE IF NOT EXISTS radar_channel (
  organization_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source text NOT NULL,
  url text NOT NULL,
  verified boolean NOT NULL DEFAULT false,
  evidence_url text,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, company_id, source, url),
  FOREIGN KEY (organization_id, company_id) REFERENCES radar_company(organization_id, id)
);

CREATE TABLE IF NOT EXISTS radar_piece (
  organization_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source text NOT NULL,
  details jsonb NOT NULL,
  merged_into uuid,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, company_id) REFERENCES radar_company(organization_id, id),
  FOREIGN KEY (organization_id, merged_into) REFERENCES radar_piece(organization_id, id)
);

CREATE TABLE IF NOT EXISTS radar_identity (
  organization_id uuid NOT NULL,
  piece_id uuid NOT NULL,
  key text NOT NULL,
  PRIMARY KEY (organization_id, key),
  FOREIGN KEY (organization_id, piece_id) REFERENCES radar_piece(organization_id, id)
);

CREATE TABLE IF NOT EXISTS radar_observation (
  organization_id uuid NOT NULL,
  piece_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  observed_at timestamptz NOT NULL,
  expires_at timestamptz,
  payload jsonb NOT NULL,
  export_allowed boolean NOT NULL DEFAULT false,
  fingerprint text NOT NULL,
  created_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, piece_id) REFERENCES radar_piece(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS radar_observation_period ON radar_observation (organization_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS radar_observation_piece ON radar_observation (organization_id, piece_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS radar_observation_expiry ON radar_observation (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS radar_capture (
  organization_id uuid NOT NULL,
  observation_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  sha256 text NOT NULL,
  content bytea NOT NULL CHECK (octet_length(content) <= 2097152),
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, observation_id, sha256),
  FOREIGN KEY (organization_id, observation_id) REFERENCES radar_observation(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS radar_action (
  organization_id uuid NOT NULL REFERENCES organization(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  details jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('descoberta','revisão','aprovado','em execução','concluído','descartado')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id)
);
CREATE TABLE IF NOT EXISTS radar_action_evidence (
  organization_id uuid NOT NULL,
  action_id uuid NOT NULL,
  observation_id uuid NOT NULL,
  PRIMARY KEY (organization_id, action_id, observation_id),
  FOREIGN KEY (organization_id, action_id) REFERENCES radar_action(organization_id, id),
  FOREIGN KEY (organization_id, observation_id) REFERENCES radar_observation(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS radar_source_setting (
  organization_id uuid NOT NULL REFERENCES organization(id),
  source text NOT NULL,
  retention_days integer CHECK (retention_days BETWEEN 1 AND 3650),
  paused boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, source)
);

CREATE TABLE IF NOT EXISTS radar_audit (
  organization_id uuid NOT NULL REFERENCES organization(id),
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_id uuid NOT NULL,
  operation text NOT NULL,
  actor_id uuid REFERENCES app_user(id) ON DELETE SET NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS radar_audit_lookup ON radar_audit (organization_id, entity_id, occurred_at DESC);

COMMIT;
