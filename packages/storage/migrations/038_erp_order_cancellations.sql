-- Refund before invoicing: cancel the order and its open shipments in the ERP
-- (weclapp) from the case, after a person confirmed it. One row per request.
CREATE TABLE erp_order_cancellations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  order_id text NOT NULL,
  order_number text,
  -- pending: being cancelled; cancelled: order CANCELLED in the ERP;
  -- needs_review: the ERP answered, but the order is not CANCELLED (e.g. MANUALLY_CLOSED);
  -- uncertain: no answer while writing, check the ERP; failed: refused before or at the
  -- first write; dismissed: uncertain, a person checked the ERP and found it not cancelled.
  state text NOT NULL CHECK (state IN ('pending', 'cancelled', 'needs_review', 'uncertain', 'failed', 'dismissed')),
  order_status text,
  -- [{id, number, before, after}]
  shipments jsonb NOT NULL DEFAULT '[]',
  error text,
  requested_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX erp_order_cancellations_case ON erp_order_cancellations (workspace_id, conversation_id, created_at);
