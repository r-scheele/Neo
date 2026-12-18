ALTER TABLE neo_booking_notices DROP CONSTRAINT neo_booking_notices_kind_check;
ALTER TABLE neo_booking_notices ADD CHECK
  (kind IN ('confirmed', 'rescheduled', 'cancelled', 'reminder', 'waitlist_ready', 'payment_refunded'));
