"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ── Call timeline ─────────────────────────────────────────────────────────────
// Total call = 300 s (5 minutes) split across 4 stages:
//   Dawn  : 0s to 90s   (1.5 min)
//   Noon  : 90s to 150s  (1.0 min)
//   Dusk  : 150s to 240s (1.5 min)
//   Sunset: 240s to 300s (1.0 min)
//
// The MASTER GAIN follows this exact curve:
//   Dawn  : starts slow at 0.05, ramps up linearly to 0.8
//   Noon  : absolute silence (0.0)
//   Dusk  : ramps up from 0 to 1.0 (peak at 195s), then down to 0.5 (at 240s)
//   Sunset: ramps down from 0.5 to 0.0 (silent at 300s)

const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn:   90_000,
  noon:   60_000,
  dusk:   90_000,
  sunset: 60_000,
};

const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01
export type SolarStage = "dawn" | "noon" | "dusk" | "sunset";

export interface SolarEngineState {
  stage: SolarStage;
  nightMode: boolean;
  elapsed: number;
  totalDuration: number;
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
  const [systemGainDb, setSystemGainDb] = useState(-26); // Start at -26dB (0.05 gain)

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

  // ── Envelope & Audio Calculation ──────────────────────────────────────────

  const updateSystemEnvelopeGains = useCallback(() => {
    if (!runningRef.current) return;
    const elapsedSeconds = (Date.now() - startTimeRef.current) / 1000;
    setElapsed(Math.min(Math.floor(elapsedSeconds), TOTAL_DURATION_S));

    let currentGain = 0;

    if (elapsedSeconds < 90) {
      // Stage 1 (Dawn): 0s to 90s -> 0.05 to 0.8
      const ratio = elapsedSeconds / 90;
      currentGain = 0.05 + 0.75 * ratio;
    } else if (elapsedSeconds < 150) {
      // Stage 2 (Noon): 90s to 150s -> 0.0 (Silence)
      currentGain = 0;
    } else if (elapsedSeconds < 240) {
      // Stage 3 (Dusk): 150s to 240s -> Ramps up to 1.0 (at 195s), then down to 0.5 (at 240s)
      const stageElapsed = elapsedSeconds - 150;
      if (stageElapsed < 45) {
        // Ramp up 0.0 -> 1.0
        currentGain = stageElapsed / 45;
      } else {
        // Ramp down 1.0 -> 0.5
        currentGain = 1.0 - 0.5 * ((stageElapsed - 45) / 45);
      }
    } else if (elapsedSeconds <= TOTAL_DURATION_S) {
      // Stage 4 (Sunset): 240s to 300s -> 0.5 down to 0.0
      const stageElapsed = elapsedSeconds - 240;
      currentGain = 0.5 * (1 - stageElapsed / 60);
    } else {
      currentGain = 0;
    }

    // Apply gains directly to bypass or HPF path
    if (bypassGainNodeRef.current && hpfGainNodeRef.current) {
      const isSunset = elapsedSeconds >= 240;
      const ctx = getCtx();
      
      if (isSunset) {
        // Sunset uses High-pass path
        bypassGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
        hpfGainNodeRef.current.gain.setValueAtTime(currentGain, ctx.currentTime);
      } else {
        // Other stages use standard bypass path
        bypassGainNodeRef.current.gain.setValueAtTime(currentGain, ctx.currentTime);
        hpfGainNodeRef.current.gain.setValueAtTime(0, ctx.currentTime);
      }
    }

    // Convert linear gain to Decibels for the indicator
    if (currentGain <= 0.0001) {
      setSystemGainDb(-100);
    } else {
      setSystemGainDb(Math.round(20 * Math.log10(currentGain)));
    }
  }, [getCtx]);

  // ── Stage runners ────────────────────────────────────────────────────────

  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    initGraph();

    // Sub-bass ambient tone at -40 dBFS (does not affect outgoing mic)
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(100, ctx.currentTime);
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
    ctx.suspend();
  }, [getCtx, clearGenerators]);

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
    setSystemGainDb(-26);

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

  return { stage, nightMode, elapsed, totalDuration: TOTAL_DURATION_S, systemGainDb, toggleNightMode, start, stop, processMicTrack };
}
