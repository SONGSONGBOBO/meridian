/** Lazy, opt-in Web Audio graph. Do not instantiate an AudioContext for normal playback. */
export type Tone = { bands: number[]; night: boolean };
export const bands = [60, 250, 1000, 4000, 12000];
export class Equalizer {
  private readonly context = new AudioContext({ latencyHint: 'playback' });
  private readonly input = this.context.createGain();
  private readonly filters = bands.map((frequency, i) => {
    const f = this.context.createBiquadFilter();
    f.type = i === 0 ? 'lowshelf' : i === bands.length - 1 ? 'highshelf' : 'peaking';
    f.frequency.value = frequency;
    f.Q.value = 1;
    return f;
  });
  private readonly dynamics = this.context.createDynamicsCompressor();
  private readonly sources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();
  constructor() {
    const end = this.filters.reduce<AudioNode>((prev, next) => prev.connect(next), this.input);
    end.connect(this.dynamics).connect(this.context.destination);
  }
  async ready() {
    if (this.context.state !== 'running') await this.context.resume();
    if (this.context.state !== 'running') throw new Error('音频处理暂不可用，请点按播放再重试');
  }
  attach(el: HTMLAudioElement) {
    if (this.sources.has(el)) return;
    const url = new URL(el.currentSrc || el.src, location.href);
    if (url.protocol !== 'blob:' && url.origin !== location.origin && el.crossOrigin !== 'anonymous') {
      throw new Error('当前跨域音频不支持均衡器');
    }
    const source = this.context.createMediaElementSource(el);
    this.sources.set(el, source);
    source.connect(this.input);
  }
  configure(tone: Tone | null) {
    const at = this.context.currentTime;
    // Reserve headroom before boosting any band. Smooth slider changes to avoid clicks.
    const headroom = tone ? Math.max(0, ...tone.bands) : 0;
    this.input.gain.setTargetAtTime(10 ** (-headroom / 20), at, 0.019);
    this.filters.forEach((f, i) => f.gain.setTargetAtTime(tone?.bands[i] || 0, at, 0.019));
    this.dynamics.threshold.setTargetAtTime(tone?.night ? -24 : 0, at, 0.02);
    this.dynamics.ratio.setTargetAtTime(tone?.night ? 4 : 1, at, 0.02);
    this.dynamics.knee.setTargetAtTime(tone?.night ? 15 : 0, at, 0.02);
  }
  detach(el?: HTMLAudioElement) {
    if (!el) return;
    const source = this.sources.get(el);
    if (source) {
      source.disconnect();
      this.sources.delete(el);
    }
  }
  close() {
    void this.context.close().catch(() => {});
  }
}
