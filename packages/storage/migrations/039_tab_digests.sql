-- 0.35.0: "Zusammenfassung erstellen und schließen" in "Werbung & Infos" and "Systemmails".
-- Every run keeps its overview, so the team can read later what was closed and why
-- some mails stayed open.
CREATE TABLE tab_digests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  tab text NOT NULL CHECK (tab IN ('info','orders')),
  written_by text NOT NULL,
  overview text NOT NULL,
  -- [{ title, summary, important, reason, cases: [{ id, subject }] }]
  groups jsonb NOT NULL,
  mail_count int NOT NULL,
  closed_count int NOT NULL,
  kept_open_count int NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE INDEX tab_digests_recent ON tab_digests (workspace_id, tab, created_at DESC);
