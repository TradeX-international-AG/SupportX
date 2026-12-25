-- Plugin "Live-Chat" (#764F): a chat window the merchant embeds in the shop. Every
-- conversation becomes a case in the inbox; approved replies appear in the window.
ALTER TABLE channel_connections DROP CONSTRAINT channel_connections_kind_check;
ALTER TABLE channel_connections ADD CONSTRAINT channel_connections_kind_check
  CHECK (kind IN ('microsoft_graph', 'ebay_messages', 'kaufland_tickets', 'mirakl_inbox', 'imap_mail', 'live_chat'));

-- One chat window per workspace. The script address carries a random key (not the
-- workspace id); only the listed shop origins may talk to it from a browser.
CREATE TABLE chat_widgets (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  title text NOT NULL DEFAULT '',
  greeting text NOT NULL DEFAULT '',
  -- e.g. {https://www.shop.example}; exact scheme + host (+ port).
  allowed_origins text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES channel_connections(workspace_id, id) ON DELETE CASCADE
);

-- One visitor conversation. The visitor holds a random token (stored as hash here).
CREATE TABLE chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_sha256 text NOT NULL UNIQUE,
  visitor_name text NOT NULL DEFAULT '',
  -- Entered by the visitor, not verified.
  visitor_email text,
  -- sha256 of client address + day; only for limits, not to identify anyone.
  client_hash text NOT NULL,
  conversation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE SET NULL (conversation_id)
);
CREATE INDEX chat_sessions_client ON chat_sessions (client_hash, created_at);
CREATE INDEX chat_sessions_recent ON chat_sessions (workspace_id, created_at);
