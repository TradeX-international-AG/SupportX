-- SendX: GEL Express direct (GEL Daten Import API) next to DHL via plentymarkets.
ALTER TABLE sendx_settings
  ADD COLUMN default_carrier text NOT NULL DEFAULT 'plenty' CHECK (default_carrier IN ('plenty', 'gel')),
  ADD COLUMN gel_secret_id uuid,
  ADD COLUMN gel_api_url text,
  ADD COLUMN gel_depot text,
  ADD COLUMN gel_customer_no text,
  ADD COLUMN gel_status text NOT NULL DEFAULT 'none',
  ADD COLUMN gel_error text,
  ADD COLUMN gel_checked_at timestamptz,
  ADD COLUMN gel_service text NOT NULL DEFAULT 'O',
  ADD COLUMN gel_extra_services text,
  ADD COLUMN gel_insurance_value text,
  -- Sender on the GEL label (pickup address), e.g. the logistics partner's warehouse.
  ADD COLUMN gel_sender jsonb NOT NULL DEFAULT '{}',
  -- Optional plenty shipping profile set on the order before a GEL label.
  ADD COLUMN gel_profile_id text,
  ADD COLUMN gel_profile_name text,
  ADD CONSTRAINT sendx_settings_gel_secret_fk FOREIGN KEY (workspace_id, gel_secret_id) REFERENCES secrets (workspace_id, id);

ALTER TABLE sendx_shipments
  ADD COLUMN carrier text NOT NULL DEFAULT 'plenty' CHECK (carrier IN ('plenty', 'gel')),
  -- The exact create request (without credentials): a reconcile sends the same data again.
  ADD COLUMN gel_request jsonb,
  ADD COLUMN gel_released boolean NOT NULL DEFAULT false,
  ADD COLUMN gel_release_error text,
  -- The GEL number written back to plenty as a package (tracking in the order).
  ADD COLUMN erp_writeback_error text;
