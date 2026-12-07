-- SendX (#609F): shipping labels for ERP orders (plentymarkets) and a mail with the
-- label to a logistics partner. Everything is triggered by a person's click.

-- One settings row per workspace. The Resend API key lives encrypted in secrets and
-- is never returned. Recipients are fixed here: the mail never goes anywhere else.
CREATE TABLE sendx_settings (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  resend_secret_id uuid,
  -- Test doubles only (ALLOW_TEST_ENDPOINTS).
  resend_api_url text,
  resend_status text NOT NULL DEFAULT 'none' CHECK (resend_status IN ('none', 'configured', 'ok', 'error')),
  resend_checked_at timestamptz,
  resend_error text,
  from_address text,
  from_name text,
  -- Shown on the button and step title, e.g. "Sperrgut".
  partner_name text,
  recipients text[] NOT NULL DEFAULT '{}',
  subject_template text NOT NULL,
  body_template text NOT NULL,
  -- From the ERP's read-only lists (shipping profiles, providers, package types).
  shipping_profile_id text,
  shipping_profile_name text,
  provider_code text,
  package_type_id text,
  package_type_name text,
  status_after text NOT NULL DEFAULT '5.3',
  -- Off until the owner switches them on: no real carrier registration, no real mail before.
  labels_enabled boolean NOT NULL DEFAULT false,
  mail_enabled boolean NOT NULL DEFAULT false,
  -- What is known about the ERP user's rights: unchecked, read_ok (lists readable), ok (a registration worked), missing (403).
  rights_state text NOT NULL DEFAULT 'unchecked' CHECK (rights_state IN ('unchecked', 'read_ok', 'ok', 'missing')),
  rights_detail text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, resend_secret_id) REFERENCES secrets(workspace_id, id)
);

CREATE TABLE sendx_shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  external_order_id text NOT NULL,
  erp_order_id text NOT NULL,
  -- reserved → profile_set → package_created → registered → done; uncertain: no clear
  -- answer to a write (reconcile in the ERP, never repeat blindly); failed: stopped with
  -- an answer; dismissed: an unclear one checked by a person and released.
  state text NOT NULL CHECK (state IN ('reserved', 'profile_set', 'package_created', 'registered', 'done', 'uncertain', 'failed', 'dismissed')),
  -- The step the last error or unclear answer belongs to.
  step text,
  again boolean NOT NULL DEFAULT false,
  shipping_profile_id text,
  provider_code text,
  package_type_id text,
  weight_g integer,
  package_id text,
  package_number text,
  label_pdf bytea,
  status_set boolean NOT NULL DEFAULT false,
  status_error text,
  -- Order summary for the list and the mail: name, postal code, city, articles.
  facts jsonb NOT NULL DEFAULT '{}',
  error_detail text,
  mail_state text NOT NULL DEFAULT 'none' CHECK (mail_state IN ('none', 'sending', 'sent', 'uncertain', 'failed')),
  mail_attempt integer NOT NULL DEFAULT 0,
  mail_from text,
  mail_recipients text[],
  mail_subject text,
  mail_text text,
  mail_message_id text,
  mail_error text,
  mail_started_at timestamptz,
  -- Last time a send or a check took the mail (stale test); mail_started_at keeps the idempotency window.
  mail_claimed_at timestamptz,
  mail_sent_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
-- At most one label run in progress (or unclear) per order: a double click reserves once.
CREATE UNIQUE INDEX sendx_shipments_active ON sendx_shipments (workspace_id, erp_order_id)
  WHERE state IN ('reserved', 'profile_set', 'package_created', 'registered', 'uncertain');
CREATE INDEX sendx_shipments_recent ON sendx_shipments (workspace_id, created_at DESC);
