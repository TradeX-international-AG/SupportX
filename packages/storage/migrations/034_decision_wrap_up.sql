-- "Erledigt" with an open customer question: a friendly closing reply that sums up the case and thanks the customer.
ALTER TABLE drafts DROP CONSTRAINT IF EXISTS drafts_decision_check;
ALTER TABLE drafts ADD CONSTRAINT drafts_decision_check CHECK (decision IN ('customer_right','customer_wrong','ask_customer','custom','invoice','refund','wrap_up'));
