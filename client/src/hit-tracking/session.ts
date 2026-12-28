import { CrackDetector } from './sound';
import type {
  FieldSettings,
  FromCamera,
  FromSky,
  FromSolver,
  Marks,
  Placement,
  Play,
  ToCamera,
  ToSky,
  ToSolver,
} from './types';
import { PICTURE_WIDTH } from './view';

/** The path-finding limits were tuned at about 30 pictures a second, so faster cameras are thinned out */
const SHORTEST_GAP = 0.02;

/** Frames that may queue up, so that a short hiccup doesn't lose any */
const MOST_WAITING = 6;

export interface SessionEvents {
  onPlays: (plays: Play[]) => void;
  onPlacement: (placement: Placement, marks: Marks) => void;
  onPicture: (id: number, picture: ImageBitmap) => void;
  /** Called about twice a second */
  onHealth: (health: Health) => void;
  onEnd: () => void;
}

export interface Health {
  seconds: number;
  fps: number;
  /** Fraction of recent frames that were skipped because this device couldn't keep up */
  skipped: number;
  steady: boolean;
  hearing: boolean;
}

export type Source = { file: File } | { camera: true };

export const isSupported = () =>
  typeof OffscreenCanvas !== 'undefined' &&
  typeof Worker !== 'undefined' &&
  'requestVideoFrameCallback' in HTMLVideoElement.prototype;

/**
 * One practice: a camera (or a saved video, played as if it were live), a worker that watches it, and a
 * worker that does the physics. The two workers only share small lists of numbers.
 */
export class HitTrackingSession {
  private camera = new Worker(new URL('./camera.worker.ts', import.meta.url), {
    type: 'module',
  });
  private solver = new Worker(new URL('./solver.worker.ts', import.meta.url), {
    type: 'module',
  });
  private sky = new Worker(new URL('./sky.worker.ts', import.meta.url), {
    type: 'module',
  });
  private skyFrom = 0;
  private skyUntil = -1;
  private skyWaiting = 0;
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private url: string | null = null;
  private recorder: MediaRecorder | null = null;
  private recorded: Blob[] = [];
  private timer = 0;
  private stopped = false;
  private ending = false;

  private started = false;
  private zero = 0; // Media time of the first frame
  private clock: number[] = []; // Recent (page time - media time), to line the sound up with the picture
  private lastSent = -1;
  private steadied = 0;
  private gaps: number[] = [];
  private waiting = 0;
  private sent = 0;
  private skipped = 0;
  private steady = true;
  private unsteadySince = 0;
  private heardAt = 0;
  private pictured = new Set<number>();
  /** How far the camera has moved since the start, as fractions of the picture */
  shift = { x: 0, y: 0 };

  constructor(
    private video: HTMLVideoElement,
    private field: FieldSettings,
    private events: SessionEvents
  ) {
    this.camera.onmessage = ({ data }: MessageEvent<FromCamera>) =>
      this.fromCamera(data);
    this.solver.onmessage = ({ data }: MessageEvent<FromSolver>) =>
      this.fromSolver(data);
    this.sky.onmessage = ({ data }: MessageEvent<FromSky>) => {
      this.skyWaiting--;
      if (data.report) {
        this.tell({ type: 'sky', report: data.report });
      }
    };
    const failed = (ev: ErrorEvent) =>
      console.error('[HIT-TRACKING] A worker failed', ev.message);
    this.camera.onerror = failed;
    this.solver.onerror = failed;
    this.sky.onerror = failed;
  }

