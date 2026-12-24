-- DHL API key of the installation's operator (DHL_API_KEY), like the eBay keyset:
-- a workspace switches the DHL access on without an own key. Nothing of the
-- operator's key is stored here; it is read from the configuration at each call.
ALTER TABLE dhl_tracking_connections ADD COLUMN operator_key boolean NOT NULL DEFAULT false;
ALTER TABLE dhl_tracking_connections ALTER COLUMN secret_id DROP NOT NULL;
ALTER TABLE dhl_tracking_connections ALTER COLUMN key_hint DROP NOT NULL;
ALTER TABLE dhl_tracking_connections ADD CONSTRAINT dhl_tracking_key_source
  CHECK (operator_key = (secret_id IS NULL) AND operator_key = (key_hint IS NULL));

-- Return labels: user, password and receiver IDs stay the merchant's own.
ALTER TABLE dhl_return_connections ADD COLUMN operator_key boolean NOT NULL DEFAULT false;
ALTER TABLE dhl_return_connections ADD CONSTRAINT dhl_return_key_source
  CHECK (NOT (operator_key AND use_tracking_key));
