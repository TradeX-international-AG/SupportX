-- What the model saw on the customer's photos (finding + suggested refund percent). A suggestion for the reviewer, never an action.
ALTER TABLE drafts ADD COLUMN IF NOT EXISTS damage_assessment jsonb;
