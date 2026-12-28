import React, { useCallback, useEffect, useRef, useState } from 'react';
import FileSaver from 'file-saver';
import Card from 'elements/card';
import CardSection from 'elements/card-section';
import HrTitle from 'elements/hr-title';
import PracticeField from 'components/practice-field';
import {
  KIND_NAMES,
  clock,
  summarize,
  totals,
  whereOnField,
} from 'hit-tracking/describe';
import {
  Health,
  HitTrackingSession,
  Source,
  isSupported,
} from 'hit-tracking/session';
import {
  DEFAULT_FIELD,
  FieldSettings,
  Marks,
  Placement,
  Play,
  Range,
  Spot,
} from 'hit-tracking/types';

const FIELD_KEY = 'practice-field';

const SPOTS: [Spot, string][] = [
  ['home', 'Home plate'],
  ['rubber', "Pitcher's spot"],
  ['first', 'First'],
  ['second', 'Second'],
  ['third', 'Third'],
];

const FIELD_INPUTS: [keyof FieldSettings, string, number, number][] = [
  ['rod', 'Pitching distance (ft)', 25, 70],
  ['base', 'Base distance (ft)', 40, 100],
  ['fence', 'Fence (ft)', 150, 450],
  ['elev', 'Elevation (ft)', 0, 12000],
];

const PLACEMENT_TEXT: Record<Placement, string> = {
  none: 'Distances will appear after the first pitch.',
  rough:
    'No bases found, so distances are rough. Mark home plate and the pitcher’s spot to improve them.',
  spots: 'Measuring from the spots you marked and the pitches.',
  lines: 'Found the foul lines.',
  bags: 'Found the bases.',
  marked: 'Measuring from the bases you marked.',
};

function loadField(): FieldSettings {
  try {
    return {
      ...DEFAULT_FIELD,
      ...JSON.parse(window.localStorage.getItem(FIELD_KEY) || '{}'),
    };
  } catch {
    return DEFAULT_FIELD;
  }
}

function saveField(field: FieldSettings) {
  try {
    window.localStorage.setItem(FIELD_KEY, JSON.stringify(field));
  } catch {
    // Private browsing. The settings just won't be remembered.
  }
}

const range = ([low, high]: Range, unit: string) =>
  `likely ${Math.round(low)} to ${Math.round(high)}${unit}`;

interface NumberProps {
  label: string;
  value: string;
  note?: string;
}

const BigNumber = ({ label, value, note }: NumberProps) => (
  <div className="practice-number">
    <div>{label}</div>
    <strong>{value}</strong>
    <small>{note}</small>
  </div>
);

const HitDetails = ({ play }: { play: Play }) => {
  const { hit, last } = play;
  return (
    <>
      {hit && (
        <div className="practice-numbers">
          <BigNumber
            label="Speed"
            value={`${Math.round(hit.ev)} mph`}
            note={range(hit.evR, '')}
          />
          <BigNumber
            label="Angle"
            value={`${Math.round(hit.la)}°`}
            note={range(hit.laR, '°')}
          />
          <BigNumber
            label={play.ground || hit.la < 8 ? 'First bounce' : 'Distance'}
            value={`${Math.round(hit.dist)} ft`}
            note={range(hit.distR, '')}
          />
        </div>
      )}
      {hit && !play.ground && (
        <div>
          {`To ${whereOnField(hit.x, hit.y)}. ${Math.round(hit.peak)} ft high, ${hit.hang.toFixed(1)} s in the air if nobody touches it.`}
        </div>
      )}
      {play.ground && last && (
        <div>
          {`Ground ball to ${whereOnField(last[0], last[1])}. It got at least ${Math.round(Math.hypot(last[0], last[1]))} ft.`}
        </div>
      )}
      {!play.steady && (
        <div>The camera was moving, so don’t trust these numbers.</div>
      )}
    </>
  );
};

const PitchDetails = ({ play }: { play: Play }) => {
  const { pitch } = play;
  if (!pitch) {
    return null;
  }
  const inches = Math.round(Math.abs(pitch.side));
  const side =
    inches < 1
      ? 'over the middle'
      : `${inches} in toward ${pitch.side > 0 ? 'first' : 'third'}`;
  return (
    <div>
      {`Pitch: ${Math.round(pitch.speed)} mph, ${pitch.peak.toFixed(1)} ft arc, ${side} at the plate.`}
    </div>
  );
};

