-- neo:dialect=postgres
CREATE FUNCTION neo_cost_immutable() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Operating cost evidence is append-only' USING ERRCODE = '23514';
END;
$$;

-- Each tier starts at an inclusive quantity and gives the price per native unit.
CREATE FUNCTION neo_cost_valid_tiers(tiers JSONB) RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  tier JSONB;
  previous NUMERIC;
  start_at NUMERIC;
BEGIN
  IF jsonb_typeof(tiers) <> 'array' OR jsonb_array_length(tiers) NOT BETWEEN 1 AND 100 THEN
    RETURN FALSE;
  END IF;
  FOR tier IN SELECT value FROM jsonb_array_elements(tiers) LOOP
    IF COALESCE(tier->>'from', '') !~ '^[0-9]{1,18}(\.[0-9]{1,18})?$'
      OR COALESCE(tier->>'minorPerUnit', '') !~ '^[0-9]{1,18}(\.[0-9]{1,18})?$' THEN
      RETURN FALSE;
    END IF;
    start_at := (tier->>'from')::NUMERIC;
    IF (previous IS NULL AND start_at <> 0) OR start_at <= previous THEN
      RETURN FALSE;
    END IF;
    previous := start_at;
  END LOOP;
  RETURN TRUE;
END;
$$;

CREATE TABLE neo_cost_rates (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  product TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL,
  market TEXT NOT NULL,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  effective_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ CHECK (expires_at > effective_at),
  tiers JSONB NOT NULL CHECK (neo_cost_valid_tiers(tiers)),
  monthly_free_units NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (monthly_free_units >= 0 AND monthly_free_units <> 'NaN'),
  markup_bps INTEGER NOT NULL DEFAULT 0 CHECK (markup_bps BETWEEN 0 AND 100000),
  source_url TEXT NOT NULL CHECK (source_url ~ '^https://[^[:space:]]+$'),
  verified_on DATE NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated')),
  UNIQUE (provider, product, model, operation, market, category, unit, effective_at)
);

CREATE TABLE neo_cost_fx_rates (
  id TEXT PRIMARY KEY,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$' AND currency <> 'NGN'),
  effective_on DATE NOT NULL,
  expires_on DATE CHECK (expires_on > effective_on),
  ngn_minor_per_minor NUMERIC(36,18) NOT NULL CHECK (ngn_minor_per_minor > 0 AND ngn_minor_per_minor <> 'NaN'),
  source_url TEXT NOT NULL CHECK (source_url ~ '^https://[^[:space:]]+$'),
  verified_on DATE NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated')),
  UNIQUE (currency, effective_on)
);

CREATE TRIGGER neo_cost_rates_immutable BEFORE UPDATE OR DELETE ON neo_cost_rates
  FOR EACH ROW EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_fx_rates_immutable BEFORE UPDATE OR DELETE ON neo_cost_fx_rates
  FOR EACH ROW EXECUTE FUNCTION neo_cost_immutable();
-- neo:dialect=end
