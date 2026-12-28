import type { Crack } from './sound';

/** A place in the picture, as fractions of its width and height from the top left */
export type Mark = [number, number];
export type Spot = 'home' | 'first' | 'second' | 'third' | 'rubber';
export type Marks = Partial<Record<Spot, Mark>>;

export interface FieldSettings {
  /** Feet between bases */
  base: number;
  /** Feet from home to the pitcher */
  rod: number;
  /** Feet to the fence */
  fence: number;
  /** Feet above sea level. Balls carry further in thin air. */
  elev: number;
}

export const DEFAULT_FIELD: FieldSettings = {
  base: 65,
  rod: 50,
  fence: 300,
  elev: 0,
};

/** The ball in one frame. x and y are where it appears; sx and sy are how far the camera had shifted. */
export interface Sighting {
  t: number;
  x: number;
  y: number;
  a: number;
  sx: number;
  sy: number;
}

export type Range = [number, number];

export interface HitNumbers {
  /** Launch speed in mph, and its likely range */
  ev: number;
  evR: Range;
  /** Launch angle in degrees */
  la: number;
  laR: Range;
  /** Where it lands if nobody touches it, in feet. x is toward first base, y toward centre field. */
  dist: number;
  distR: Range;
  x: number;
  y: number;
  peak: number;
  hang: number;
  /** Other places it might have landed */
  cloud: [number, number][];
  /** The flight, as [x, y, height] in feet */
  pts: [number, number, number][];
  /** Where it was last seen */
  seen: [number, number, number];
}

export interface PitchNumbers {
  speed: number;
  speedR: Range;
  peak: number;
  peakR: Range;
  /** Height in feet as it reaches the front of the plate */
  high: number;
  /** Inches from the middle of the plate, positive toward first base */
  side: number;
  drop: number;
  /** Where it landed, in inches from the back tip of the plate */
  landX: number;
  landY: number;
  /** Feet high at the sound. Still in the air means the bat probably met it. */
  atSound: number;
  bounced: boolean;
}

export type PlayKind = 'hit' | 'foul' | 'lost' | 'taken' | 'pitch';

export interface Play {
  id: number;
  /** Seconds since the session started */
  t: number;
  kind: PlayKind;
  ground: boolean;
  /** False if the camera was moving too much to trust the numbers */
  steady: boolean;
  /** Feet from home [x, y] where a ground ball was last seen */
  last: [number, number] | null;
  hit: HitNumbers | null;
  pitch: PitchNumbers | null;
  path: Sighting[];
  /** A fly ball that left over the top of the picture, seen again on its way down */
  back: Sighting[];
  pitchPath: Sighting[];
}

/**
 * How well the camera's position is known.
 * bags: the white bags were found. lines: from the foul lines. marked: the person marked enough spots.
 * spots: from the plate and pitcher's spot the person marked. rough: from the pitches alone.
 */
export type Placement =
  'none' | 'rough' | 'spots' | 'lines' | 'bags' | 'marked';

/** What the camera worker saw in one frame. Small, so that it could come from another phone. */
export interface FrameReport {
  k: number;
  t: number;
  shift: { x: number; y: number; ok: boolean };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spots: any[];
}

/** Tiny things that moved against the sky, at full size. Each is [x, y] as fractions of the picture. */
export interface SkyReport {
  t: number;
  specks: [number, number][];
}

/** Lined-up grey pictures of the field, for finding the bases */
export interface FieldStack {
  small: Uint8Array[];
  large: Uint8Array[];
  width: number;
  height: number;
}

export type ToCamera =
  | { type: 'start'; height: number; fps: number }
  | { type: 'frame'; frame: VideoFrame | ImageBitmap; t: number }
  | { type: 'stack' }
  | { type: 'picture'; id: number; t: number };

export interface ToSky {
  frame: VideoFrame | ImageBitmap;
  t: number;
  /** How far the camera has moved, as fractions of the picture */
  shift: { x: number; y: number };
  /** The picture's height divided by its width */
  ratio: number;
}

/** The report is null until enough frames have been seen */
export interface FromSky {
  type: 'sky';
  report: SkyReport | null;
}

export type FromCamera =
  | { type: 'report'; report: FrameReport }
  | { type: 'skipped' }
  | { type: 'stack'; stack: FieldStack }
  | { type: 'picture'; id: number; picture: ImageBitmap | null };

export type ToSolver =
  | { type: 'start'; height: number; fps: number; field: FieldSettings }
  | { type: 'report'; report: FrameReport }
  | { type: 'sky'; report: SkyReport }
  | { type: 'crack'; crack: Crack }
  | { type: 'stack'; stack: FieldStack }
  | { type: 'field'; field: FieldSettings }
  | { type: 'marks'; marks: Marks }
  | { type: 'finish' };

export type FromSolver =
  | { type: 'plays'; plays: Play[] }
  | { type: 'placement'; placement: Placement; marks: Marks }
  | { type: 'want-stack' }
  | { type: 'watch-sky'; from: number; until: number }
  | { type: 'finished' };
