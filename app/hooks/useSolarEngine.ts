"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ── Call timeline ─────────────────────────────────────────────────────────────
// Total call = 29 s split across 4 stages.
// The MASTER GAIN on the outgoing mic follows this arc regardless of voice level:
//   Dawn  : 0.05 → 0.50  (slow start — even if user speaks loud)
//   Noon  : 0.00          (absolute silence)
//   Dusk  : 0.00 → 1.00 → 0.50  (breathe peak)
//   Sunset: 0.50 → 0.001 (slow fade to silence)

const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn:   8_000,
  noon:   6_000,
  dusk:   5_000,
  sunset: 10_000,
};

const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01
export type SolarStage = "dawn" | "noon" | "dusk" | "sunset";

export interface SolarEngineState {
  stage: SolarStage;
  nightMode: boolean;
  /** Elapsed seconds since start (for progress bar) */
  elapsed: number;
  /** Total call duration in seconds */
  totalDuration: number;
  toggleNightMode: () => void;
  start: () => void;
  stop: () => void;
  processMicTrack: (track: MediaStreamTrack | null) => MediaStreamTrack | null;
}

export function useSolarEngine(): SolarEngineState {
  const [stage, setStage] = useState<SolarStage>("dawn");
  const [nightMode, setNightMode] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const TOTAL_DURATION_S = Object.values(STAGE_DURATIONS_MS).reduce((a, b) => a + b, 0) / 1000;

  const ctxRef = useRef<AudioContext | null>(null);
  const runningRef = useRef(false);
  const startTimeRef = useRef<number>(0);

  const generatorNodesRef = useRef<AudioNode[]>([]);
  const stageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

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
      bypassGainNodeRef.current.gain.setValueAtTime(0.05, ctx.currentTime);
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

  // ── Stage runners ────────────────────────────────────────────────────────

  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();
    if (!bypassGainNodeRef.current || !hpfGainNodeRef.current) return;

    const now = ctx.currentTime;
    const dur = STAGE_DURATIONS_MS.dawn / 1000;

    // Master gain: 0.05 → 0.50 (slow ramp-up: even loud voice starts quiet)
    bypassGainNodeRef.current.gain.setValueAtTime(0.05, now);
    bypassGainNodeRef.current.gain.linearRampToValueAtTime(0.5, now + dur);
    hpfGainNodeRef.current.gain.setValueAtTime(0, now);

    // Sub-bass ambient tone at -40 dBFS (does not affect outgoing mic)
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(100, now);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(DB_NEGATIVE_40_LINEAR, now);
    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start();
    generatorNodesRef.current.push(osc, oscGain);
  }, [getCtx, clearGenerators, initGraph]);

  const runNoon = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    // Absolute silence: zero all gains immediately
    if (bypassGainNodeRef.current) {
      bypassGainNodeRef.current.gain.cancelScheduledValues(ctx.currentTime);
      bypassGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
    }
    if (hpfGainNodeRef.current) {
      hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
    }
    ctx.suspend();
  }, [getCtx, clearGenerators]);

  const runDusk = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();
    if (!bypassGainNodeRef.current || !hpfGainNodeRef.current) return;

    const now = ctx.currentTime;

    // Master gain breathe arc: 0 → 1.0 peak → 0.5
    bypassGainNodeRef.current.gain.cancelScheduledValues(now);
    bypassGainNodeRef.current.gain.setValueAtTime(0, now);
    bypassGainNodeRef.current.gain.linearRampToValueAtTime(1.0, now + 1.5);
    bypassGainNodeRef.current.gain.linearRampToValueAtTime(0.5, now + 3.0);
    hpfGainNodeRef.current.gain.setValueAtTime(0, now);

    // One-shot 150 Hz pulse
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(150, now);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0, now);
    oscGain.gain.linearRampToValueAtTime(Math.pow(10, -6 / 20), now + 1.5);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);
    osc.stop(now + 3.05);
    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    generatorNodesRef.current.push(osc, oscGain);
  }, [getCtx, clearGenerators, initGraph]);

  const runSunset = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();
    if (!bypassGainNodeRef.current || !hpfGainNodeRef.current) return;

    const now = ctx.currentTime;
    const dur = STAGE_DURATIONS_MS.sunset / 1000;

    // Route through HPF only
    bypassGainNodeRef.current.gain.cancelScheduledValues(now);
    bypassGainNodeRef.current.gain.setValueAtTime(0, now);

    // HPF gain: 0.5 → fade to near-silence (slow beautiful fade-out)
    hpfGainNodeRef.current.gain.cancelScheduledValues(now);
    hpfGainNodeRef.current.gain.setValueAtTime(0.5, now);
    hpfGainNodeRef.current.gain.exponentialRampToValueAtTime(0.001, now + dur);

    // Brightness modulation via Q
    if (hpfNodeRef.current) {
      hpfNodeRef.current.Q.setValueAtTime(0.707, now);
      hpfNodeRef.current.Q.linearRampToValueAtTime(8.0, now + 4.0);
      hpfNodeRef.current.Q.linearRampToValueAtTime(0.707, now + 8.0);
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

  // Elapsed timer for progress bar
  useEffect(() => {
    if (elapsedTimerRef.current) clearInterval(elapsedTimerRef.current);
    return () => { if (elapsedTimerRef.current) clearInterval(elapsedTimerRef.current); };
  }, []);

  // ── Public API ────────────────────────────────────────────────────────────
  const start = useCallback(() => {
    runningRef.current = true;
    startTimeRef.current = Date.now();
    setStage("dawn");
    setElapsed(0);
    elapsedTimerRef.current = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000));
    }, 1000);
  }, []);

  const stop = useCallback(() => {
    runningRef.current = false;
    clearTimer();
    clearGenerators();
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
  }, [clearTimer, clearGenerators]);

  const toggleNightMode = useCallback(() => {
    setNightMode(prev => {
      if (!prev) {
        clearTimer();
        clearGenerators();
        setStage("dawn");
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

  return { stage, nightMode, elapsed, totalDuration: TOTAL_DURATION_S, toggleNightMode, start, stop, processMicTrack };
}
