-- Plugins (#764F): extra functions an owner switches on per workspace. Off by default;
-- a row exists only while the plugin is on. The list of plugins lives in code
-- (packages/core/plugins.ts); a plugin id unknown to the code is ignored.
CREATE TABLE workspace_plugins (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  plugin_id text NOT NULL CHECK (plugin_id ~ '^[a-z][a-z0-9_]{1,40}$'),
  enabled_by uuid REFERENCES users(id),
  enabled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, plugin_id)
);

-- Plugin "Rückgabeportal": a public page where customers register a return or an
-- exchange themselves. The page address carries a random key (not the workspace id),
-- so workspaces cannot be enumerated; a new key makes the old address stop working.
CREATE TABLE return_portals (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  shop_name text NOT NULL DEFAULT '',
  intro_text text NOT NULL DEFAULT '',
  -- Days after shipping (else order date) in which a return is inside the window.
  -- Outside the window the customer may still register; the case says so.
  return_days int NOT NULL DEFAULT 30 CHECK (return_days BETWEEN 1 AND 365),
  allow_exchange boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One order check on the portal. A successful check hands out a short-lived token
-- (stored as hash) that allows exactly one return registration for that order.
CREATE TABLE return_portal_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  -- sha256 of client address + day; only for counting misses, not to identify anyone.
  client_hash text NOT NULL,
  ok boolean NOT NULL,
  token_sha256 text UNIQUE,
  order_id text,
  order_number text,
  expires_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE INDEX return_portal_checks_recent ON return_portal_checks (workspace_id, created_at) WHERE NOT ok;
CREATE INDEX return_portal_checks_client ON return_portal_checks (client_hash, created_at) WHERE NOT ok;

-- A registered return or exchange, with the case it opened.
CREATE TABLE return_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id uuid,
  order_id text NOT NULL,
  order_number text NOT NULL,
  -- [{lineId, title, quantity, reason, wish, exchange: "available"|"not_available"|"unknown"|null}]
  items jsonb NOT NULL,
  comment text NOT NULL DEFAULT '',
  contact_email text,
  inside_window boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE SET NULL (conversation_id)
);
CREATE INDEX return_requests_order ON return_requests (workspace_id, order_id, created_at);
