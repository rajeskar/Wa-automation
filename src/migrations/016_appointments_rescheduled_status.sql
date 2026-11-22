-- Migration 016: Expand appointments status check to allow 'rescheduled' and 'completed'
-- and mark older superseded appointments as 'rescheduled'

ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_status_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
    CHECK (status IN ('confirmed', 'cancelled', 'rescheduled', 'completed'));

-- Clean up older superseded appointments that were rescheduled to a future date
UPDATE appointments
SET status = 'rescheduled'
WHERE id IN (
    SELECT a1.id
    FROM appointments a1
    JOIN appointments a2 ON a1.user_id = a2.user_id AND a1.phone = a2.phone
    WHERE a1.status = 'confirmed' AND a2.status = 'confirmed' AND a1.start_at < a2.start_at
);
