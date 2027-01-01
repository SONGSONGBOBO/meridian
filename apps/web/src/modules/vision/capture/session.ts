import { isDuplicateImageError, visionApi } from '../api';
import { captureSessionGroup, createSessionNonce } from '../recognition/logic';
import { needsTakeover } from '../safety';
import type { Project } from '../types';
import { hardReason, HEIGHT, Sampler, WIDTH, type SampleMode } from './sampling';
import { openFeed, type Feed, type Options, type Output, type Status } from './source';

export interface Config extends Options {
  interval: number; mode: SampleMode; modelId: string; expected: number; limit: number; ocr: boolean;
}
export interface Stats {
  phase: 'opening' | 'waiting' | 'recording' | 'paused' | 'closing' | 'ended';
  seen: number; similar: number; saved: number; skipped: number; frames: number;
  last?: string; error?: string; pid?: number; group: string; output?: Output;
}

function jpeg(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(Error('无法生成画面')), 'image/jpeg', 0.92,
  ));
}

export class CaptureSession {
  private readonly controller = new AbortController();
  private readonly stats: Stats = {
    phase: 'opening', seen: 0, similar: 0, saved: 0, skipped: 0, frames: 0, group: captureSessionGroup(createSessionNonce()),
  };
  private feed?: Feed;
  private sampler: Sampler;
  private paused = false;
  private epoch = 0;
  private busy = false;
  private polling = false;
  private timer?: number;
  private heartbeat?: number;
  private deadline?: number;
  private probe = document.createElement('canvas');
  private get stopped() { return this.controller.signal.aborted; }
  constructor(private config: Config, private project: Project, private canvas: HTMLCanvasElement,
    private commit: (p: Project) => void, private change: (stats: Stats) => void) {
    this.sampler = new Sampler(config.mode, config.interval);
    this.probe.width = WIDTH;
    this.probe.height = HEIGHT;
  }
  private publish() { this.change({ ...this.stats }); }

  async start() {
    this.publish();
    try {
      const feed = await openFeed(this.config, (reason) => void this.stop(reason), this.controller.signal);
      if (this.stopped) { await feed.close(); return; }
      this.feed = feed;
      if (document.hidden) return void this.stop();
      this.deadline = window.setTimeout(() => void this.stop('已到单次采集时限'), 30 * 60_000);
      this.heartbeat = window.setInterval(() => void this.poll(), 500);
      await this.poll();
      if (!this.stopped) this.timer = window.setInterval(() => void this.tick(), 1000 / this.config.previewHz);
    } catch (e) { void this.stop(String(e)); }
  }

  pause(value: boolean) {
    if (!this.feed || this.stopped) return;
    this.paused = value;
    this.epoch++;
    this.stats.phase = value ? 'paused' : 'recording';
    this.publish();
    void this.poll();
  }

  private async poll() {
    if (this.polling || !this.feed || this.stopped) return;
    this.polling = true;
    const paused = this.paused;
    try {
      const status: Status = await this.feed.poll(paused);
      if (this.stopped) return;
      this.stats.pid = status.pid;
      this.stats.frames = status.frames;
      this.stats.skipped = status.skipped;
      if (status.phase === 'ended') return void this.stop(status.error);
      this.stats.phase = this.paused ? 'paused' : status.phase;
      this.publish();
    } catch (e) { void this.stop(String(e)); }
    finally {
      this.polling = false;
      if (paused !== this.paused && !this.stopped) void this.poll();
    }
  }

  private async tick() {
    if (!this.feed || this.stopped || this.busy || this.stats.phase !== 'recording') return;
    this.busy = true;
    const epoch = this.epoch;
    const current = () => !this.stopped && epoch === this.epoch;
    const { signal } = this.controller;
    const { mode, expected, modelId, limit, ocr } = this.config;
    try {
      const raw = await this.feed.draw(this.canvas);
      if (!raw || !current()) return;
      this.stats.seen++;
      if (this.stats.saved >= limit) return;
      const decision = this.sampler.take(performance.now(), () => {
        const ctx = this.probe.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(this.canvas, 0, 0, WIDTH, HEIGHT);
        return ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
      });
      if (decision === 'similar') this.stats.similar++;
      if (decision !== 'keep') return;
      const blob = raw === true ? await jpeg(this.canvas) : raw;
      if (!current()) return;
      let mark: string = mode;
      if (mode === 'hard') {
        const result = await visionApi.inferFrame(this.project.id, { modelId, confidence: 0.2, ocr }, blob, signal);
        if (needsTakeover(result, this.project.classes)) return void this.stop('检测到登录或验证画面，已停止，请人工处理');
        if (!current()) return;
        mark = hardReason(result, expected);
        if (!mark) return;
      }
      const { id, revision, images } = this.project;
      const name = this.stats.group + '-' + mark + '-' + this.stats.seen + '.jpg';
      const added = await visionApi.addImage(id, revision, blob, name, this.stats.group, signal);
      if (this.stopped) return;
      this.project = { ...this.project, revision: added.revision, images: [...images, added.image] };
      this.stats.saved++;
      this.stats.last = added.image.id;
      this.commit(this.project);
      if (this.stats.saved >= limit && !this.config.videoFps) void this.stop();
    } catch (e) {
      if (!this.stopped && isDuplicateImageError(e)) this.stats.similar++;
      else if (!this.stopped) void this.stop(String(e));
    } finally {
      this.busy = false;
      if (!this.stopped) this.publish();
    }
  }

  async stop(error?: string) {
    if (this.stopped) return;
    this.controller.abort();
    window.clearInterval(this.timer);
    window.clearInterval(this.heartbeat);
    window.clearTimeout(this.deadline);
    this.stats.phase = 'closing';
    this.publish();
    try {
      this.stats.output = await this.feed?.close();
      this.stats.error = error || this.stats.output?.error;
    } catch (e) { this.stats.error = String(e); }
    this.stats.phase = 'ended';
    this.publish();
  }
}
