export type SoundEvent =
  | "message"
  | "typing"
  | "correct"
  | "wrong"
  | "room-enter"
  | "final";

export const VOLUME_HARD_CAP = 0.30;
export const MUTED_STORAGE_KEY = "sz_audio_muted";
export const VOLUME_STORAGE_KEY = "sz_audio_volume";

/**
 * Pure function: Clamps volume input between 0.0 and 1.0.
 */
export function clampVolume(volume: number): number {
  if (isNaN(volume)) return 0;
  return Math.max(0, Math.min(1, volume));
}

/**
 * Web Audio API Sound Engine (SFX Only)
 * Synthesizes crisp transient terminal sound effects dynamically without audio files.
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;

  private isMuted = true;
  private volume = 0.5; // 0.0 to 1.0
  private lastTypingSoundTime = 0;

  constructor() {
    if (typeof window !== "undefined") {
      try {
        const storedMute = localStorage.getItem(MUTED_STORAGE_KEY);
        this.isMuted = storedMute !== null ? storedMute === "true" : true;

        const storedVol = localStorage.getItem(VOLUME_STORAGE_KEY);
        if (storedVol !== null) {
          this.volume = clampVolume(parseFloat(storedVol));
        }
      } catch {
        // Ignore localStorage restrictions
      }
    }
  }

  /**
   * Initializes AudioContext upon user gesture.
   */
  public ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;

    if (!this.ctx) {
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxClass) return null;

      this.ctx = new AudioCtxClass();

      // Master output with hard cap
      this.masterGain = this.ctx.createGain();
      this.masterGain.connect(this.ctx.destination);
      this.applyMasterGain();
    }

    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }

    return this.ctx;
  }

  public getMuted(): boolean {
    return this.isMuted;
  }

  public getVolume(): number {
    return this.volume;
  }

  public setMuted(muted: boolean): void {
    this.isMuted = muted;
    try {
      localStorage.setItem(MUTED_STORAGE_KEY, String(muted));
    } catch {}

    if (!muted) {
      this.ensureContext();
    }
    this.applyMasterGain();
  }

  public setVolume(vol: number): void {
    this.volume = clampVolume(vol);
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(this.volume));
    } catch {}

    this.applyMasterGain();
  }

  private applyMasterGain(): void {
    if (!this.masterGain || !this.ctx) return;
    const targetGain = this.isMuted ? 0 : this.volume * VOLUME_HARD_CAP;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(targetGain, now, 0.05);
  }

  /**
   * Synthesizes transient UI sound effects without audio files.
   */
  public play(event: SoundEvent): void {
    if (this.isMuted) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    const now = ctx.currentTime;

    switch (event) {
      case "message": {
        // Soft digital tick
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(1200, now);
        osc.frequency.exponentialRampToValueAtTime(800, now + 0.02);

        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.025);

        osc.connect(gain);
        gain.connect(this.masterGain);
        osc.start(now);
        osc.stop(now + 0.03);
        break;
      }

      case "typing": {
        // Throttled & very quiet tick (max 1 per 75ms)
        const wallNow = Date.now();
        if (wallNow - this.lastTypingSoundTime < 75) return;

        // Skip if prefers-reduced-motion
        if (
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
          return;
        }

        this.lastTypingSoundTime = wallNow;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(750 + Math.random() * 100, now);

        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.0005, now + 0.012);

        osc.connect(gain);
        gain.connect(this.masterGain);
        osc.start(now);
        osc.stop(now + 0.015);
        break;
      }

      case "correct": {
        // Short muted-green rising tone (dual oscillator chord)
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain = ctx.createGain();

        osc1.type = "sine";
        osc2.type = "triangle";

        osc1.frequency.setValueAtTime(440, now);
        osc1.frequency.exponentialRampToValueAtTime(659.25, now + 0.14);

        osc2.frequency.setValueAtTime(554.37, now);
        osc2.frequency.exponentialRampToValueAtTime(880, now + 0.14);

        gain.gain.setValueAtTime(0.18, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

        osc1.connect(gain);
        osc2.connect(gain);
        gain.connect(this.masterGain);

        osc1.start(now);
        osc2.start(now);
        osc1.stop(now + 0.2);
        osc2.stop(now + 0.2);
        break;
      }

      case "wrong": {
        // Short low buzz
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();

        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(110, now);
        osc.frequency.exponentialRampToValueAtTime(80, now + 0.15);

        filter.type = "lowpass";
        filter.frequency.setValueAtTime(280, now);

        gain.gain.setValueAtTime(0.15, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.masterGain);

        osc.start(now);
        osc.stop(now + 0.18);
        break;
      }

      case "room-enter": {
        // Low door-like mechanical thud
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();

        osc.type = "triangle";
        osc.frequency.setValueAtTime(85, now);
        osc.frequency.exponentialRampToValueAtTime(32, now + 0.35);

        filter.type = "lowpass";
        filter.frequency.setValueAtTime(200, now);

        gain.gain.setValueAtTime(0.28, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.masterGain);

        osc.start(now);
        osc.stop(now + 0.4);
        break;
      }

      case "final": {
        // Single faint red alert pulse
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(587.33, now); // D5

        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);

        osc.connect(gain);
        gain.connect(this.masterGain);

        osc.start(now);
        osc.stop(now + 0.65);
        break;
      }
    }
  }

  /**
   * Pauses AudioContext when tab is hidden.
   */
  public pause(): void {
    if (this.ctx && this.ctx.state === "running") {
      this.ctx.suspend().catch(() => {});
    }
  }

  /**
   * Resumes AudioContext when tab returns to visibility.
   */
  public resume(): void {
    if (this.ctx && this.ctx.state === "suspended" && !this.isMuted) {
      this.ctx.resume().catch(() => {});
    }
  }

  /**
   * Suspends active AudioContext when game is paused or ended.
   */
  public stopAll(): void {
    if (this.ctx && this.ctx.state === "running") {
      this.ctx.suspend().catch(() => {});
    }
  }
}

// Global audio engine singleton
let soundEngineInstance: SoundEngine | null = null;

export function getSoundEngine(): SoundEngine {
  if (!soundEngineInstance) {
    soundEngineInstance = new SoundEngine();
  }
  return soundEngineInstance;
}
