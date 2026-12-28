-- Plugin "Live-Chat" (#764F, 0.45): a team reply also goes out by mail when the
-- visitor has left the window and named an address. Sent once per reply, from a
-- connected mailbox of the workspace; never resent after an unclear result.
ALTER TABLE chat_widgets ADD COLUMN mail_notices boolean NOT NULL DEFAULT true;

-- The shop origin the chat started on (one of the allowed ones), for the link back.
ALTER TABLE chat_sessions ADD COLUMN start_origin text;
-- Second visitor token from the latest notice mail ("im Chat weiterschreiben"), hash only.
ALTER TABLE chat_sessions ADD COLUMN resume_sha256 text UNIQUE;
ALTER TABLE chat_sessions ADD COLUMN resume_expires_at timestamptz;

CREATE TABLE chat_mail_notices (
  -- Also the marker header of the sent mail, so the mailbox copy is recognised.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  outbox_id uuid NOT NULL,
  session_id uuid NOT NULL,
  -- The mailbox that sent it (null when skipped before choosing one).
  connection_id uuid,
  recipient text NOT NULL,
  state text NOT NULL CHECK (state IN ('sending', 'sent', 'confirmed', 'uncertain', 'failed', 'skipped')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, outbox_id),
  FOREIGN KEY (workspace_id, outbox_id) REFERENCES outbox(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, session_id) REFERENCES chat_sessions(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, connection_id) REFERENCES channel_connections(workspace_id, id) ON DELETE SET NULL (connection_id)
);
