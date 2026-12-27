/** The fictional data of the landing page: its table, charts, tooltip, and comment all use it. */
export const SAMPLE_FILE = "sample-visits.csv";

export const SAMPLE_ROWS = [
  { month: "January", visits: 120 },
  { month: "February", visits: 145 },
  { month: "March", visits: 170 },
  { month: "April", visits: 155 },
] as const;

/** The point that Dev opens and the comment is about. */
export const MARCH = SAMPLE_ROWS[2];

export const SAMPLE_COMMENT = "March had the most visits.";
