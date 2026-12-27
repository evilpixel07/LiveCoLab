import type { ReactNode } from "react";
import { barFaces, CHART, FRAME, heightOf, monthX, project, TICKS } from "./perspective";
import type { Camera, Point2, Point3 } from "./perspective";
import { MARCH, SAMPLE_ROWS } from "./sample";

// The still picture of each chapter. They are decorative: the same values and steps are in the
// page's text. Colors come from CSS classes, so they follow the design tokens.

const THREE_QUARTER: Camera = { yaw: 0.42, pitch: 0.3, distance: 8.6 };
const COLLABORATE: Camera = { yaw: 0.26, pitch: 0.22, distance: 8.3 };
const ANNOTATE: Camera = { yaw: -0.26, pitch: 0.22, distance: 8.3 };
const FRONT: Camera = { yaw: 0, pitch: 0.06, distance: 8 };
const OPENING: Camera = { yaw: 0.5, pitch: 0.5, distance: 9 };

const MARCH_INDEX = SAMPLE_ROWS.indexOf(MARCH);

const path = (points: readonly Point2[]) => points.map((point) => point.join(",")).join(" ");

function Poster({ children }: { children: ReactNode }) {
  return (
    <svg
      className="poster"
      viewBox={`0 0 ${FRAME.width} ${FRAME.height}`}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

function Segment({ camera, from, to }: { camera: Camera; from: Point3; to: Point3 }) {
  const [x1, y1] = project(camera, from);
  const [x2, y2] = project(camera, to);
  return <line className="poster-grid" x1={x1} y1={y1} x2={x2} y2={y2} />;
}

function Floor({ camera }: { camera: Camera }) {
  const { width, front, back } = CHART;
  const corners: Point3[] = [
    [0, 0, front],
    [0, 0, back],
    [width, 0, back],
    [width, 0, front],
  ];
  return (
    <>
      <polygon className="poster-floor" points={path(corners.map((c) => project(camera, c)))} />
      {[0, 1, 2, 3, 4].map((x) => (
        <Segment key={x} camera={camera} from={[x, 0, front]} to={[x, 0, back]} />
      ))}
    </>
  );
}

/** The chart plane with its value grid, axis labels, and month names. */
function Axes({ camera }: { camera: Camera }) {
  const { width, height, front, back } = CHART;
  const plane: Point3[] = [
    [0, 0, back],
    [0, height, back],
    [width, height, back],
    [width, 0, back],
  ];
  return (
    <>
      <polygon className="poster-plane" points={path(plane.map((c) => project(camera, c)))} />
      <Floor camera={camera} />
      {TICKS.map((tick) => {
        const y = heightOf(tick);
        const [labelX, labelY] = project(camera, [-0.12, y, back]);
        return (
          <g key={tick}>
            <Segment camera={camera} from={[0, y, back]} to={[width, y, back]} />
            <text className="poster-label" x={labelX} y={labelY + 6} textAnchor="end">
              {tick}
            </text>
          </g>
        );
      })}
      {SAMPLE_ROWS.map(({ month }, index) => {
        const [x, y] = project(camera, [monthX(index), 0, front]);
        return (
          <text key={month} className="poster-label" x={x} y={y + 26} textAnchor="middle">
            {month.slice(0, 3)}
          </text>
        );
      })}
    </>
  );
}

function Bars({ camera, faded = false }: { camera: Camera; faded?: boolean }) {
  return (
    <g className={faded ? "poster-faded" : undefined}>
      {SAMPLE_ROWS.map(({ month, visits }, index) =>
        barFaces(camera, index, visits).map(({ side, points }, face) => (
          <polygon
            key={`${month}-${face}`}
            className={`poster-bar-${side}`}
            points={path(points)}
          />
        )),
      )}
    </g>
  );
}

const linePoint = (camera: Camera, index: number): Point2 =>
  project(camera, [monthX(index), heightOf(SAMPLE_ROWS[index]?.visits ?? 0), CHART.back]);

function Line({ camera }: { camera: Camera }) {
  const points = SAMPLE_ROWS.map((_row, index) => linePoint(camera, index));
  return (
    <>
      <polyline className="poster-line" points={path(points)} />
      {points.map(([x, y]) => (
        <circle key={x} className="poster-point" cx={x} cy={y} r="7" />
      ))}
    </>
  );
}

function Cursor({
  at: [x, y],
  name,
  second = false,
}: {
  at: Point2;
  name: string;
  second?: boolean;
}) {
  const width = 24 + name.length * 11;
  return (
    <g
      className={second ? "poster-cursor-second" : "poster-cursor"}
      transform={`translate(${x} ${y})`}
    >
      <path d="M0 0 L6 22 L11 13 L21 11 Z" />
      <rect x="14" y="20" width={width} height="28" rx="14" />
      <text className="poster-name" x={14 + width / 2} y="40" textAnchor="middle">
        {name}
      </text>
    </g>
  );
}

/** Data points floating above the grid, before they settle into a chart. */
export function HeroPoster() {
  const camera = OPENING;
  const dots = SAMPLE_ROWS.flatMap(({ visits }, column) =>
    [0, 1, 2, 3, 4].map((step): Point3 => {
      const drift = Math.sin(column * 2.1 + step * 1.7);
      return [
        monthX(column) + drift * 0.32,
        heightOf(visits) * (0.35 + step * 0.17) + 0.25,
        Math.cos(column * 1.3 + step * 2.4) * 0.6,
      ];
    }),
  ).sort((a, b) => b[2] - a[2]);
  const lines = [-1, -0.4, 0.2, 0.8, 1.4];
  return (
    <Poster>
      {lines.map((z) => (
        <Segment key={`z${z}`} camera={camera} from={[-0.25, 0, z]} to={[4.25, 0, z]} />
      ))}
      {[-0.25, 0.65, 1.55, 2.45, 3.35, 4.25].map((x) => (
        <Segment key={`x${x}`} camera={camera} from={[x, 0, -1]} to={[x, 0, 1.4]} />
      ))}
      {dots.map(([x, y, z]) => {
        const [shadowX, shadowY] = project(camera, [x, 0, z]);
        return (
          <ellipse
            key={`${x}-${y}`}
            className="poster-shadow"
            cx={shadowX}
            cy={shadowY}
            rx="11"
            ry="5"
          />
        );
      })}
      {dots.map((dot) => {
        const [x, y] = project(camera, dot);
        const near = dot[2] < 0;
        return (
          <g key={dot.join()} className={near ? "poster-dot" : "poster-dot poster-dot-far"}>
            <circle cx={x} cy={y} r={near ? 12 : 9} />
            <circle className="poster-dot-light" cx={x - 3} cy={y - 4} r="3" />
          </g>
        );
      })}
    </Poster>
  );
}

export function ImportPoster() {
  return (
    <Poster>
      <Axes camera={THREE_QUARTER} />
      <Bars camera={THREE_QUARTER} />
    </Poster>
  );
}

/** Mira has changed the bars to a line, and Dev has opened March. */
export function CollaboratePoster() {
  const camera = COLLABORATE;
  const [x, y] = linePoint(camera, MARCH_INDEX);
  const [fromX, fromY] = linePoint(camera, 0);
  const [toX, toY] = linePoint(camera, 1);
  return (
    <Poster>
      <Axes camera={camera} />
      <Bars camera={camera} faded />
      <Line camera={camera} />
      <circle className="poster-selected" cx={x} cy={y} r="13" />
      <g transform={`translate(${x - 60} ${y - 82})`}>
        <rect className="poster-tooltip" width="120" height="60" rx="8" />
        <text className="poster-label" x="60" y="24" textAnchor="middle">
          {MARCH.month}
        </text>
        <text className="poster-value" x="60" y="47" textAnchor="middle">
          {MARCH.visits} visits
        </text>
      </g>
      <Cursor at={[(fromX + toX) / 2, (fromY + toY) / 2 + 8]} name="Mira" />
      <Cursor at={[x + 10, y + 12]} name="Dev" second />
    </Poster>
  );
}

export function AnnotatePoster() {
  const camera = ANNOTATE;
  const [x, y] = linePoint(camera, MARCH_INDEX);
  return (
    <Poster>
      <Axes camera={camera} />
      <Line camera={camera} />
      <g className="poster-pin" transform={`translate(${x} ${y - 12})`}>
        <path d="M0 0 L-9 -14 A18 18 0 1 1 9 -14 Z" />
        <text className="poster-name" x="0" y="-23" textAnchor="middle">
          1
        </text>
      </g>
    </Poster>
  );
}

export function ClosingPoster() {
  return (
    <Poster>
      <Axes camera={FRONT} />
      <Bars camera={FRONT} faded />
      <Line camera={FRONT} />
    </Poster>
  );
}
