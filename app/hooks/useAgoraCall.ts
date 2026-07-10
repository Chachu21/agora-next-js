/**
 * useAgoraCall.ts — Real-time voice call hook
 *
 * Configurable Web Audio API integration:
 * - Can accept a `processAudioTrack` callback to filter the local microphone stream
 *   before it is published to Agora.
 * - Standard native browser audio player used for remote users to guarantee
 *   universal mobile device/tablet compatibility (fixes Safari/Chrome autoplay blocks).
 * - Implements strict echo cancellation and noise suppression.
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  IAgoraRTCClient,
  IMicrophoneAudioTrack,
  ILocalAudioTrack,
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
  localVolume: number;
  remoteParticipants: RemoteParticipant[];
  join: (channel: string) => Promise<void>;
  leave: () => Promise<void>;
  toggleMute: () => void;
  localMediaTrack: MediaStreamTrack | null;
}

export interface AgoraCallConfig {
  /** Optional callback to route the local mic track through the Web Audio graph before publishing */
  processAudioTrack?: (track: MediaStreamTrack | null) => MediaStreamTrack | null;
}

export function useAgoraCall(config?: AgoraCallConfig): AgoraCallState {
  const [status, setStatus]       = useState<CallStatus>("idle");
  const [errorMsg, setErrorMsg]   = useState<string | null>(null);
  const [isMuted, setIsMuted]     = useState(false);
  const [localUid, setLocalUid]   = useState<number | null>(null);
  const [localVolume, setLocalVolume] = useState(0);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [localMediaTrack, setLocalMediaTrack] = useState<MediaStreamTrack | null>(null);

  const clientRef      = useRef<IAgoraRTCClient | null>(null);
  const micRef         = useRef<IMicrophoneAudioTrack | null>(null);
  const customTrackRef = useRef<ILocalAudioTrack | null>(null);
  const sdkRef         = useRef<IAgoraRTC | null>(null);
  const volTimerRef    = useRef<ReturnType<typeof setInterval> | null>(null);

  const getSdk = useCallback(async (): Promise<IAgoraRTC> => {
    if (!sdkRef.current) {
      const mod = await import("agora-rtc-sdk-ng");
      sdkRef.current = mod.default as IAgoraRTC;
    }
    return sdkRef.current;
  }, []);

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
      const APP_ID = process.env.NEXT_PUBLIC_AGORA_APP_ID ?? "";
      if (!APP_ID) {
        throw new Error("NEXT_PUBLIC_AGORA_APP_ID is not set in .env");
      }

      const client = AgoraRTC.createClient({
        mode: "rtc",
        codec: "vp8",
        audioScenario: "game_streaming" as "game_streaming",
      } as Parameters<IAgoraRTC["createClient"]>[0]);

      clientRef.current = client;

      const remoteMap = new Map<string | number, RemoteParticipant>();
      const syncRemotes = () => setRemoteParticipants(Array.from(remoteMap.values()));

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
          if (mediaType === "audio" && user.audioTrack) {
            // Natively play remote tracks — Agora handles autoplay compatibility on all devices
            user.audioTrack.play();
            remoteMap.set(user.uid, { uid: user.uid, isSpeaking: true });
            syncRemotes();
          }
        }
      );

      client.on("user-unpublished", (user: IAgoraRTCRemoteUser) => {
        const p = remoteMap.get(user.uid);
        if (p) { remoteMap.set(user.uid, { ...p, isSpeaking: false }); syncRemotes(); }
      });

      const { token, uid } = await fetchAgoraToken(channel);
      await client.join(APP_ID, channel, token as string | null, uid);

      const micTrack = await AgoraRTC.createMicrophoneAudioTrack({
        encoderConfig: "music_standard",
        AEC: true,
        ANS: true,
        AGC: true,
      });
      micRef.current = micTrack;

      const rawTrack = micTrack.getMediaStreamTrack();
      setLocalMediaTrack(rawTrack);

      let trackToPublish: ILocalAudioTrack = micTrack;

      // Route the local microphone through the Web Audio engine if processor is configured
      if (config?.processAudioTrack) {
        const processed = config.processAudioTrack(rawTrack);
        if (processed) {
          const customTrack = AgoraRTC.createCustomAudioTrack({
            mediaStreamTrack: processed,
          });
          customTrackRef.current = customTrack;
          trackToPublish = customTrack;
        }
      }

      await client.publish([trackToPublish]);

      setLocalUid(uid);
      setStatus("connected");
      startVolumePolling();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[AgoraCall] join failed:", msg);
      setErrorMsg(msg);
      setStatus("error");
    }
  }, [status, getSdk, startVolumePolling, config]);

  // ── leave ─────────────────────────────────────────────────────────────────
  const leave = useCallback(async () => {
    stopVolumePolling();
    try {
      if (customTrackRef.current) {
        customTrackRef.current.stop();
        customTrackRef.current.close();
        customTrackRef.current = null;
      }
      if (micRef.current) {
        micRef.current.stop();
        micRef.current.close();
        micRef.current = null;
      }
      await clientRef.current?.leave();
      clientRef.current = null;
    } catch { /* no-op */ }
    setLocalMediaTrack(null);
    setRemoteParticipants([]);
    setLocalUid(null);
    setIsMuted(false);
    setErrorMsg(null);
    setStatus("disconnected");
  }, [stopVolumePolling]);

  // ── toggleMute ────────────────────────────────────────────────────────────
  const toggleMute = useCallback(async () => {
    const next = !isMuted;
    try {
      if (customTrackRef.current) {
        await customTrackRef.current.setEnabled(!next);
      } else if (micRef.current) {
        await micRef.current.setEnabled(!next);
      }
      setIsMuted(next);
    } catch (err) {
      console.error("[AgoraCall] mute failed:", err);
    }
  }, [isMuted]);

  useEffect(() => {
    return () => {
      stopVolumePolling();
      customTrackRef.current?.stop();
      customTrackRef.current?.close();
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
