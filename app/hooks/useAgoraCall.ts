/**
 * useAgoraCall.ts — Real-time voice call hook
 *
 * Key fixes vs. previous version:
 * - Correctly reads NEXT_PUBLIC_AGORA_APP_ID at call time (not module scope)
 * - Passes token as string | null — Agora accepts null in no-certificate projects
 * - Proper error messages surfaced to the UI
 * - Tracks remote users in a Map so the UI can render per-user state
 * - Volume-level sampling for speaking indicators (50 ms polling)
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  IAgoraRTCClient,
  IMicrophoneAudioTrack,
  IAgoraRTC,
  IAgoraRTCRemoteUser,
} from "agora-rtc-sdk-ng";
import { fetchAgoraToken } from "../lib/agoraTokenClient";

export type CallStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface RemoteParticipant {
  uid: number | string;
  isSpeaking: boolean;
}

export interface AgoraCallState {
  status: CallStatus;
  errorMsg: string | null;
  isMuted: boolean;
  localUid: number | null;
  localVolume: number; // 0–100
  remoteParticipants: RemoteParticipant[];
  join: (channel: string) => Promise<void>;
  leave: () => Promise<void>;
  toggleMute: () => void;
  localMediaTrack: MediaStreamTrack | null;
}

export function useAgoraCall(): AgoraCallState {
  const [status, setStatus]       = useState<CallStatus>("idle");
  const [errorMsg, setErrorMsg]   = useState<string | null>(null);
  const [isMuted, setIsMuted]     = useState(false);
  const [localUid, setLocalUid]   = useState<number | null>(null);
  const [localVolume, setLocalVolume] = useState(0);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [localMediaTrack, setLocalMediaTrack] = useState<MediaStreamTrack | null>(null);

  const clientRef  = useRef<IAgoraRTCClient | null>(null);
  const micRef     = useRef<IMicrophoneAudioTrack | null>(null);
  const sdkRef     = useRef<IAgoraRTC | null>(null);
  const volTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /** Lazy-load the SDK — must never run on the server. */
  const getSdk = useCallback(async (): Promise<IAgoraRTC> => {
    if (!sdkRef.current) {
      const mod = await import("agora-rtc-sdk-ng");
      sdkRef.current = mod.default as IAgoraRTC;
    }
    return sdkRef.current;
  }, []);

  /** Poll local mic volume at 50 ms for the speaking indicator. */
  const startVolumePolling = useCallback(() => {
    volTimerRef.current = setInterval(() => {
      const vol = micRef.current?.getVolumeLevel() ?? 0;
      setLocalVolume(Math.round(vol * 100));
    }, 50);
  }, []);

  const stopVolumePolling = useCallback(() => {
    if (volTimerRef.current) {
      clearInterval(volTimerRef.current);
      volTimerRef.current = null;
    }
    setLocalVolume(0);
  }, []);

  // ── join ──────────────────────────────────────────────────────────────────

  const join = useCallback(async (channel: string) => {
    if (status === "connecting" || status === "connected") return;
    setErrorMsg(null);
    setStatus("connecting");

    try {
      const AgoraRTC = await getSdk();

      // Read App ID at call time so hot-reloaded .env changes are picked up.
      const APP_ID = process.env.NEXT_PUBLIC_AGORA_APP_ID ?? "";
      if (!APP_ID) {
        throw new Error("NEXT_PUBLIC_AGORA_APP_ID is not set in .env");
      }

      const client = AgoraRTC.createClient({
        mode: "rtc",
        codec: "vp8",
        // GAME_STREAMING: full-band audio, lowest latency, no AGC/NS by default.
        audioScenario: "game_streaming" as "game_streaming",
      } as Parameters<IAgoraRTC["createClient"]>[0]);

      clientRef.current = client;

      // Remote user tracking
      const remoteMap = new Map<string | number, RemoteParticipant>();
      const syncRemotes = () =>
        setRemoteParticipants(Array.from(remoteMap.values()));

      client.on("user-joined", (user: IAgoraRTCRemoteUser) => {
        remoteMap.set(user.uid, { uid: user.uid, isSpeaking: false });
        syncRemotes();
      });

      client.on("user-left", (user: IAgoraRTCRemoteUser) => {
        remoteMap.delete(user.uid);
        syncRemotes();
      });

      client.on(
        "user-published",
        async (user: IAgoraRTCRemoteUser, mediaType: "audio" | "video") => {
          await client.subscribe(user, mediaType);
          if (mediaType === "audio") {
            user.audioTrack?.play();
            // Mark as speaking when audio track is active.
            remoteMap.set(user.uid, { uid: user.uid, isSpeaking: true });
            syncRemotes();
          }
        }
      );

      client.on("user-unpublished", (user: IAgoraRTCRemoteUser) => {
        const p = remoteMap.get(user.uid);
        if (p) { remoteMap.set(user.uid, { ...p, isSpeaking: false }); syncRemotes(); }
      });

      // Token — null is valid when the Agora project has no certificate.
      const { token, uid } = await fetchAgoraToken(channel);
      await client.join(APP_ID, channel, token as string | null, uid);

      const micTrack = await AgoraRTC.createMicrophoneAudioTrack({
        encoderConfig: "music_standard",
      });
      micRef.current = micTrack;
      await client.publish([micTrack]);

      setLocalUid(uid);
      setLocalMediaTrack(micTrack.getMediaStreamTrack());
      setStatus("connected");
      startVolumePolling();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[AgoraCall] join failed:", msg);
      setErrorMsg(msg);
      setStatus("error");
    }
  }, [status, getSdk, startVolumePolling]);

  // ── leave ─────────────────────────────────────────────────────────────────

  const leave = useCallback(async () => {
    stopVolumePolling();
    try {
      micRef.current?.stop();
      micRef.current?.close();
      micRef.current = null;
      await clientRef.current?.leave();
      clientRef.current = null;
    } catch { /* best-effort */ }
    setLocalMediaTrack(null);
    setRemoteParticipants([]);
    setLocalUid(null);
    setIsMuted(false);
    setErrorMsg(null);
    setStatus("disconnected");
  }, [stopVolumePolling]);

  // ── toggleMute ────────────────────────────────────────────────────────────

  const toggleMute = useCallback(() => {
    const track = micRef.current;
    if (!track) return;
    const next = !isMuted;
    track.setVolume(next ? 0 : 100);
    setIsMuted(next);
  }, [isMuted]);

  // ── cleanup ───────────────────────────────────────────────────────────────

  useEffect(() => {
    return () => {
      stopVolumePolling();
      micRef.current?.stop();
      micRef.current?.close();
      clientRef.current?.leave().catch(() => {});
    };
  }, [stopVolumePolling]);

  return {
    status, errorMsg, isMuted, localUid, localVolume,
    remoteParticipants, join, leave, toggleMute, localMediaTrack,
  };
}
