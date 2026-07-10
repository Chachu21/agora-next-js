/**
 * useSolarEngine.ts
 *
 * Custom hook implementing the 4-stage "Solar Session" procedural audio engine.
 *
 * Routing remote user stream (agoraTrack) directly inside the Web Audio API graph:
 * - Stage 1 (Dawn): Remote stream plays unfiltered. Sub-bass sine wave (100 Hz @ -40 dBFS) plays.
 * - Stage 2 (Noon): Complete silence. Remote stream is disconnected/muted, all oscillators killed.
 * - Stage 3 (Dusk): Remote stream plays unfiltered. One-shot 150 Hz sine pulse with a 3 s envelope plays.
 * - Stage 4 (Sunset): Remote stream passes through a 5 kHz High-Pass Filter (HPF).
 *                    Q (brightness) is modulated over time. Gain remains constant.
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
  attachAgoraTrack: (track: MediaStreamTrack | null) => void;
}

export function useSolarEngine(): SolarEngineState {
  const [stage, setStage] = useState<SolarStage>("dawn");
  const [nightMode, setNightMode] = useState(false);

  const ctxRef = useRef<AudioContext | null>(null);
  const runningRef = useRef(false);

  // Active procedural generators (oscillators, local envelope nodes) to disconnect/stop
  const activeGeneratorsRef = useRef<AudioNode[]>([]);
  const stageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Remote participant stream nodes
  const agoraTrackRef = useRef<MediaStreamTrack | null>(null);
  const remoteSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);

  // Main output gain node that connects to speakers (ctx.destination)
  const mainGainNodeRef = useRef<GainNode | null>(null);

  const clearTimer = useCallback(() => {
    if (stageTimerRef.current) {
      clearTimeout(stageTimerRef.current);
      stageTimerRef.current = null;
    }
  }, []);

  const clearGenerators = useCallback(() => {
    for (const node of activeGeneratorsRef.current) {
      try {
        node.disconnect();
      } catch {}
    }
    activeGeneratorsRef.current = [];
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

  const initGraph = useCallback(() => {
    const ctx = getCtx();
    if (!mainGainNodeRef.current) {
      const mainGain = ctx.createGain();
      mainGain.gain.setValueAtTime(1.0, ctx.currentTime);
      mainGain.connect(ctx.destination);
      mainGainNodeRef.current = mainGain;
    }
    return { ctx, mainGain: mainGainNodeRef.current };
  }, [getCtx]);

  // Re-route the remote participant's source node depending on the active stage.
  // This ensures that we hear them normally in 1 and 3, filtered in 4, and absolute silence in 2.
  const routeRemoteStream = useCallback((currentStage: SolarStage) => {
    const { ctx, mainGain } = initGraph();

    // Clean up old connections first
    if (remoteSourceNodeRef.current) {
      try {
        remoteSourceNodeRef.current.disconnect();
      } catch {}
    }

    if (!agoraTrackRef.current) return;

    // Create the source node if it doesn't exist
    if (!remoteSourceNodeRef.current) {
      const stream = new MediaStream([agoraTrackRef.current]);
      remoteSourceNodeRef.current = ctx.createMediaStreamSource(stream);
    }

    const source = remoteSourceNodeRef.current;

    switch (currentStage) {
      case "dawn":
      case "dusk":
        // Route unfiltered
        mainGain.gain.setValueAtTime(1.0, ctx.currentTime);
        source.connect(mainGain);
        break;

      case "noon":
        // Complete silence (mute main output)
        mainGain.gain.setValueAtTime(0.0, ctx.currentTime);
        break;

      case "sunset": {
        // Route through a strict 5 kHz High-Pass Filter
        mainGain.gain.setValueAtTime(1.0, ctx.currentTime);

        const hpf = ctx.createBiquadFilter();
        hpf.type = "highpass";
        hpf.frequency.setValueAtTime(5000, ctx.currentTime);

        // Modulate brightness by ramping Q factor over time
        const now = ctx.currentTime;
        hpf.Q.setValueAtTime(0.707, now);
        hpf.Q.linearRampToValueAtTime(8.0, now + 4.0);
        hpf.Q.linearRampToValueAtTime(0.707, now + 8.0);

        source.connect(hpf);
        hpf.connect(mainGain);

        // Store filter node in activeGenerators so it is cleaned up on stage transition
        activeGeneratorsRef.current.push(hpf);
        break;
      }
    }
  }, [initGraph]);

  // ── Stage generators ──────────────────────────────────────────────────────

  const runDawn = useCallback(() => {
    const { ctx } = initGraph();
    clearGenerators();
    routeRemoteStream("dawn");

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(100, ctx.currentTime); // sub-bass 100 Hz

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(DB_NEGATIVE_40_LINEAR, ctx.currentTime); // -40 dBFS

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();

    activeGeneratorsRef.current.push(osc, gain);
  }, [initGraph, clearGenerators, routeRemoteStream]);

  const runNoon = useCallback(() => {
    clearGenerators();
    routeRemoteStream("noon");
    ctxRef.current?.suspend();
  }, [clearGenerators, routeRemoteStream]);

  const runDusk = useCallback(() => {
    const { ctx } = initGraph();
    clearGenerators();
    routeRemoteStream("dusk");

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(150, ctx.currentTime); // 150 Hz midpoint pulse

    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0, now);
    // Linear rise to -6 dBFS peak at 1.5 seconds, then exponential decay by 3 seconds
    gain.gain.linearRampToValueAtTime(Math.pow(10, -6 / 20), now + 1.5);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);

    osc.stop(now + 3.05);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);

    activeGeneratorsRef.current.push(osc, gain);
  }, [initGraph, clearGenerators, routeRemoteStream]);

  const runSunset = useCallback(() => {
    clearGenerators();
    routeRemoteStream("sunset");
  }, [clearGenerators, routeRemoteStream]);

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

    if (remoteSourceNodeRef.current) {
      try {
        remoteSourceNodeRef.current.disconnect();
      } catch {}
      remoteSourceNodeRef.current = null;
    }
    if (mainGainNodeRef.current) {
      try {
        mainGainNodeRef.current.disconnect();
      } catch {}
      mainGainNodeRef.current = null;
    }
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

  const attachAgoraTrack = useCallback((track: MediaStreamTrack | null) => {
    agoraTrackRef.current = track;
    if (track === null) {
      if (remoteSourceNodeRef.current) {
        try { remoteSourceNodeRef.current.disconnect(); } catch {}
        remoteSourceNodeRef.current = null;
      }
    } else if (runningRef.current) {
      // Re-trigger the active stage routing to hook up the newly attached track
      routeRemoteStream(stage);
    }
  }, [stage, routeRemoteStream]);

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
    attachAgoraTrack,
  };
}
