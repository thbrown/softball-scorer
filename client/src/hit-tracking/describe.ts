import type { HitNumbers, Play, PlayKind } from './types';

export const KIND_NAMES: Record<PlayKind, string> = {
  hit: 'Hit',
  foul: 'Foul ball',
  lost: 'Hit, ball not seen',
  taken: 'Pitch not hit',
  pitch: 'Pitch',
};

/** Seconds as m:ss */
export const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** Which part of the field a point is in, in feet from home */
export function whereOnField(x: number, y: number): string {
  const angle = (Math.atan2(x, y) * 180) / Math.PI;
  if (Math.abs(angle) > 45) {
    return 'foul ground';
  }
  const names =
    Math.hypot(x, y) < 120
      ? [
          'left side of the infield',
          'middle of the infield',
          'right side of the infield',
        ]
      : ['left field', 'center field', 'right field'];
  return angle < -15 ? names[0] : angle > 15 ? names[2] : names[1];
}

/** One line for a list or a screen reader */
export function summarize(play: Play): string {
  const { hit, pitch, last } = play;
  if (hit) {
    const where = play.ground && last ? last : [hit.x, hit.y];
    const how = play.ground
      ? 'ground ball'
      : `${Math.round(hit.la)}°, ${Math.round(hit.dist)} ft`;
    return `${Math.round(hit.ev)} mph, ${how}, ${whereOnField(where[0], where[1])}`;
  }
  if (play.ground && last) {
    return `Ground ball, ${whereOnField(last[0], last[1])}`;
  }
  if (play.path.length) {
    return 'No numbers yet';
  }
  return pitch
    ? `${Math.round(pitch.speed)} mph, ${pitch.peak.toFixed(0)} ft arc`
    : 'No numbers yet';
}

/** Totals for the hits that were measured */
export function totals(plays: Play[]) {
  const hits = plays
    .filter((play) => play.kind === 'hit' && play.hit)
    .map((play) => play.hit as HitNumbers);
  const average = (values: number[]) =>
    values.reduce((sum, v) => sum + v, 0) / values.length;
  return {
    swings: plays.filter((play) => ['hit', 'foul', 'lost'].includes(play.kind))
      .length,
    pitches: plays.length,
    averageSpeed: hits.length ? average(hits.map((hit) => hit.ev)) : null,
    topSpeed: hits.length ? Math.max(...hits.map((hit) => hit.ev)) : null,
    farthest: hits.length ? Math.max(...hits.map((hit) => hit.dist)) : null,
  };
}
