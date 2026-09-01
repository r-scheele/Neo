-- neo:dialect=postgres
ALTER TABLE homes_listing_media
  DROP CONSTRAINT homes_listing_media_byte_size_check;

ALTER TABLE homes_listing_media
  ADD CONSTRAINT homes_listing_media_byte_size_check
  CHECK (
    byte_size > 0
    AND byte_size <= CASE WHEN media_type = 'video' THEN 20000000 ELSE 5000000 END
  );
-- neo:dialect=end
