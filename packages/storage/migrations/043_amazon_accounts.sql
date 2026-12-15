-- Several Amazon seller accounts per workspace (e.g. two or three brands or
-- companies answered from one inbox). One row per seller account; the name is
-- what people see when they pick the account in a case.
ALTER TABLE amazon_listing_connections DROP CONSTRAINT amazon_listing_connections_workspace_id_key;
ALTER TABLE amazon_listing_connections ADD COLUMN label text CHECK (label IS NULL OR length(label) BETWEEN 1 AND 60);
ALTER TABLE amazon_listing_connections ADD CONSTRAINT amazon_listing_connections_seller UNIQUE (workspace_id, seller_id);

-- The account an offer was closed or a refund was sent with, so the result is
-- fetched from the same account later. Kept (NULL) when the account is removed.
ALTER TABLE listing_actions ADD COLUMN connection_id uuid;
ALTER TABLE listing_actions ADD CONSTRAINT listing_actions_connection
  FOREIGN KEY (workspace_id, connection_id) REFERENCES amazon_listing_connections(workspace_id, id) ON DELETE SET NULL (connection_id);
ALTER TABLE marketplace_refunds ADD COLUMN connection_id uuid;
ALTER TABLE marketplace_refunds ADD CONSTRAINT marketplace_refunds_connection
  FOREIGN KEY (workspace_id, connection_id) REFERENCES amazon_listing_connections(workspace_id, id) ON DELETE SET NULL (connection_id);

-- Name for the account being signed in ("Bei Amazon anmelden").
ALTER TABLE amazon_oauth_states ADD COLUMN label text;

-- Until now a workspace had at most one account: earlier actions belong to it.
UPDATE listing_actions a SET connection_id = c.id FROM amazon_listing_connections c WHERE c.workspace_id = a.workspace_id;
UPDATE marketplace_refunds r SET connection_id = c.id FROM amazon_listing_connections c WHERE c.workspace_id = r.workspace_id AND r.platform = 'amazon';
