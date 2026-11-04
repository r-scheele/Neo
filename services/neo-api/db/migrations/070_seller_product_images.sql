-- neo:dialect=postgres
ALTER TABLE private_uploads DROP CONSTRAINT private_uploads_purpose_check;
ALTER TABLE private_uploads
  ADD CONSTRAINT private_uploads_purpose_check
  CHECK (purpose IN ('payment_receipt', 'dispute_evidence', 'seller_product_image'));
-- neo:dialect=end
