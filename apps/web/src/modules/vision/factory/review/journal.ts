import { actionSignature, randomProtocolHex } from '../../actions/protocol.ts';
import { needsTakeover } from '../../safety.ts';
import type { Detection, Observation } from '../../types';
import type { RecognitionSettings } from '../../recognition/logic';
import type { Size, Calibration } from '../calibration.ts';
import type { Flow } from '../flow.ts';
import type { Input, Report } from '../run.ts';
import type { DeviceLimits } from '../../pico/capabilities.ts';
import { validBox, type Inspector, type Program, type Settings } from '../workflow.ts';

export const MAX_FRAMES = 400;
export const MAX_IMAGES_BYTES = 16 * 1024 * 1024;
const MAX_BOXES = 20000;
export type Source = 'display' | 'video' | 'demo';
export interface JournalOptions {
  projectId: string;
  source: Source;
  revision: number;
  inference: RecognitionSettings;
  group?: string;
  keepImages?: boolean;
}
export interface RecordedFrame {
  selfIndex?: number;
  id: number;
  captured: number;
  received: number;
  latency: number;
  backend?: Observation['backend'];
  boxes: Detection[];
  index: number;
  phase: Report['phase'];
  reason: string;
  decision: string;
  target?: number;
  targetState?: string;
  tracks?: { index: number; id: number }[];
  facing?: string;
  skills?: string[];
  pixel?: { x: number; y: number };
  image?: Blob;
}
export interface RecordedEvent {
  kind: 'start' | 'command' | 'ack' | 'verified' | 'transition' | 'end';
  at: number;
  frame: number;
  index: number;
  detail: string;
  commandFrame?: number;
  sequence?: number;
  latency?: number;
}
export interface Recording {
  id: string;
  projectId: string;
  created: number;
  adapter: string;
  revision: number;
  classes: string[];
  settings: Settings;
  flow?: Flow;
  calibration?: Calibration;
  inference: RecognitionSettings;
  source: Source;
  group?: string;
  dimensions?: Size;
  startFrame: number;
  startCapture: number;
  duration: number;
  mode: Report['mode'];
  limit: number;
  durationMs?: number;
  limits?: DeviceLimits;
  sent: number;
  acknowledged: number;
  verified: number;
  outcome: 'stopped' | 'complete';
  reason: string;
  visited: number[];
  frames: RecordedFrame[];
  events: RecordedEvent[];
  imageBytes: number;
  truncated: boolean;
  restricted: boolean;
}

export type Recorder = (program: Program) => RunJournal;

function copyBoxes(detections: Detection[]) {
  return detections.map(({ x, y, w, h, classId, confidence }) => ({ x, y, w, h, classId, confidence }));
}

/** One bounded, serializable account of a round. No raw OCR, device payload,
 * channel, window title or authorization survives this boundary. */
export class RunJournal {
  private data: Recording;
  private origin: number | null = null;
  private count = 0;
  private commandFrame?: number;
  private keep: boolean;
  private commit: (value: Recording) => void;

  constructor(program: Program, options: JournalOptions, commit: (value: Recording) => void) {
    this.commit = commit;
    this.keep = !!options.keepImages && options.source !== 'demo';
    const { modelId, backend, confidence, ocr, roi } = options.inference;
    const { bindings, confidence: threshold, stableFrames, action, slot, reach, lane, move, turn, skills } = program.settings;
    this.data = {
      id: randomProtocolHex(12), projectId: options.projectId, created: Date.now(), adapter: program.adapterId, classes: [...program.classes],
      source: options.source, revision: options.revision,
      inference: { modelId, backend, confidence, ocr, roi: roi && { x: roi.x, y: roi.y, w: roi.w, h: roi.h } },
      settings: structuredClone({ bindings, confidence: threshold, stableFrames, action, slot, reach, lane, move, turn, skills,
        arrowKeys: program.settings.arrowKeys, requireIdentity: program.settings.requireIdentity }),
      flow: program.plan && { nodes: structuredClone(program.plan.nodes) },
      calibration: program.calibration && structuredClone(program.calibration),
      group: this.keep ? options.group : undefined,
      startFrame: 0, startCapture: 0, duration: 0, mode: 'mock', limit: 0,
      limits: program.limits && structuredClone(program.limits),
      sent: 0, acknowledged: 0, verified: 0, outcome: 'stopped', reason: '',
      frames: [], events: [], visited: [], imageBytes: 0, truncated: false, restricted: false,
    };
  }

