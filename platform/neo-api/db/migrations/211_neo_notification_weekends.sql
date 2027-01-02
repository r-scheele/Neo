-- #959: a participant's own choice to receive one purpose's notifications only on weekends.
ALTER TABLE neo_notification_permissions ADD COLUMN weekends_only BOOLEAN NOT NULL DEFAULT FALSE;
