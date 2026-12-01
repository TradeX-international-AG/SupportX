-- 0.29.0: every open case gets a reply draft written on arrival, and sent replies
-- become examples ("so hat das Team in ähnlichen Fällen geantwortet") for later drafts.
ALTER TABLE workspaces ADD COLUMN pre_draft boolean NOT NULL DEFAULT true;
ALTER TABLE workspaces ADD COLUMN learn_from_replies boolean NOT NULL DEFAULT true;

-- The text as the writer produced it, before anyone edited it; and which examples it saw.
ALTER TABLE drafts ADD COLUMN original_body text;
ALTER TABLE drafts ADD COLUMN example_ids uuid[] NOT NULL DEFAULT '{}';

-- One entry per reply a person sent. Names, addresses, numbers and the signature are
-- replaced before storing, so an example never carries another customer's data.
CREATE TABLE reply_examples (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  topic text,
  decision text,
  source_platform text NOT NULL,
  generated_by text NOT NULL,
  customer_text text NOT NULL,
  proposed_text text,
  final_text text NOT NULL,
  edited boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, draft_id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, draft_id) REFERENCES drafts(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX reply_examples_lookup ON reply_examples (workspace_id, topic, decision, created_at DESC);
