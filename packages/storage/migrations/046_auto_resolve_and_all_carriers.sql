-- Parcel status of every other parcel service through 17TRACK (TRACK17_API_KEY of the
-- installation). "pending": 17TRACK has the number registered and fetches it.
ALTER TABLE parcel_tracking DROP CONSTRAINT parcel_tracking_carrier_check;
ALTER TABLE parcel_tracking ADD CONSTRAINT parcel_tracking_carrier_check CHECK (carrier IN ('dhl', '17track'));
ALTER TABLE parcel_tracking DROP CONSTRAINT parcel_tracking_state_check;
ALTER TABLE parcel_tracking ADD CONSTRAINT parcel_tracking_state_check CHECK (state IN ('found', 'not_found', 'pending', 'error'));

-- A case an automation finished without a person (reply sent, order cancelled or
-- refunded). Cleared again when a person answers the case afterwards, so the report's
-- "automatisch gelöst" counts only cases nobody had to touch.
ALTER TABLE conversations ADD COLUMN auto_resolved_at timestamptz;
ALTER TABLE conversations ADD COLUMN auto_resolved_by text CHECK (auto_resolved_by IN ('parcel_status', 'invoice', 'cancel', 'refund'));
CREATE INDEX conversations_auto_resolved ON conversations (workspace_id, auto_resolved_at) WHERE auto_resolved_at IS NOT NULL;

-- Cancellations and refunds the owner's automation made: no person requested them.
ALTER TABLE erp_order_cancellations ALTER COLUMN requested_by DROP NOT NULL;
ALTER TABLE erp_order_cancellations ADD COLUMN automatic boolean NOT NULL DEFAULT false;
ALTER TABLE erp_order_cancellations ADD CONSTRAINT erp_order_cancellations_requester CHECK (automatic OR requested_by IS NOT NULL);
ALTER TABLE marketplace_refunds ALTER COLUMN requested_by DROP NOT NULL;
ALTER TABLE marketplace_refunds ADD COLUMN automatic boolean NOT NULL DEFAULT false;
ALTER TABLE marketplace_refunds ADD CONSTRAINT marketplace_refunds_requester CHECK (automatic OR requested_by IS NOT NULL);

-- Fixed reply after an order was cancelled ("Storno vor Versand").
ALTER TABLE drafts DROP CONSTRAINT IF EXISTS drafts_decision_check;
ALTER TABLE drafts ADD CONSTRAINT drafts_decision_check CHECK (decision IN ('customer_right','customer_wrong','ask_customer','custom','invoice','refund','wrap_up','cancel'));
