import { useEffect, useState } from "react";

// The picture beside the sign-in and registration forms: a chart with its data row underneath, in
// which Dev types March's value and its bar follows. Decorative: the caption says the same in text.
// The rows are the landing page's sample; they are repeated here because the app and the landing
// page share no bundle (e2e/landing.spec.ts).
const ROWS = [
  { month: "January", visits: 120 },
  { month: "February", visits: 145 },
  { month: "March", visits: 170 },
  { month: "April", visits: 155 },
] as const;
const MARCH = 2;
/** March before Dev's edit; the intro's first frame. */
const MARCH_BEFORE = 90;

const PLOT = { left: 60, column: 132, bar: 76, base: 330, unit: 1.5 };
const RIGHT = PLOT.left + PLOT.column * ROWS.length;
const CELL = { top: 372, height: 48 };

const columnX = (index: number) => PLOT.left + PLOT.column * index;
const valueY = (value: number) => PLOT.base - value * PLOT.unit;

function Cursor({
  x,
  y,
  name,
  className,
}: {
  x: number;
  y: number;
  name: string;
  className: string;
}) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <g className={className}>
        <path className="auth-art-pointer" d="M0 0v22l6-5 4 9 5-2-4-9 8-1z" />
        <rect x="16" y="24" width={name.length * 9 + 18} height="26" rx="6" />
        <text className="auth-art-name" x="25" y="42">
          {name}
        </text>
      </g>
    </g>
  );
}

/** The intro plays once per page load, not again when moving between the two forms. */
let introShown = false;

export function AuthArt() {
  const [intro] = useState(() => !introShown);
  useEffect(() => {
    introShown = true;
  }, []);
  return (
    <div className="auth-art">
      <p className="auth-art-caption">Dev changes a value. Everyone sees the chart follow.</p>
      <svg
        className={intro ? "auth-art-chart auth-art-intro" : "auth-art-chart"}
        viewBox={`0 0 ${RIGHT + 4} 450`}
        aria-hidden="true"
        focusable="false"
      >
        {[0, 50, 100, 150, 200].map((tick) => (
          <g key={tick}>
            <line
              className={tick === 0 ? "auth-art-axis" : "auth-art-grid"}
              x1={PLOT.left}
              y1={valueY(tick)}
              x2={RIGHT}
              y2={valueY(tick)}
            />
            <text
              className="auth-art-label"
              x={PLOT.left - 12}
              y={valueY(tick) + 5}
              textAnchor="end"
            >
              {tick}
            </text>
          </g>
        ))}
        {ROWS.map(({ month, visits }, index) => (
          <g key={month}>
            <rect
              className={index === MARCH ? "auth-art-bar auth-art-bar-march" : "auth-art-bar"}
              x={columnX(index) + (PLOT.column - PLOT.bar) / 2}
              y={valueY(visits)}
              width={PLOT.bar}
              height={visits * PLOT.unit}
            />
            <text
              className="auth-art-label"
              x={columnX(index) + PLOT.column / 2}
              y={PLOT.base + 26}
              textAnchor="middle"
            >
              {month}
            </text>
          </g>
        ))}
        <text
          className="auth-art-label"
          x={PLOT.left - 12}
          y={CELL.top + CELL.height / 2 + 5}
          textAnchor="end"
        >
          Visits
        </text>
        {ROWS.map(({ month }, index) => (
          <rect
            key={month}
            className="auth-art-cell"
            x={columnX(index)}
            y={CELL.top}
            width={PLOT.column}
            height={CELL.height}
          />
        ))}
        {/* After the cells, so that its outline is above its neighbors'. */}
        <rect
          className="auth-art-cell-edited"
          x={columnX(MARCH)}
          y={CELL.top}
          width={PLOT.column}
          height={CELL.height}
        />
        {ROWS.map(({ month, visits }, index) => (
          <text
            key={month}
            className={index === MARCH ? "auth-art-value auth-art-value-after" : "auth-art-value"}
            x={columnX(index) + PLOT.column / 2}
            y={CELL.top + CELL.height / 2 + 6}
            textAnchor="middle"
          >
            {visits}
          </text>
        ))}
        {intro ? (
          <text
            className="auth-art-value auth-art-value-before"
            x={columnX(MARCH) + PLOT.column / 2}
            y={CELL.top + CELL.height / 2 + 6}
            textAnchor="middle"
          >
            {MARCH_BEFORE}
          </text>
        ) : null}
        <Cursor x={columnX(0) + 56} y={valueY(185)} name="Mira" className="auth-art-mira" />
        <Cursor x={columnX(MARCH) + 98} y={CELL.top + 26} name="Dev" className="auth-art-dev" />
      </svg>
      <p className="auth-art-note">Sample data</p>
    </div>
  );
}
