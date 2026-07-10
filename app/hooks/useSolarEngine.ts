/**
 * useSolarEngine.ts
 *
 * Custom hook implementing the 4-stage "Solar Session" procedural audio engine.
 * All Web Audio API work happens here, completely decoupled from the UI layer.
 *
 * Stage flow (auto-advancing):
 *   Dawn (1) → Noon (2) → Dusk (3) → Sunset (4)
 *
 * Night Switch: resets back to Dawn instantly, regardless of current stage.
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Duration (ms) each stage lasts before auto-advancing. */
const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn: 8_000,   // Stage 1: low-freq sine
  noon: 6_000,   // Stage 2: absolute silence
  dusk: 5_000,   // Stage 3: 150 Hz breathe pulse (3-second envelope)
  sunset: 10_000, // Stage 4: HPF brightness modulation
};

/** -40 dBFS as a linear gain value.  gain = 10^(dBFS / 20) */
const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01

export type SolarStage = "dawn" | "noon" | "dusk" | "sunset";

export interface SolarEngineState {
  /** Current stage name */
  stage: SolarStage;
  /** Whether the Night Switch is active */
  nightMode: boolean;
  /** Toggle Night Switch — immediately resets to Dawn */
  toggleNightMode: () => void;
  /** Start the engine (call once Agora track is ready) */
  start: () => void;
  /** Stop all audio and tear down the AudioContext */
  stop: () => void;
  /** Attach the Agora MediaStreamTrack so Stage 4 can filter it */
  attachAgoraTrack: (track: MediaStreamTrack) => void;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useSolarEngine(): SolarEngineState {
  const [stage, setStage] = useState<SolarStage>("dawn");
  const [nightMode, setNightMode] = useState(false);

  // AudioContext lives for the lifetime of the call.
  const ctxRef = useRef<AudioContext | null>(null);

  // Refs for currently active nodes — we need to disconnect them on stage changes.
  const activeNodesRef = useRef<AudioNode[]>([]);
  const stageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runningRef = useRef(false);

  // Optional Agora MediaStreamTrack (for Stage 4 HPF).
  const agoraTrackRef = useRef<MediaStreamTrack | null>(null);
  const agoraSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  // ── Helpers ────────────────────────────────────────────────────────────────

  /** Disconnect and clear all active nodes. */
  const clearNodes = useCallback(() => {
    for (const node of activeNodesRef.current) {
      try {
        node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    activeNodesRef.current = [];
  }, []);

  /** Cancel the stage-advance timer. */
  const clearTimer = useCallback(() => {
    if (stageTimerRef.current) {
      clearTimeout(stageTimerRef.current);
      stageTimerRef.current = null;
    }
  }, []);

  /** Lazily create (or reuse) the shared AudioContext. */
  const getCtx = useCallback((): AudioContext => {
    if (!ctxRef.current || ctxRef.current.state === "closed") {
      ctxRef.current = new AudioContext();
    }
    if (ctxRef.current.state === "suspended") {
      ctxRef.current.resume();
    }
    return ctxRef.current;
  }, []);

  // ── Stage implementations ─────────────────────────────────────────────────

  /**
   * STAGE 1 — Dawn
   * Sub-bass sine oscillator between 80–120 Hz, output at exactly -40 dBFS.
   */
  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearNodes();

    // Oscillator at 100 Hz (midpoint of 80–120 Hz range).
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 100; // Hz — within [80, 120]

    // Gain node pinned to -40 dBFS.
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(DB_NEGATIVE_40_LINEAR, ctx.currentTime);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();

    activeNodesRef.current = [osc, gain];
  }, [getCtx, clearNodes]);

  /**
   * STAGE 2 — Noon
   * Absolute silence: kill all nodes and suspend the context.
   */
  const runNoon = useCallback(() => {
    clearNodes();
    // Disconnect Agora source too, if active.
    if (agoraSourceRef.current) {
      try {
        agoraSourceRef.current.disconnect();
      } catch {
        /* no-op */
      }
      agoraSourceRef.current = null;
    }
    ctxRef.current?.suspend();
  }, [clearNodes]);

  /**
   * STAGE 3 — Dusk
   * One-shot 150 Hz sine pulse with a 3-second breathe envelope (ramp up then down).
   */
  const runDusk = useCallback(() => {
    const ctx = getCtx();
    clearNodes();

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 150; // midpoint pulse at exactly 150 Hz

    const gain = ctx.createGain();
    const now = ctx.currentTime;
    // Silence → peak → silence over 3 seconds.
    gain.gain.setValueAtTime(0, now);
    // Linear ramp to -6 dBFS peak in 1.5 s (half of 3 s).
    gain.gain.linearRampToValueAtTime(Math.pow(10, -6 / 20), now + 1.5);
    // Exponential ramp back to near-zero by 3 s.
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);
    // Kill the oscillator just after the envelope ends.
    osc.stop(now + 3.05);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);

    activeNodesRef.current = [osc, gain];
  }, [getCtx, clearNodes]);

  /**
   * STAGE 4 — Sunset
   * Attaches a High-Pass Filter at 5 kHz on the Agora stream and modulates
   * its Q (resonance) over time to create a "brightness" effect.
   * Baseline gain is held constant; only the spectral shape changes.
   */
  const runSunset = useCallback(() => {
    const ctx = getCtx();
    clearNodes();

    if (!agoraTrackRef.current) {
      // No Agora track yet — just keep silence so the stage still runs.
      return;
    }

    // Create a MediaStream from the Agora track.
    const stream = new MediaStream([agoraTrackRef.current]);
    const source = ctx.createMediaStreamSource(stream);
    agoraSourceRef.current = source;

    // High-Pass Filter at strict 5 kHz cutoff.
    const hpf = ctx.createBiquadFilter();
    hpf.type = "highpass";
    hpf.frequency.value = 5_000; // Hz — strict requirement

    // Constant-gain node (0 dBFS = gain 1.0) — brightness changes via HPF Q only.
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1.0, ctx.currentTime);

    // Animate brightness by modulating the filter Q (0.707 → 8 → 0.707).
    const now = ctx.currentTime;
    hpf.Q.setValueAtTime(0.707, now);              // flat (Butterworth)
    hpf.Q.linearRampToValueAtTime(8, now + 4);     // sharpen resonance
    hpf.Q.linearRampToValueAtTime(0.707, now + 8); // return to flat

    source.connect(hpf);
    hpf.connect(gain);
    gain.connect(ctx.destination);

    activeNodesRef.current = [source, hpf, gain];
  }, [getCtx, clearNodes]);

  // ── State machine ──────────────────────────────────────────────────────────

  const STAGE_ORDER: SolarStage[] = ["dawn", "noon", "dusk", "sunset"];

  const advanceStage = useCallback(
    (current: SolarStage) => {
      const idx = STAGE_ORDER.indexOf(current);
      // Loop back to dawn after sunset.
      return STAGE_ORDER[(idx + 1) % STAGE_ORDER.length];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /** Run the appropriate audio function for the given stage. */
  const activateStage = useCallback(
    (s: SolarStage) => {
      switch (s) {
        case "dawn":
          runDawn();
          break;
        case "noon":
          runNoon();
          break;
        case "dusk":
          runDusk();
          break;
        case "sunset":
          runSunset();
          break;
      }
    },
    [runDawn, runNoon, runDusk, runSunset]
  );

  // Main effect: whenever `stage` changes, activate audio and schedule next.
  useEffect(() => {
    if (!runningRef.current) return;

    activateStage(stage);
    clearTimer();

    stageTimerRef.current = setTimeout(() => {
      if (!runningRef.current) return;
      const next = advanceStage(stage);
      setStage(next);
    }, STAGE_DURATIONS_MS[stage]);

    return () => {
      clearTimer();
    };
  }, [stage, activateStage, advanceStage, clearTimer]);

  // ── Public API ─────────────────────────────────────────────────────────────

  const start = useCallback(() => {
    runningRef.current = true;
    setStage("dawn");
  }, []);

  const stop = useCallback(() => {
    runningRef.current = false;
    clearTimer();
    clearNodes();
    if (agoraSourceRef.current) {
      try {
        agoraSourceRef.current.disconnect();
      } catch {
        /* no-op */
      }
      agoraSourceRef.current = null;
    }
    if (ctxRef.current && ctxRef.current.state !== "closed") {
      ctxRef.current.close();
    }
  }, [clearTimer, clearNodes]);

  const toggleNightMode = useCallback(() => {
    setNightMode((prev) => {
      const entering = !prev;
      if (entering) {
        // Night Switch: immediately reset to Dawn.
        clearTimer();
        clearNodes();
        setStage("dawn");
        // Re-trigger the dawn stage after state updates settle.
        setTimeout(() => {
          if (runningRef.current) activateStage("dawn");
        }, 50);
      }
      return entering;
    });
  }, [clearTimer, clearNodes, activateStage]);

  const attachAgoraTrack = useCallback((track: MediaStreamTrack) => {
    agoraTrackRef.current = track;
  }, []);

  return {
    stage,
    nightMode,
    toggleNightMode,
    start,
    stop,
    attachAgoraTrack,
  };
}
