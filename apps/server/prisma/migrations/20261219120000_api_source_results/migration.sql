-- What the last successful fetch of an API source returned (PRD D47): the last date with values,
-- and the requested currencies it had no rates for.
ALTER TABLE "api_sources" ADD COLUMN "latest_date" DATE,
ADD COLUMN "missing" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