/** The still picture for a play, with the ball circled. Pitch in blue, hit in pink. */
const PlayPicture = ({
  play,
  picture,
}: {
  play: Play;
  picture: ImageBitmap | undefined;
}) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context || !picture) {
      return;
    }
    canvas.width = picture.width * 2;
    canvas.height = picture.height * 2;
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    context.lineWidth = 2;
    for (const [path, color] of [
      [play.pitchPath, '#25d9ff'],
      [play.path, '#ff2fd0'],
      [play.back, '#ff2fd0'],
    ] as const) {
      context.strokeStyle = color;
      for (const p of path) {
        context.beginPath();
        context.arc(
          p.x * canvas.width,
          p.y * canvas.height,
          4 + Math.sqrt(p.a / Math.PI),
          0,
          7
        );
        context.stroke();
      }
    }
  }, [play, picture]);
  return picture ? (
    <canvas
      ref={ref}
      className="practice-picture"
      role="img"
      aria-label="The field, with the path of the ball circled"
    />
  ) : null;
};

type Stage = 'idle' | 'starting' | 'running' | 'ending' | 'ended';

const CardPractice = () => {
  const [stage, setStage] = useState<Stage>('idle');
  const [problem, setProblem] = useState('');
  const [plays, setPlays] = useState<Play[]>([]);
  const [chosen, setChosen] = useState<number | null>(null); // Null follows the newest
  const [placement, setPlacement] = useState<Placement>('none');
  const [health, setHealth] = useState<Health | null>(null);
  const [field, setField] = useState(loadField);
  const [marks, setMarks] = useState<Marks>({});
  const [marking, setMarking] = useState<Spot | null>(null);
  const [pictures, setPictures] = useState<Record<number, ImageBitmap>>({});
  const [keepVideo, setKeepVideo] = useState(false);
  const [recording, setRecording] = useState<Blob | null>(null);

  const holder = useRef<HTMLDivElement>(null);
  const session = useRef<HitTrackingSession | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      session.current?.dispose();
      session.current = null;
    };
  }, []);

  // Keep the screen on, since the camera stops when it turns off
  useEffect(() => {
    if (stage !== 'running') {
      return;
    }
    let lock: WakeLockSentinel | null = null;
    let over = false;
    const hold = () => {
      if (document.hidden || !navigator.wakeLock) {
        return;
      }
      navigator.wakeLock.request('screen').then(
        (got) => {
          lock = got;
          if (over) {
            got.release();
          }
        },
        () => {}
      );
    };
    hold();
    document.addEventListener('visibilitychange', hold);
    return () => {
      over = true;
      document.removeEventListener('visibilitychange', hold);
      lock?.release().catch(() => {});
    };
  }, [stage]);

  const start = async (source: Source) => {
    session.current?.dispose();
    setProblem('');
    setPlays([]);
    setChosen(null);
    setPlacement('none');
    setHealth(null);
    setMarks({});
    setMarking(null);
    setPictures({});
    setRecording(null);
    setStage('starting');
    // A video element can only be connected to sound once, so every session gets a new one
    const video = document.createElement('video');
    holder.current!.replaceChildren(video);
    const next: HitTrackingSession = new HitTrackingSession(video, field, {
      onPlays: setPlays,
      onPlacement: setPlacement,
      onPicture: (id, picture) =>
        setPictures((old) => ({ ...old, [id]: picture })),
      onHealth: setHealth,
      onEnd: () => {
        setRecording(next.getRecording());
        setStage('ended');
      },
    });
    session.current = next;
    try {
      await next.start(source, keepVideo);
      if (session.current === next) {
        setStage('running');
      }
    } catch (error) {
      console.warn('[PRACTICE]', error);
      if (session.current !== next) {
        return;
      }
      next.dispose();
      session.current = null;
      const name = (error as Error)?.name;
      setProblem(
        'file' in source
          ? 'This browser can’t play that video. An H.264 MP4 should work.'
          : name === 'NotAllowedError'
            ? 'The camera is blocked. Allow it for this site in your browser’s settings, then try again.'
            : name === 'NotFoundError'
              ? 'No camera was found on this device.'
              : 'The camera couldn’t be started. Close other apps that may be using it, then try again.'
      );
      setStage('idle');
    }
  };

  const stop = () => {
    setMarking(null);
    setStage('ending');
    session.current?.finish();
  };

  const changeField = (key: keyof FieldSettings, value: number) => {
    const next = { ...field, [key]: value };
    setField(next);
    saveField(next);
    session.current?.setField(next);
  };

  const changeMarks = (next: Marks) => {
    setMarks(next);
    session.current?.setMarks(next);
  };

  const mark = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (!marking || !session.current) {
      return;
    }
    const box = ev.currentTarget.getBoundingClientRect();
    const { shift } = session.current;
    const x = (ev.clientX - box.left) / box.width - shift.x;
    const y = (ev.clientY - box.top) / box.height - shift.y;
    const next = { ...marks, [marking]: [x, y] } as Marks;
    changeMarks(next);
    setMarking(marking === 'home' && !next.rubber ? 'rubber' : null);
  };

  const onSelect = useCallback((id: number) => setChosen(id), []);

  const download = () => {
    const results = { made: new Date().toISOString(), field, placement, plays };
    FileSaver.saveAs(
      new Blob([JSON.stringify(results, null, 1)], {
        type: 'application/json;charset=utf-8',
      }),
      `practice-${Date.now()}.json`
    );
  };

  const swings = plays.filter((play) =>
    ['hit', 'foul', 'lost'].includes(play.kind)
  );
  const newest = swings[swings.length - 1] || plays[plays.length - 1] || null;
  const newestHit = newest?.hit ? newest : null;
  const shown = plays.find((play) => play.id === chosen) || newest;
  const live = stage === 'running' || stage === 'starting';
  const sum = totals(plays);

  let status = '';
  if (stage === 'starting') {
    status = 'Starting…';
  } else if (stage === 'ending') {
    status = 'Working out the last play…';
  } else if (stage === 'running' && !health) {
    status = 'Getting ready…';
  } else if (stage === 'running' && health) {
    if (!health.steady) {
      status = 'The camera has moved. Hold it still, or stop and start again.';
    } else if (health.skipped > 0.25) {
      status =
        'This device is having trouble keeping up, so some hits may be missed.';
    } else {
      status = `Watching for hits. ${PLACEMENT_TEXT[placement]}`;
      if (!health.hearing) {
        status += ' There’s no sound, so some hits may be missed.';
      }
    }
  }

  return (
    <Card title="Practice">
      {!isSupported() && (
        <CardSection>
          This browser can’t read the camera fast enough. Try a current version
          of Chrome or Safari.
        </CardSection>
      )}
      {!live && stage !== 'ending' && isSupported() && (
        <>
          {stage === 'idle' && (
            <CardSection>
              Set your phone on the backstop or a tripod behind home plate,
              turned sideways, so it can see the batter, the pitcher and the
              outfield. Each hit’s speed, angle and distance shows up a few
              seconds later. The video stays on this device.
            </CardSection>
          )}
          {problem && (
            <CardSection>
              <div role="alert">{problem}</div>
            </CardSection>
          )}
          <button
            id="practice-start"
            className="button primary-button practice-wide"
            onClick={() => start({ camera: true })}
          >
            {stage === 'ended' ? 'Start again' : 'Start camera'}
          </button>
          <button
            id="practice-file"
            className="button edit-button practice-wide"
            onClick={() => fileInput.current?.click()}
          >
            Use a saved video
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="video/*"
            hidden
            onChange={(ev) => {
              const file = ev.target.files?.[0];
              ev.target.value = '';
              if (file) {
                start({ file });
              }
            }}
          />
          <label className="practice-check">
            <input
              type="checkbox"
              checked={keepVideo}
              onChange={(ev) => setKeepVideo(ev.target.checked)}
            />
            Keep a recording from the camera (about 75 MB a minute)
          </label>
        </>
      )}

      <div hidden={!live && stage !== 'ending'}>
        <div
          className={'practice-view' + (marking ? ' marking' : '')}
          onPointerDown={mark}
        >
          <div ref={holder} />
          {newestHit && !marking && (
            <div className="practice-overlay" aria-hidden="true">
              <b>{`${Math.round(newestHit.hit!.ev)} mph`}</b>
              <b>{`${Math.round(newestHit.hit!.la)}°`}</b>
              {!newestHit.ground && (
                <b>{`${Math.round(newestHit.hit!.dist)} ft`}</b>
              )}
            </div>
          )}
          {SPOTS.filter(([spot]) => marks[spot]).map(([spot, name]) => (
            <div
              key={spot}
              className="practice-mark"
              style={{
                left: `${marks[spot]![0] * 100}%`,
                top: `${marks[spot]![1] * 100}%`,
              }}
            >
              <span>{name}</span>
            </div>
          ))}
        </div>
        <div className="practice-status" role="status">
          {marking
            ? `Tap ${SPOTS.find(([spot]) => spot === marking)![1].toLowerCase()} in the picture.`
            : status}
        </div>
        {stage === 'running' && (
          <>
            <div className="practice-spots">
              {SPOTS.map(([spot, name]) => (
                <button
                  key={spot}
                  aria-pressed={marking === spot}
                  className={marks[spot] ? 'set' : ''}
                  onClick={() => setMarking(marking === spot ? null : spot)}
                >
                  {name}
                </button>
              ))}
              {Object.keys(marks).length > 0 && (
                <button
                  onClick={() => {
                    setMarking(null);
                    changeMarks({});
                  }}
                >
                  Clear marks
                </button>
              )}
            </div>
            <button
              id="practice-stop"
              className="button delete-button practice-wide"
              onClick={stop}
            >
              Stop
            </button>
          </>
        )}
      </div>

      {stage === 'ended' && !plays.length && (
        <CardSection>
          No pitches were found. The whole pitch and the start of the hit need
          to be in the picture, from behind home plate or a dugout.
        </CardSection>
      )}

      {shown && (
        <>
          <HrTitle title={chosen === null ? 'Latest' : 'Selected'} />
          <CardSection>
            <div className="practice-latest" aria-live="polite">
              <b>{`${KIND_NAMES[shown.kind]} at ${clock(shown.t)}`}</b>
              <HitDetails play={shown} />
              <PitchDetails play={shown} />
            </div>
          </CardSection>
          <PlayPicture play={shown} picture={pictures[shown.id]} />
          <PracticeField
            plays={plays}
            selected={shown}
            field={field}
            onSelect={onSelect}
          />
          <HrTitle title="Session" />
          <div className="practice-numbers">
            <BigNumber label="Hits" value={String(sum.swings)} />
            <BigNumber
              label="Average"
              value={
                sum.averageSpeed ? `${Math.round(sum.averageSpeed)} mph` : '-'
              }
            />
            <BigNumber
              label="Top speed"
              value={sum.topSpeed ? `${Math.round(sum.topSpeed)} mph` : '-'}
            />
            <BigNumber
              label="Farthest"
              value={sum.farthest ? `${Math.round(sum.farthest)} ft` : '-'}
            />
          </div>
          <div className="practice-list">
            {[...plays].reverse().map((play) => (
              <button
                key={play.id}
                aria-pressed={play === shown}
                onClick={() => setChosen(play.id === chosen ? null : play.id)}
              >
                <b>{`${clock(play.t)} ${KIND_NAMES[play.kind]}`}</b>
                <span>{summarize(play)}</span>
              </button>
            ))}
          </div>
          <button
            className="button edit-button practice-wide"
            onClick={download}
          >
            Save the results
          </button>
        </>
      )}
      {stage === 'ended' && recording && (
        <button
          className="button edit-button practice-wide"
          onClick={() =>
            FileSaver.saveAs(
              recording,
              `practice-${Date.now()}.${recording.type.includes('mp4') ? 'mp4' : 'webm'}`
            )
          }
        >
          {`Save the recording (${Math.round(recording.size / 1e6)} MB)`}
        </button>
      )}

      {isSupported() && (
        <>
          <HrTitle title="Field" />
          <div className="practice-inputs">
            {FIELD_INPUTS.map(([key, label, min, max]) => (
              <label key={key}>
                {label}
                <input
                  type="number"
                  inputMode="numeric"
                  min={min}
                  max={max}
                  defaultValue={field[key]}
                  onBlur={(ev) => {
                    const value = Number(ev.target.value);
                    if (ev.target.value && value >= min && value <= max) {
                      if (value !== field[key]) {
                        changeField(key, value);
                      }
                    } else {
                      ev.target.value = String(field[key]);
                    }
                  }}
                />
              </label>
            ))}
          </div>
        </>
      )}
    </Card>
  );
};

export default CardPractice;
