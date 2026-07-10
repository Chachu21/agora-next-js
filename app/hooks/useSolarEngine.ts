"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ── Call timeline ─────────────────────────────────────────────────────────────
// Total call = 300 s (5 minutes) — pure sine‑wave envelope (symmetrical):
//
//   0:00 – 2:30  (0–150 s)   sin 0 → π/2   0 % → 100 %   ramp‑up
//   2:30 – 5:00  (150–300 s) sin π/2 → π   100 % → 0 %   ramp‑down
//
// Stage boundaries (purely cosmetic / ambient cues):
//   Dawn  : 0s – 150s  (ramp‑up)
//   Noon  : 150s – 210s (near peak)
//   Dusk  : 210s – 270s (ramp‑down)
//   Sunset: 270s – 300s (final fade)

const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn:   150_000,
  noon:    60_000,
  dusk:    60_000,
  sunset:  30_000,
};

const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01
const SUNSET_HPF_GAIN_LINEAR = Math.pow(10, -20 / 20); // ≈ 0.1 (−20 dB) — brightness layer level
export type SolarStage = "dawn" | "noon" | "dusk" | "sunset";

export interface SolarEngineState {
  stage: SolarStage;
  nightMode: boolean;
  elapsed: number;
  totalDuration: number;
  intensity: number; // 0–100 percentage for the sine‑wave envelope
  systemGainDb: number; // Current system envelope level in dB
  toggleNightMode: () => void;
  start: () => void;
  stop: () => void;
  processMicTrack: (track: MediaStreamTrack | null) => MediaStreamTrack | null;
}

