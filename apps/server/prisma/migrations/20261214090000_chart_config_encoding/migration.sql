-- Chart config schema (PRD decision D27): the first bar charts stored their columns as
-- `xColumnId` and `yColumnIds`; they move to `encoding.x` and `encoding.y`. Other keys are kept.
UPDATE "charts"
SET "config" = ("config" - 'xColumnId' - 'yColumnIds')
  || jsonb_build_object(
    'encoding',
    jsonb_build_object(
      'x', "config" -> 'xColumnId',
      'y', COALESCE("config" -> 'yColumnIds', '[]'::jsonb)
    )
  )
WHERE "config" ? 'xColumnId' OR "config" ? 'yColumnIds';
