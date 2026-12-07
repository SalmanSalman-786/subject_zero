import { describe, it, expect } from "vitest";
import { clampVolume, SoundEngine, VOLUME_HARD_CAP } from "../engine";

describe("Web Audio SFX Engine", () => {
  describe("clampVolume", () => {
    it("clamps values below 0 to 0", () => {
      expect(clampVolume(-0.5)).toBe(0);
      expect(clampVolume(-100)).toBe(0);
    });

    it("clamps values above 1 to 1", () => {
      expect(clampVolume(1.5)).toBe(1);
      expect(clampVolume(100)).toBe(1);
    });

    it("returns valid volumes untouched", () => {
      expect(clampVolume(0)).toBe(0);
      expect(clampVolume(0.35)).toBe(0.35);
      expect(clampVolume(0.8)).toBe(0.8);
      expect(clampVolume(1)).toBe(1);
    });

    it("handles NaN safely", () => {
      expect(clampVolume(NaN)).toBe(0);
    });
  });

  describe("SoundEngine state", () => {
    it("defaults to muted with 0.5 volume and hard cap at 0.30", () => {
      const engine = new SoundEngine();
      expect(engine.getMuted()).toBe(true);
      expect(engine.getVolume()).toBe(0.5);
      expect(VOLUME_HARD_CAP).toBe(0.3);
    });

    it("clamps volume updates and toggles mute cleanly in non-DOM environments", () => {
      const engine = new SoundEngine();
      engine.setVolume(2.5);
      expect(engine.getVolume()).toBe(1);

      engine.setVolume(-1);
      expect(engine.getVolume()).toBe(0);

      engine.setMuted(false);
      expect(engine.getMuted()).toBe(false);

      // Should no-op safely without AudioContext
      expect(() => engine.play("correct")).not.toThrow();
      expect(() => engine.pause()).not.toThrow();
      expect(() => engine.resume()).not.toThrow();
      expect(() => engine.stopAll()).not.toThrow();
    });
  });
});
