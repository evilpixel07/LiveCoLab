import { openingWorld } from "./wall";

/** The live wall as it stands before it moves: `openingWorld` is also where it starts from. */
export function HeroPoster() {
  const { bars } = openingWorld();
  const [width, height] = [1440, 400];
  const column = width / bars.length;
  return (
    <svg
      className="poster"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      {bars.map((bar, index) => (
        <rect
          key={index}
          className={bar.owner === null ? "wall-bar" : `wall-bar wall-${bar.owner}`}
          x={index * column + 3}
          y={Math.round((1 - bar.height) * height)}
          width={column - 6}
          height={height}
          rx="10"
        />
      ))}
    </svg>
  );
}
