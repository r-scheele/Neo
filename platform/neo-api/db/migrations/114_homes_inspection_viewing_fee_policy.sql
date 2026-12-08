ALTER TABLE homes_rental_fee_types ADD COLUMN inspection_access BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE homes_rental_fee_types SET inspection_access=TRUE WHERE id='inspection' AND version=1;
