import React from 'react';
import { whereOnField } from 'hit-tracking/describe';
import type { FieldSettings, Play } from 'hit-tracking/types';

interface PracticeFieldProps {
  plays: Play[];
  selected: Play | null;
  field: FieldSettings;
  onSelect: (id: number) => void;
}

const isMeasured = (play: Play) => !!play.hit || !!(play.ground && play.last);

/** Feet from home, for the spot to draw. Ground balls show where they were last seen. */
const spotOf = (play: Play): [number, number] =>
  play.ground && play.last ? play.last : [play.hit!.x, play.hit!.y];

/** The field from above, to scale in feet, with every measured hit on it. y points up, so it is flipped. */
const PracticeField = ({
  plays,
  selected,
  field,
  onSelect,
}: PracticeFieldProps) => {
  const measured = plays.filter(isMeasured);
  const { base, fence } = field;
  const corner = base * Math.SQRT1_2;
  const pole = fence * Math.SQRT1_2;
  const half = pole + 26;
  const farthest = Math.max(0, ...measured.map((play) => spotOf(play)[1]));
  const top = Math.max(fence + 30, farthest + 30);
  const current = selected && isMeasured(selected) ? selected : null;
  const flight = current?.hit?.pts || [];
  const line = flight.map(([x, y]) => `${x.toFixed(1)},${-y.toFixed(1)}`);

  const bag = (x: number, y: number) => (
    <rect
      x={-3}
      y={-3}
      width={6}
      height={6}
      fill="#fff"
      transform={`translate(${x} ${-y}) rotate(45)`}
    />
  );

  return (
    <svg
      className="practice-field"
      viewBox={`${-half} ${-top} ${2 * half} ${top + 24}`}
      role="img"
      aria-label={
        current
          ? `Field from above. This hit went to ${whereOnField(...spotOf(current))}.`
          : 'Field from above'
      }
    >
      <path
        d={`M0 0L${-pole} ${-pole}A${fence} ${fence} 0 0 1 ${pole} ${-pole}Z`}
        fill="#267f00"
        stroke="#ffce00"
        strokeWidth={3}
      />
      <path
        d={`M0 14L${-corner - 24} ${-corner - 8}A${corner + 30} ${corner + 30} 0 0 1 ${corner + 24} ${-corner - 8}Z`}
        fill="#b98350"
      />
      <path
        d={`M0 -9L${9 - corner} ${-corner}L0 ${9 - 2 * corner}L${corner - 9} ${-corner}Z`}
        fill="#267f00"
      />
      <circle cx={0} cy={-field.rod} r={6} fill="#b98350" />
      <path
        d={`M${-pole} ${-pole}L0 0L${pole} ${-pole}`}
        fill="none"
        stroke="#fff"
        strokeWidth={1.6}
      />
      {bag(corner, corner)}
      {bag(-corner, corner)}
      {bag(0, 2 * corner)}
      {bag(0, 2)}
      {measured
        .filter((play) => play !== current)
        .map((play) => {
          const [x, y] = spotOf(play);
          return (
            <circle
              key={play.id}
              cx={x}
              cy={-y}
              r={5}
              fill="#e6f23a"
              stroke="#111"
              strokeWidth={1.5}
              opacity={0.65}
              onClick={() => onSelect(play.id)}
              style={{ cursor: 'pointer' }}
            />
          );
        })}
      {current?.hit?.cloud.map(([x, y], i) => (
        <circle key={i} cx={x} cy={-y} r={7} fill="#fff" opacity={0.14} />
      ))}
      {line.length > 1 && (
        <polyline
          points={line.join(' ')}
          fill="none"
          stroke="#ff2fd0"
          strokeWidth={4}
          strokeLinecap="round"
        />
      )}
      {current?.hit && current.ground && current.last && (
        <line
          x1={current.hit.x}
          y1={-current.hit.y}
          x2={current.last[0]}
          y2={-current.last[1]}
          stroke="#ff2fd0"
          strokeWidth={4}
          strokeDasharray="2 7"
          strokeLinecap="round"
        />
      )}
      {current && (
        <circle
          cx={spotOf(current)[0]}
          cy={-spotOf(current)[1]}
          r={8}
          fill="#e6f23a"
          stroke="#111"
          strokeWidth={2}
        />
      )}
      <text x={0} y={-fence - 10} textAnchor="middle" fontSize={18} fill="#fff">
        {`Fence ${fence} ft`}
      </text>
    </svg>
  );
};

export default PracticeField;
