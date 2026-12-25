-- Databases that ran an earlier draft of 046 (carriers 'dhl','17track', state 'pending')
-- reject UPS and GLS answers. Set the final constraints again; a no-op where 046 is current.
UPDATE parcel_tracking SET state = 'error' WHERE state NOT IN ('found', 'not_found', 'error');
DELETE FROM parcel_tracking WHERE carrier NOT IN ('dhl', 'ups', 'gls');
ALTER TABLE parcel_tracking DROP CONSTRAINT IF EXISTS parcel_tracking_carrier_check;
ALTER TABLE parcel_tracking ADD CONSTRAINT parcel_tracking_carrier_check CHECK (carrier IN ('dhl', 'ups', 'gls'));
ALTER TABLE parcel_tracking DROP CONSTRAINT IF EXISTS parcel_tracking_state_check;
ALTER TABLE parcel_tracking ADD CONSTRAINT parcel_tracking_state_check CHECK (state IN ('found', 'not_found', 'error'));
