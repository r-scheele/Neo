CREATE UNIQUE INDEX idx_privacy_requests_one_open_deletion_per_phone
  ON privacy_requests(phone_number, request_type)
  WHERE request_type = 'deletion' AND status IN ('pending', 'in_review');