export function useSolarEngine(): SolarEngineState {
  const [stage, setStage] = useState<SolarStage>("dawn");
  const [nightMode, setNightMode] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [intensity, setIntensity] = useState(0);
  const [systemGainDb, setSystemGainDb] = useState(-100); // Start silent

  const TOTAL_DURATION_S = 300; // 5 minutes

  const ctxRef = useRef<AudioContext | null>(null);
  const runningRef = useRef(false);
  const startTimeRef = useRef<number>(0);

  // Track current stage synchronously for the gain-update loop (state updates
  // are async, and the loop runs on a 100ms timer independent of re-renders).
  const stageRef = useRef<SolarStage>("dawn");

  const generatorNodesRef = useRef<AudioNode[]>([]);
  const stageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const gainUpdateTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const rawMicTrackRef = useRef<MediaStreamTrack | null>(null);
  const micSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const bypassGainNodeRef = useRef<GainNode | null>(null);
  const hpfNodeRef = useRef<BiquadFilterNode | null>(null);
  const hpfGainNodeRef = useRef<GainNode | null>(null);
  const destinationNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const processedTrackRef = useRef<MediaStreamTrack | null>(null);

  const clearTimer = useCallback(() => {
    if (stageTimerRef.current) { clearTimeout(stageTimerRef.current); stageTimerRef.current = null; }
  }, []);

  const clearGenerators = useCallback(() => {
    for (const node of generatorNodesRef.current) { try { node.disconnect(); } catch {} }
    generatorNodesRef.current = [];
  }, []);

  const getCtx = useCallback((): AudioContext => {
    if (!ctxRef.current || ctxRef.current.state === "closed") {
      ctxRef.current = new AudioContext();
    }
    if (ctxRef.current.state === "suspended") ctxRef.current.resume();
    return ctxRef.current;
  }, []);

  const initGraph = useCallback(() => {
    if (!rawMicTrackRef.current) return;
    const ctx = getCtx();

    if (!destinationNodeRef.current) {
      destinationNodeRef.current = ctx.createMediaStreamDestination();
      processedTrackRef.current = destinationNodeRef.current.stream.getAudioTracks()[0];
    }
    if (!bypassGainNodeRef.current) {
      bypassGainNodeRef.current = ctx.createGain();
      bypassGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
      bypassGainNodeRef.current.connect(destinationNodeRef.current);
    }
    if (!hpfNodeRef.current) {
      hpfNodeRef.current = ctx.createBiquadFilter();
      hpfNodeRef.current.type = "highpass";
      hpfNodeRef.current.frequency.setValueAtTime(5000, ctx.currentTime);
    }
    if (!hpfGainNodeRef.current) {
      hpfGainNodeRef.current = ctx.createGain();
      hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
      hpfNodeRef.current.connect(hpfGainNodeRef.current);
      hpfGainNodeRef.current.connect(destinationNodeRef.current);
    }
    if (!micSourceNodeRef.current) {
      const stream = new MediaStream([rawMicTrackRef.current]);
      micSourceNodeRef.current = ctx.createMediaStreamSource(stream);
      micSourceNodeRef.current.connect(bypassGainNodeRef.current);
      micSourceNodeRef.current.connect(hpfNodeRef.current);
    }
  }, [getCtx]);

  // ── Envelope & Audio Calculation (pure sine‑wave, symmetrical) ──────────

  const updateSystemEnvelopeGains = useCallback(() => {
    if (!runningRef.current) return;
    const elapsedSeconds = (Date.now() - startTimeRef.current) / 1000;
    const clamped = Math.min(elapsedSeconds, TOTAL_DURATION_S);
    setElapsed(Math.floor(clamped));

    // Sine‑squared envelope — sin²(π·t/300):
    //   t=0:   0       (silent)
    //   t=150: 1       (peak at 2:30)
    //   t=240: ~0.35   (last minute — already quiet)
    //   t=270: ~0.10   (last 30 s — very quiet)
    //   t=300: 0       (silent)
    //
    // Squaring makes both ends much quieter while keeping the peak at 100 %.
    const raw = Math.sin((clamped / TOTAL_DURATION_S) * Math.PI);
    const envelopeGain = clamped >= TOTAL_DURATION_S ? 0 : raw * raw;

    // ── Route gain to the audio graph ─────────────────────────────────────
    const ctx = getCtx();
    if (bypassGainNodeRef.current) {
      // Bypass path carries the full-range envelope-following signal at all
      // times, including Sunset — this is what keeps overall loudness
      // constant while the HPF "brightness" layer sits on top of it.
      bypassGainNodeRef.current.gain.setValueAtTime(envelopeGain, ctx.currentTime);
    }

    // ── HPF ("brightness") path ────────────────────────────────────────────
    // Only audible during Sunset. Every other stage keeps it hard-muted so
    // it can't bleed into Dawn/Noon/Dusk. During Sunset it's held at a fixed
    // low level (~-20dB) — the Q sweep in runSunset() modulates timbre, not
    // loudness, so this stays constant rather than following the envelope.
    if (hpfGainNodeRef.current) {
      const hpfLevel = stageRef.current === "sunset" ? SUNSET_HPF_GAIN_LINEAR : 0;
      hpfGainNodeRef.current.gain.setValueAtTime(hpfLevel, ctx.currentTime);
    }

    // ── Push state for the UI ─────────────────────────────────────────────
    const pct = Math.round(envelopeGain * 100);
    setIntensity(pct);
    // Expose dB with a −40 dB floor (displayed as "−40 dB" below that threshold)
    setSystemGainDb(pct <= 0 ? -40 : Math.max(-40, Math.round(20 * Math.log10(envelopeGain))));
  }, [getCtx]);

  // ── Stage runners ────────────────────────────────────────────────────────

  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

    // Sunset's brightness layer must never bleed into Dawn.
    if (hpfGainNodeRef.current) {
      hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
    }

    // Sub-bass ambient tone sweeping 80→120 Hz over the dawn stage
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(80, ctx.currentTime);
    osc.frequency.linearRampToValueAtTime(120, ctx.currentTime + STAGE_DURATIONS_MS.dawn / 1000);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(DB_NEGATIVE_40_LINEAR, ctx.currentTime);
    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start();
    generatorNodesRef.current.push(osc, oscGain);
  }, [getCtx, clearGenerators, initGraph]);

  const runNoon = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    // No ambient tone — just clean mic pass‑through at peak gain.

    // Sunset's brightness layer must never bleed into Noon.
    if (hpfGainNodeRef.current) {
      hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
    }
  }, [getCtx, clearGenerators]);

  const runDusk = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

    // Sunset's brightness layer must never bleed into Dusk.
    if (hpfGainNodeRef.current) {
      hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
    }

    // One-shot 150 Hz pulse (Dusk midpoint sound)
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(150, ctx.currentTime);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0, ctx.currentTime);
    oscGain.gain.linearRampToValueAtTime(Math.pow(10, -6 / 20), ctx.currentTime + 1.5);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 3.0);
    osc.stop(ctx.currentTime + 3.05);
    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(ctx.currentTime);
    generatorNodesRef.current.push(osc, oscGain);
  }, [getCtx, clearGenerators, initGraph]);

  const runSunset = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

    // Brightness modulation via Q. The HPF gain itself is driven by
    // updateSystemEnvelopeGains (fixed ~-20dB while stage === "sunset"),
    // so this sweep changes timbre, not loudness. bypassGainNode keeps
    // following the normal envelope in parallel, which is what makes
    // overall gain feel constant despite the HPF layer switching on.
    if (hpfNodeRef.current) {
      hpfNodeRef.current.Q.setValueAtTime(0.707, ctx.currentTime);
      hpfNodeRef.current.Q.linearRampToValueAtTime(8.0, ctx.currentTime + 4.0);
      hpfNodeRef.current.Q.linearRampToValueAtTime(0.707, ctx.currentTime + 8.0);
    }
  }, [getCtx, clearGenerators, initGraph]);

  // ── State machine ─────────────────────────────────────────────────────────
  const STAGE_ORDER: SolarStage[] = ["dawn", "noon", "dusk", "sunset"];

  const advanceStage = useCallback((s: SolarStage) => {
    const idx = STAGE_ORDER.indexOf(s);
    return STAGE_ORDER[(idx + 1) % STAGE_ORDER.length];
  }, []);

  const activateStage = useCallback((s: SolarStage) => {
    stageRef.current = s;
    switch (s) {
      case "dawn":   runDawn();   break;
      case "noon":   runNoon();   break;
      case "dusk":   runDusk();   break;
      case "sunset": runSunset(); break;
    }
  }, [runDawn, runNoon, runDusk, runSunset]);

  useEffect(() => {
    if (!runningRef.current) return;
    activateStage(stage);
    clearTimer();
    stageTimerRef.current = setTimeout(() => {
      if (!runningRef.current) return;
      setStage(advanceStage(stage));
    }, STAGE_DURATIONS_MS[stage]);
    return () => { clearTimer(); };
  }, [stage, activateStage, advanceStage, clearTimer]);

  useEffect(() => {
    return () => {
      if (elapsedTimerRef.current) clearInterval(elapsedTimerRef.current);
      if (gainUpdateTimerRef.current) clearInterval(gainUpdateTimerRef.current);
    };
  }, []);

  // ── Public API ────────────────────────────────────────────────────────────
  const start = useCallback(() => {
    runningRef.current = true;
    startTimeRef.current = Date.now();
    stageRef.current = "dawn";
    setStage("dawn");
    setElapsed(0);
    setIntensity(0);
    setSystemGainDb(-100);

    // Update time counter and gains dynamically every 100ms
    gainUpdateTimerRef.current = setInterval(updateSystemEnvelopeGains, 100);
  }, [updateSystemEnvelopeGains]);

  const stop = useCallback(() => {
    runningRef.current = false;
    clearTimer();
    clearGenerators();
    if (gainUpdateTimerRef.current) { clearInterval(gainUpdateTimerRef.current); gainUpdateTimerRef.current = null; }
    if (elapsedTimerRef.current) { clearInterval(elapsedTimerRef.current); elapsedTimerRef.current = null; }
    if (micSourceNodeRef.current) { try { micSourceNodeRef.current.disconnect(); } catch {} micSourceNodeRef.current = null; }
    if (bypassGainNodeRef.current) { try { bypassGainNodeRef.current.disconnect(); } catch {} bypassGainNodeRef.current = null; }
    if (hpfNodeRef.current) { try { hpfNodeRef.current.disconnect(); } catch {} hpfNodeRef.current = null; }
    if (hpfGainNodeRef.current) { try { hpfGainNodeRef.current.disconnect(); } catch {} hpfGainNodeRef.current = null; }
    if (destinationNodeRef.current) { try { destinationNodeRef.current.disconnect(); } catch {} destinationNodeRef.current = null; }
    processedTrackRef.current = null;
    rawMicTrackRef.current = null;
    if (ctxRef.current && ctxRef.current.state !== "closed") { ctxRef.current.close(); ctxRef.current = null; }
    setElapsed(0);
    setIntensity(0);
    setSystemGainDb(-100);
  }, [clearTimer, clearGenerators]);

  const toggleNightMode = useCallback(() => {
    setNightMode(prev => {
      if (!prev) {
        clearTimer();
        clearGenerators();
        // Reset call start time on Night Switch
        startTimeRef.current = Date.now();
        stageRef.current = "dawn";
        setStage("dawn");
        setElapsed(0);
        setTimeout(() => { if (runningRef.current) activateStage("dawn"); }, 50);
      }
      return !prev;
    });
  }, [clearTimer, clearGenerators, activateStage]);

  const processMicTrack = useCallback((track: MediaStreamTrack | null): MediaStreamTrack | null => {
    rawMicTrackRef.current = track;
    if (track === null) { stop(); return null; }
    initGraph();
    return processedTrackRef.current;
  }, [initGraph, stop]);

  useEffect(() => { return () => { stop(); }; }, [stop]);

  return { stage, nightMode, elapsed, totalDuration: TOTAL_DURATION_S, intensity, systemGainDb, toggleNightMode, start, stop, processMicTrack };
}