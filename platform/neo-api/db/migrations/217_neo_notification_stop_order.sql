-- Receipt order of the latest stop, so a permission confirmed before it cannot be written back afterwards.
ALTER TABLE neo_notification_permissions ADD COLUMN stopped_receipt_order BIGINT;