  start(now: number, id: number, capturedAt: number, dimensions?: Size | null) {
    this.origin = now;
    this.data.startFrame = id;
    this.data.startCapture = capturedAt - now;
    if (dimensions) this.data.dimensions = { width: dimensions.width, height: dimensions.height };
  }

  restrict() {
    this.data.restricted = true;
    for (const frame of this.data.frames) delete frame.image;
    this.data.imageBytes = 0;
    delete this.data.group;
  }

  frame(input: Input, { decision, view }: ReturnType<Inspector>, report: Report, now: number) {
    const { observation: obs, frameId, image } = input;
    const record = this.data;
    if (!obs || this.origin === null || record.restricted || record.truncated) return;
    if (needsTakeover(obs, record.classes)) return this.restrict();
    // A stop may depend on OCR content. Keep its outcome, not the pixels.
    if ((decision.kind === 'stop' && (obs.texts.length || !obs.detections.every((box) => validBox(box, record.classes.length)))) ||
        record.frames.length >= MAX_FRAMES ||
        this.count + obs.detections.length > MAX_BOXES) {
      record.truncated = true;
      return;
    }
    const step = decision.kind === 'action' ? decision.step : undefined;
    const combat = view.combat;
    const frame: RecordedFrame = {
      selfIndex: record.settings.requireIdentity ? obs.selfIndex : undefined,
      id: frameId, captured: obs.capturedAt! - this.origin, received: now - this.origin,
      latency: obs.latencyMs, backend: obs.backend, boxes: copyBoxes(obs.detections),
      phase: report.phase, index: report.index, reason: decision.reason,
      decision: step ? actionSignature(step.action) : decision.kind === 'advance' ? 'advance:' + decision.exit : decision.kind,
      target: combat?.target?.id, targetState: combat?.target?.state,
      tracks: combat?.tracks.filter((t) => t.state === 'visible')
        .map((t) => ({ index: obs.detections.indexOf(t.box), id: t.id })),
      facing: combat && [combat.facing.side ?? 'unknown', combat.facing.source].join('/'),
      skills: combat?.skills.map(({ skill, state }) => skill.action.key + '/' + state),
      pixel: step?.aim && { ...step.aim.pixel },
    };
    this.count += frame.boxes.length;
    if (this.keep && image && image.frameId === frameId && image.capturedAt === obs.capturedAt &&
        image.blob.type === 'image/jpeg' && image.blob.size > 0 && image.blob.size <= 8 * 1024 * 1024) {
      // Preserve recent failure context when the image budget is exhausted.
      for (const old of record.frames) {
        if (record.imageBytes + image.blob.size <= MAX_IMAGES_BYTES) break;
        if (old.image) { record.imageBytes -= old.image.size; delete old.image; }
      }
      frame.image = image.blob;
      record.imageBytes += image.blob.size;
    }
    record.frames.push(frame);
  }

  event(report: Report, frame: number, now: number) {
    const record = this.data;
    if (this.origin === null) return;
    const at = now - this.origin;
    const add = (kind: RecordedEvent['kind'], extra: Partial<RecordedEvent> = {}) => {
      record.events.push({ kind, at, frame, index: report.index, detail: report.detail, ...extra });
    };
    if (!record.events.length) add('start');
    if (report.sent > record.sent) {
      this.commandFrame = frame;
      add('command');
    }
    if (report.acknowledged > record.acknowledged) {
      // The latest observed frame can already be newer than the triggering frame.
      add('ack', { frame: this.commandFrame ?? frame, sequence: report.lastAck?.seq, latency: report.lastAck?.latencyMs });
    }
    if (report.verified > record.verified) {
      add('verified', { commandFrame: this.commandFrame });
      this.commandFrame = undefined;
    }
    if (report.visited.length > record.visited.length) add('transition');
    record.mode = report.mode;
    record.limit = report.limit;
    record.durationMs = report.durationMs;
    record.limits = structuredClone(report.limits);
    record.sent = report.sent;
    record.acknowledged = report.acknowledged;
    record.verified = report.verified;
    record.visited = [...report.visited];
    if (report.phase === 'complete' || report.phase === 'stopped') {
      add('end', { commandFrame: this.commandFrame });
      record.outcome = report.phase;
      record.reason = report.detail;
      record.duration = Math.max(0, at);
      this.origin = null;
      this.commit(record);
    }
  }
}