  /** Throws if the camera can't be used, or the video can't be played */
  async start(source: Source, keepVideo: boolean) {
    const { video } = this;
    // Made first, while the tap still counts as permission to use sound
    this.audio = new AudioContext();
    video.playsInline = true;
    if ('file' in source) {
      this.url = URL.createObjectURL(source.file);
      video.srcObject = null;
      video.src = this.url;
      video.muted = false;
      video.onended = () => this.finish();
    } else {
      this.stream = await openCamera();
      if (this.stopped) {
        this.stream.getTracks().forEach((track) => track.stop());
        return;
      }
      video.removeAttribute('src');
      video.srcObject = this.stream;
      video.muted = true; // Only stops the phone from playing the microphone back
      this.stream.getVideoTracks()[0].onended = () => this.finish();
      if (keepVideo) {
        this.record(this.stream);
      }
    }
    await this.listen('file' in source);
    await new Promise<void>((resolve, reject) => {
      if (video.readyState >= 2) {
        resolve();
      }
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("This video can't be played"));
    });
    if (this.stopped) {
      return;
    }
    if (!video.videoWidth) {
      throw new Error("This video can't be played");
    }
    await video.play();
    video.requestVideoFrameCallback(this.onFrame);
    this.timer = window.setInterval(() => this.health(), 500);
  }

  private async listen(isFile: boolean) {
    const audio = this.audio!;
    try {
      await audio.audioWorklet.addModule('/assets/crack-worklet.js');
      const from = isFile
        ? audio.createMediaElementSource(this.video)
        : audio.createMediaStreamSource(this.stream!);
      if (isFile) {
        from.connect(audio.destination);
      }
      // A bat makes a sharp sound between 1.5 and 9 kHz
      let node: AudioNode = from;
      for (const [type, frequency] of [
        ['highpass', 1500],
        ['highpass', 1500],
        ['lowpass', 9000],
        ['lowpass', 9000],
      ] as const) {
        const filter = new BiquadFilterNode(audio, { type, frequency, Q: 0 });
        node.connect(filter);
        node = filter;
      }
      const meter = new AudioWorkletNode(audio, 'crack-meter', {
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      node.connect(meter);
      const detector = new CrackDetector();
      let behind = Infinity; // Smallest gap seen between page time and sound time
      meter.port.onmessage = ({ data }) => {
        behind = Math.min(behind, performance.now() / 1000 - data.sentAt);
        this.heardAt = performance.now();
        for (const crack of detector.push(data.startedAt, data.levels)) {
          if (!this.started) {
            continue;
          }
          const t = crack.t + behind - this.clockOffset() - this.zero;
          this.tell({ type: 'crack', crack: { t, s: crack.s } });
        }
      };
      if (audio.state === 'suspended') {
        await audio.resume();
      }
    } catch (error) {
      // Pitches and hits can still be found from the picture alone
      console.warn('[HIT-TRACKING] No sound', error);
    }
  }

  private clockOffset() {
    const sorted = [...this.clock].sort((a, b) => a - b);
    return sorted[sorted.length >> 1] || 0;
  }

  private onFrame = (now: number, meta: VideoFrameCallbackMetadata) => {
    if (this.stopped) {
      return;
    }
    this.video.requestVideoFrameCallback(this.onFrame);
    const shown = (meta.captureTime ?? meta.expectedDisplayTime ?? now) / 1000;
    this.clock.push(shown - meta.mediaTime);
    if (this.clock.length > 60) {
      this.clock.shift();
    }
    if (!this.started) {
      this.warmUp(meta.mediaTime);
      return;
    }
    const t = this.steadyTime(meta.mediaTime) - this.zero;
    if (t - this.lastSent < SHORTEST_GAP) {
      return;
    }
    this.lastSent = t;
    this.sent++;
    if (this.waiting > MOST_WAITING) {
      this.skipped++;
      return;
    }
    this.watchSky(t);
    this.waiting++;
    this.grab().then(
      (frame) => {
        if (this.stopped) {
          frame.close();
          return;
        }
        this.camera.postMessage(
          { type: 'frame', frame, t } satisfies ToCamera,
          [frame]
        );
      },
      () => {
        this.waiting--;
      }
    );
  };

  /**
   * Some cameras stamp frames a few milliseconds early or late, which makes a ball look like it speeds up
   * and slows down. Small errors are smoothed out. A larger one means the camera changed its pace.
   */
  private steadyTime(mediaTime: number) {
    const gap = this.gaps[this.gaps.length >> 1];
    const steps = Math.max(1, Math.round((mediaTime - this.steadied) / gap));
    const expected = this.steadied + steps * gap;
    const off = mediaTime - expected;
    this.steadied =
      this.steadied && Math.abs(off) < 0.3 * gap
        ? expected + 0.1 * off
        : mediaTime;
    return this.steadied;
  }

  private watchSky(t: number) {
    if (t < this.skyFrom || t > this.skyUntil || this.skyWaiting > 2) {
      return;
    }
    this.skyWaiting++;
    const { video, shift } = this;
    const ratio = video.videoHeight / video.videoWidth;
    this.grab().then(
      (frame) => {
        const message: ToSky = { frame, t, shift, ratio };
        this.sky.postMessage(message, [frame]);
      },
      () => {
        this.skyWaiting--;
      }
    );
  }

  /** The first half second only measures how fast the pictures come */
  private warmUp(mediaTime: number) {
    if (this.lastSent < 0) {
      this.lastSent = mediaTime;
      return;
    }
    if (mediaTime - this.lastSent < SHORTEST_GAP) {
      return;
    }
    this.gaps.push(mediaTime - this.lastSent);
    this.lastSent = mediaTime;
    if (this.gaps.length < 12) {
      return;
    }
    const gap = this.gaps.sort((a, b) => a - b)[this.gaps.length >> 1];
    const fps = Math.min(50, Math.max(15, Math.round(1 / gap)));
    const height = Math.round(
      (PICTURE_WIDTH * this.video.videoHeight) / this.video.videoWidth
    );
    this.camera.postMessage({ type: 'start', height, fps } satisfies ToCamera);
    this.tell({ type: 'start', height, fps, field: this.field });
    this.zero = mediaTime;
    this.lastSent = -1;
    this.started = true;
  }

  private grab(): Promise<VideoFrame | ImageBitmap> {
    if (typeof VideoFrame !== 'undefined') {
      try {
        return Promise.resolve(new VideoFrame(this.video));
      } catch {
        // Fall through
      }
    }
    return createImageBitmap(this.video);
  }

  private tell(message: ToSolver, transfer: Transferable[] = []) {
    this.solver.postMessage(message, transfer);
  }

  private fromCamera(data: FromCamera) {
    if (data.type === 'report' || data.type === 'skipped') {
      this.waiting--;
    }
    if (data.type === 'report') {
      const ok = data.report.shift.ok;
      if (ok) {
        const height =
          (PICTURE_WIDTH * this.video.videoHeight) / this.video.videoWidth;
        this.shift = {
          x: data.report.shift.x / PICTURE_WIDTH,
          y: data.report.shift.y / height,
        };
        this.unsteadySince = 0;
        this.steady = true;
      } else {
        this.unsteadySince = this.unsteadySince || data.report.t;
        this.steady = data.report.t - this.unsteadySince < 4;
      }
      this.tell({ type: 'report', report: data.report });
    } else if (data.type === 'stack') {
      const { small, large } = data.stack;
      this.tell(
        { type: 'stack', stack: data.stack },
        [...small, ...large].map((picture) => picture.buffer)
      );
    } else if (data.type === 'picture' && data.picture) {
      this.events.onPicture(data.id, data.picture);
    }
  }

  private fromSolver(data: FromSolver) {
    if (data.type === 'plays') {
      for (const play of data.plays) {
        if (!this.pictured.has(play.id)) {
          this.pictured.add(play.id);
          this.camera.postMessage({
            type: 'picture',
            id: play.id,
            t: play.t,
          } satisfies ToCamera);
        }
      }
      this.events.onPlays(data.plays);
    } else if (data.type === 'placement') {
      this.events.onPlacement(data.placement, data.marks);
    } else if (data.type === 'watch-sky') {
      this.skyFrom = data.from;
      this.skyUntil = data.until;
    } else if (data.type === 'want-stack') {
      this.camera.postMessage({ type: 'stack' } satisfies ToCamera);
    } else if (data.type === 'finished') {
      this.events.onEnd();
    }
  }

  private health() {
    if (!this.started) {
      return;
    }
    const gap = this.gaps[this.gaps.length >> 1] || 1 / 30;
    this.events.onHealth({
      seconds: Math.max(0, this.lastSent),
      fps: Math.round(1 / gap),
      skipped: this.sent ? this.skipped / this.sent : 0,
      steady: this.steady,
      hearing: performance.now() - this.heardAt < 1500,
    });
    this.sent *= 0.8;
    this.skipped *= 0.8;
  }

  setField(field: FieldSettings) {
    this.field = field;
    this.tell({ type: 'field', field });
  }

  setMarks(marks: Marks) {
    this.tell({ type: 'marks', marks });
  }

  /** Stops the camera, but lets the last play be worked out. onEnd is called when that is done. */
  finish() {
    if (this.ending || this.stopped) {
      return;
    }
    this.ending = true;
    this.release();
    window.clearInterval(this.timer);
    // Wait for the frames that are still being read
    const wait = window.setInterval(() => {
      if (this.waiting + this.skyWaiting <= 0 || this.stopped) {
        window.clearInterval(wait);
        this.tell({ type: 'finish' });
      }
    }, 50);
    window.setTimeout(() => (this.waiting = this.skyWaiting = 0), 2000);
  }

  private release() {
    this.video.pause();
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.audio?.close().catch(() => {});
  }

  /** Stops everything at once, such as when leaving the page */
  dispose() {
    this.stopped = true;
    window.clearInterval(this.timer);
    if (!this.ending) {
      this.release();
    }
    this.video.srcObject = null;
    this.video.removeAttribute('src');
    this.camera.terminate();
    this.solver.terminate();
    this.sky.terminate();
    if (this.url) {
      URL.revokeObjectURL(this.url);
    }
  }

  private record(stream: MediaStream) {
    try {
      const mimeType = ['video/mp4', 'video/webm'].find((type) =>
        MediaRecorder.isTypeSupported(type)
      );
      this.recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: 10_000_000,
      });
      this.recorder.ondataavailable = (ev) => {
        if (ev.data.size) {
          this.recorded.push(ev.data);
        }
      };
      this.recorder.start(5000);
    } catch (error) {
      console.warn('[HIT-TRACKING] Could not record', error);
      this.recorder = null;
    }
  }

  /** The recording, once the session has ended. Null if it wasn't kept. */
  getRecording(): Blob | null {
    if (!this.recorder || !this.recorded.length) {
      return null;
    }
    return new Blob(this.recorded, { type: this.recorder.mimeType });
  }
}

async function openCamera(): Promise<MediaStream> {
  const video: MediaTrackConstraints = {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30 },
  };
  const audio: MediaTrackConstraints = {
    // These would treat the crack of the bat as noise
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (error) {
    if ((error as Error)?.name === 'NotAllowedError') {
      // Maybe only the microphone was refused
      return navigator.mediaDevices.getUserMedia({ video });
    }
    throw error;
  }
}
