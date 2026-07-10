"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ── Call timeline ─────────────────────────────────────────────────────────────
// Total call = 300 s (5 minutes) — smooth sine‑wave envelope:
//
//   0:00 – 2:30  (0–150 s)   sin‑ramp   0 % → 100 %
//   2:30 – 3:30  (150–210 s) plateau     100 %
//   3:30 – 5:00  (210–300 s) cos‑ramp   100 % → 0 %
//
// Stage boundaries (purely cosmetic / ambient cues):
//   Dawn  : 0s – 150s  (ramp‑up phase)
//   Noon  : 150s – 210s (peak plateau)
//   Dusk  : 210s – 270s (first half of ramp‑down)
//   Sunset: 270s – 300s (final fade to silence)

const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn:   150_000,
  noon:    60_000,
  dusk:    60_000,
  sunset:  30_000,
};

const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01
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

  // ── Envelope & Audio Calculation (sine‑wave) ─────────────────────────────

  const HALF_DURATION = TOTAL_DURATION_S * 0.5;       // 150 s — ramp‑up end
  const PLATEAU_END   = TOTAL_DURATION_S * 0.7;        // 210 s — plateau end
  const FADE_DURATION = TOTAL_DURATION_S * 0.3;        //  90 s — ramp‑down length

  const updateSystemEnvelopeGains = useCallback(() => {
    if (!runningRef.current) return;
    const elapsedSeconds = (Date.now() - startTimeRef.current) / 1000;
    const clamped = Math.min(elapsedSeconds, TOTAL_DURATION_S);
    setElapsed(Math.floor(clamped));

    // ── Sine‑wave envelope ────────────────────────────────────────────────
    // Phase 1 (0–150 s) : sin‑ramp-  0 → 1
    // Phase 2 (150–210 s): plateau    1
    // Phase 3 (210–300 s): cos‑ramp   1 → 0
    let envelopeGain: number;

    if (clamped < HALF_DURATION) {
      // sin(π/2 * t/150) smoothly rises from 0 to 1
      envelopeGain = Math.sin((clamped / HALF_DURATION) * Math.PI / 2);
    } else if (clamped < PLATEAU_END) {
      envelopeGain = 1;
    } else {
      // cos(π/2 * (t-210)/90) smoothly falls from 1 to 0
      const fadeT = Math.min((clamped - PLATEAU_END) / FADE_DURATION, 1);
      envelopeGain = Math.cos(fadeT * Math.PI / 2);
    }

    if (clamped >= TOTAL_DURATION_S) envelopeGain = 0;

    // ── Route gain to the audio graph ─────────────────────────────────────
    if (bypassGainNodeRef.current && hpfGainNodeRef.current) {
      const useHpf = clamped >= PLATEAU_END; // HPF path during ramp‑down
      const ctx = getCtx();
      if (useHpf) {
        bypassGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
        hpfGainNodeRef.current.gain.setValueAtTime(envelopeGain, ctx.currentTime);
      } else {
        bypassGainNodeRef.current.gain.setValueAtTime(envelopeGain, ctx.currentTime);
        hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
      }
    }

    // ── Push state for the UI ─────────────────────────────────────────────
    const pct = Math.round(envelopeGain * 100);
    setIntensity(pct);
    setSystemGainDb(pct <= 0 ? -100 : Math.round(20 * Math.log10(envelopeGain)));
  }, [getCtx]);

  // ── Stage runners ────────────────────────────────────────────────────────

  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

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
    clearGenerators();
    // No ambient tone — just clean mic pass‑through at peak gain
  }, [clearGenerators]);

  const runDusk = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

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

    // Brightness modulation via Q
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
