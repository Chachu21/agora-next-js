/**
 * useSolarEngine.ts
 *
 * Custom hook implementing the 4-stage "Solar Session" procedural audio engine.
 *
 * Processes the local microphone track through a Web Audio API graph
 * and exposes a `processedTrack` (MediaStreamTrack) to be published via Agora.
 *
 * This completely avoids mobile Safari/Chrome WebRTC audio routing bugs
 * by using the standard Agora player for incoming remote audio.
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const STAGE_DURATIONS_MS: Record<SolarStage, number> = {
  dawn: 8_000,
  noon: 6_000,
  dusk: 5_000,
  sunset: 10_000,
};

const DB_NEGATIVE_40_LINEAR = Math.pow(10, -40 / 20); // ≈ 0.01

export type SolarStage = "dawn" | "noon" | "dusk" | "sunset";

export interface SolarEngineState {
  stage: SolarStage;
  nightMode: boolean;
  toggleNightMode: () => void;
  start: () => void;
  stop: () => void;
  processMicTrack: (track: MediaStreamTrack | null) => MediaStreamTrack | null;
}

export function useSolarEngine(): SolarEngineState {
  const [stage, setStage] = useState<SolarStage>("dawn");
  const [nightMode, setNightMode] = useState(false);

  const ctxRef = useRef<AudioContext | null>(null);
  const runningRef = useRef(false);

  // Procedural tone generator nodes (sub-bass / pulse)
  const generatorNodesRef = useRef<AudioNode[]>([]);
  const stageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Web Audio nodes for processing the microphone
  const rawMicTrackRef = useRef<MediaStreamTrack | null>(null);
  const micSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const bypassGainNodeRef = useRef<GainNode | null>(null);
  const hpfNodeRef = useRef<BiquadFilterNode | null>(null);
  const hpfGainNodeRef = useRef<GainNode | null>(null);
  const destinationNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const processedTrackRef = useRef<MediaStreamTrack | null>(null);

  const clearTimer = useCallback(() => {
    if (stageTimerRef.current) {
      clearTimeout(stageTimerRef.current);
      stageTimerRef.current = null;
    }
  }, []);

  const clearGenerators = useCallback(() => {
    for (const node of generatorNodesRef.current) {
      try {
        node.disconnect();
      } catch {}
    }
    generatorNodesRef.current = [];
  }, []);

  const getCtx = useCallback((): AudioContext => {
    if (!ctxRef.current || ctxRef.current.state === "closed") {
      ctxRef.current = new AudioContext();
    }
    if (ctxRef.current.state === "suspended") {
      ctxRef.current.resume();
    }
    return ctxRef.current;
  }, []);

  // Set up or update the routing of the local mic through the Web Audio graph
  const updateMicRouting = useCallback((currentStage: SolarStage) => {
    if (!rawMicTrackRef.current) return;
    const ctx = getCtx();

    // Initialize the destination and routing nodes if they don't exist
    if (!destinationNodeRef.current) {
      destinationNodeRef.current = ctx.createMediaStreamDestination();
      processedTrackRef.current = destinationNodeRef.current.stream.getAudioTracks()[0];
    }
    if (!bypassGainNodeRef.current) {
      bypassGainNodeRef.current = ctx.createGain();
      bypassGainNodeRef.current.connect(destinationNodeRef.current);
    }
    if (!hpfNodeRef.current) {
      hpfNodeRef.current = ctx.createBiquadFilter();
      hpfNodeRef.current.type = "highpass";
      hpfNodeRef.current.frequency.setValueAtTime(5000, ctx.currentTime);
    }
    if (!hpfGainNodeRef.current) {
      hpfGainNodeRef.current = ctx.createGain();
      hpfNodeRef.current.connect(hpfGainNodeRef.current);
      hpfGainNodeRef.current.connect(destinationNodeRef.current);
    }
    if (!micSourceNodeRef.current) {
      const stream = new MediaStream([rawMicTrackRef.current]);
      micSourceNodeRef.current = ctx.createMediaStreamSource(stream);
      micSourceNodeRef.current.connect(bypassGainNodeRef.current);
      micSourceNodeRef.current.connect(hpfNodeRef.current);
    }

    const bypassGain = bypassGainNodeRef.current;
    const hpfGain = hpfGainNodeRef.current;
    const hpf = hpfNodeRef.current;

    // Apply stage routing to the local mic stream
    switch (currentStage) {
      case "dawn":
      case "dusk":
        // Stage 1 & 3: Normal bypass (unfiltered voice)
        bypassGain.gain.setValueAtTime(1.0, ctx.currentTime);
        hpfGain.gain.setValueAtTime(0.0, ctx.currentTime);
        break;

      case "noon":
        // Stage 2: Absolute silence (mute both bypass and filter routes)
        bypassGain.gain.setValueAtTime(0.0, ctx.currentTime);
        hpfGain.gain.setValueAtTime(0.0, ctx.currentTime);
        break;

      case "sunset": {
        // Stage 4: Route exclusively through the High-Pass Filter
        bypassGain.gain.setValueAtTime(0.0, ctx.currentTime);
        hpfGain.gain.setValueAtTime(1.0, ctx.currentTime);

        // Modulate Q (brightness) dynamically over time
        const now = ctx.currentTime;
        hpf.Q.setValueAtTime(0.707, now);
        hpf.Q.linearRampToValueAtTime(8.0, now + 4.0);
        hpf.Q.linearRampToValueAtTime(0.707, now + 8.0);
        break;
      }
    }
  }, [getCtx]);

  // ── Stage tone generators (played to local speakers) ──────────────────────

  const runDawn = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    updateMicRouting("dawn");

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(100, ctx.currentTime); // 100 Hz sub-bass

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(DB_NEGATIVE_40_LINEAR, ctx.currentTime); // -40 dBFS

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();

    generatorNodesRef.current.push(osc, gain);
  }, [getCtx, clearGenerators, updateMicRouting]);

  const runNoon = useCallback(() => {
    clearGenerators();
    updateMicRouting("noon");
    ctxRef.current?.suspend();
  }, [updateMicRouting]);

  const runDusk = useCallback(() => {
    const ctx = getCtx();
    clearGenerators();
    updateMicRouting("dusk");

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(150, ctx.currentTime); // 150 Hz midpoint

    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(Math.pow(10, -6 / 20), now + 1.5);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);

    osc.stop(now + 3.05);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);

    generatorNodesRef.current.push(osc, gain);
  }, [getCtx, clearGenerators, updateMicRouting]);

  const runSunset = useCallback(() => {
    clearGenerators();
    updateMicRouting("sunset");
  }, [updateMicRouting]);

  // ── State machine ──────────────────────────────────────────────────────────

  const STAGE_ORDER: SolarStage[] = ["dawn", "noon", "dusk", "sunset"];

  const advanceStage = useCallback((current: SolarStage) => {
    const idx = STAGE_ORDER.indexOf(current);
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
    clearGenerators();

    if (micSourceNodeRef.current) {
      try { micSourceNodeRef.current.disconnect(); } catch {}
      micSourceNodeRef.current = null;
    }
    if (bypassGainNodeRef.current) {
      try { bypassGainNodeRef.current.disconnect(); } catch {}
      bypassGainNodeRef.current = null;
    }
    if (hpfNodeRef.current) {
      try { hpfNodeRef.current.disconnect(); } catch {}
      hpfNodeRef.current = null;
    }
    if (hpfGainNodeRef.current) {
      try { hpfGainNodeRef.current.disconnect(); } catch {}
      hpfGainNodeRef.current = null;
    }
    if (destinationNodeRef.current) {
      try { destinationNodeRef.current.disconnect(); } catch {}
      destinationNodeRef.current = null;
    }
    processedTrackRef.current = null;
    rawMicTrackRef.current = null;

    if (ctxRef.current && ctxRef.current.state !== "closed") {
      ctxRef.current.close();
      ctxRef.current = null;
    }
  }, [clearTimer, clearGenerators]);

  const toggleNightMode = useCallback(() => {
    setNightMode((prev) => {
      const entering = !prev;
      if (entering) {
        clearTimer();
        clearGenerators();
        setStage("dawn");
        setTimeout(() => {
          if (runningRef.current) activateStage("dawn");
        }, 50);
      }
      return entering;
    });
  }, [clearTimer, clearGenerators, activateStage]);

  const processMicTrack = useCallback((track: MediaStreamTrack | null): MediaStreamTrack | null => {
    rawMicTrackRef.current = track;
    if (track === null) {
      stop();
      return null;
    }

    // Set up the routing nodes
    updateMicRouting(stage);
    return processedTrackRef.current;
  }, [stage, updateMicRouting, stop]);

  useEffect(() => {
    return () => {
      stop();
    };
  }, [stop]);

  return {
    stage,
    nightMode,
    toggleNightMode,
    start,
    stop,
    processMicTrack,
  };
}
