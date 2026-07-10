"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  IAgoraRTCClient, IMicrophoneAudioTrack, ILocalAudioTrack,
  IAgoraRTC, IAgoraRTCRemoteUser,
} from "agora-rtc-sdk-ng";
import { fetchAgoraToken } from "../lib/agoraTokenClient";

export type CallStatus = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

export interface RemoteParticipant { uid: number | string; isSpeaking: boolean; }

export interface AgoraCallState {
  status: CallStatus;
  errorMsg: string | null;
  isMuted: boolean;
  speakerMode: boolean;
  localUid: number | null;
  localVolume: number;
  networkQuality: number; // 0–6 Agora scale (0=unknown, 1=excellent, 6=disconnected)
  remoteParticipants: RemoteParticipant[];
  join: (channel: string) => Promise<void>;
  leave: () => Promise<void>;
  toggleMute: () => void;
  toggleSpeaker: () => Promise<void>;
  localMediaTrack: MediaStreamTrack | null;
}

export interface AgoraCallConfig {
  isMobile?: boolean;
  processAudioTrack?: (track: MediaStreamTrack | null) => MediaStreamTrack | null;
}

export function useAgoraCall(config?: AgoraCallConfig): AgoraCallState {
  const [status, setStatus]     = useState<CallStatus>("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isMuted, setIsMuted]   = useState(false);
  // Default: earpiece on mobile (false), speaker on desktop (true)
  const [speakerMode, setSpeakerMode] = useState(!config?.isMobile);
  const [localUid, setLocalUid] = useState<number | null>(null);
  const [localVolume, setLocalVolume] = useState(0);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [localMediaTrack, setLocalMediaTrack] = useState<MediaStreamTrack | null>(null);
  const [networkQuality, setNetworkQuality] = useState(0); // 0–6 Agora scale

  const clientRef      = useRef<IAgoraRTCClient | null>(null);
  const channelRef     = useRef<string | null>(null);
  const micRef         = useRef<IMicrophoneAudioTrack | null>(null);
  const customTrackRef = useRef<ILocalAudioTrack | null>(null);
  const sdkRef         = useRef<IAgoraRTC | null>(null);
  const volTimerRef    = useRef<ReturnType<typeof setInterval> | null>(null);
  // Store remote audio elements so we can switch their sink
  const remoteAudioEls = useRef<Map<string | number, HTMLAudioElement>>(new Map());
  // Tracks how each remote user's audio is being played back
  const remoteAudioModeRef = useRef<Map<string | number, "native" | "custom">>(new Map());
  // Keep references to remote user objects so we can restart native playback
  const remoteUsersRef = useRef<Map<string | number, IAgoraRTCRemoteUser>>(new Map());

  const getSdk = useCallback(async (): Promise<IAgoraRTC> => {
    if (!sdkRef.current) {
      const mod = await import("agora-rtc-sdk-ng");
      sdkRef.current = mod.default as IAgoraRTC;
    }
    return sdkRef.current;
  }, []);

  const startVolumePolling = useCallback(() => {
    volTimerRef.current = setInterval(() => {
      setLocalVolume(Math.round((micRef.current?.getVolumeLevel() ?? 0) * 100));
    }, 50);
  }, []);

  const stopVolumePolling = useCallback(() => {
    if (volTimerRef.current) { clearInterval(volTimerRef.current); volTimerRef.current = null; }
    setLocalVolume(0);
  }, []);

  /** Play remote audio using Agora's native routing (earpiece on iOS). */
  const playRemoteTrack = useCallback(async (user: IAgoraRTCRemoteUser) => {
    if (!user.audioTrack) return;

    // Clean up any previous custom element for this user
    const old = remoteAudioEls.current.get(user.uid);
    if (old) { old.pause(); old.remove(); remoteAudioEls.current.delete(user.uid); }

    // Start playback through the Agora SDK — this routes audio through the
    // WebRTC audio session, which on iOS goes to the earpiece (like a phone
    // call). Custom <audio> elements with a MediaStream always route to the
    // speaker on iOS, so we only fall back to them when the user explicitly
    // toggles to speaker mode.
    user.audioTrack.play();
    remoteAudioModeRef.current.set(user.uid, "native");
  }, []);

  // ── join ──────────────────────────────────────────────────────────────────
  const join = useCallback(async (channel: string) => {
    if (status === "connecting" || status === "connected") return;
    setErrorMsg(null);
    setStatus("connecting");

    try {
      const AgoraRTC = await getSdk();
      const APP_ID = process.env.NEXT_PUBLIC_AGORA_APP_ID ?? "";
      if (!APP_ID) throw new Error("NEXT_PUBLIC_AGORA_APP_ID is not set in .env");

      channelRef.current = channel;

      const client = AgoraRTC.createClient({
        mode: "rtc", codec: "vp8",
        audioScenario: "game_streaming" as "game_streaming",
      } as Parameters<IAgoraRTC["createClient"]>[0]);
      clientRef.current = client;

      const remoteMap = new Map<string | number, RemoteParticipant>();
      const syncRemotes = () => setRemoteParticipants(Array.from(remoteMap.values()));

      client.on("user-joined",  (u: IAgoraRTCRemoteUser) => {
        remoteUsersRef.current.set(u.uid, u);
        remoteMap.set(u.uid, { uid: u.uid, isSpeaking: false });
        syncRemotes();
      });
      client.on("user-left",    (u: IAgoraRTCRemoteUser, reason?: string) => {
        const el = remoteAudioEls.current.get(u.uid);
        if (el) { el.pause(); el.remove(); remoteAudioEls.current.delete(u.uid); }
        remoteAudioModeRef.current.delete(u.uid);
        remoteUsersRef.current.delete(u.uid);
        remoteMap.delete(u.uid);
        syncRemotes();
        if (reason === "ServerTimeOut") {
          console.warn("[AgoraCall] Partner timed out, uid:", u.uid);
        }
      });
      client.on("user-published", async (u: IAgoraRTCRemoteUser, mediaType: "audio" | "video") => {
        await client.subscribe(u, mediaType);
        if (mediaType === "audio") {
          remoteUsersRef.current.set(u.uid, u);
          await playRemoteTrack(u);
          remoteMap.set(u.uid, { uid: u.uid, isSpeaking: true });
          syncRemotes();
        }
      });
      client.on("user-unpublished", (u: IAgoraRTCRemoteUser) => {
        const p = remoteMap.get(u.uid);
        if (p) { remoteMap.set(u.uid, { ...p, isSpeaking: false }); syncRemotes(); }
      });

      // ── New event handlers ────────────────────────────────────────────────

      client.on("connection-state-change", (curState, prevState) => {
        if (curState === "RECONNECTING") setStatus("reconnecting");
        if (curState === "CONNECTED" && prevState === "RECONNECTING") setStatus("connected");
        if (curState === "DISCONNECTED" && prevState !== "CONNECTING") {
          setStatus("disconnected");
          setRemoteParticipants([]);
        }
      });

      client.on("network-quality", (stats) => {
        setNetworkQuality(Math.max(stats.uplinkNetworkQuality, stats.downlinkNetworkQuality));
      });

      client.on("token-privilege-will-expire", async () => {
        try {
          const ch = channelRef.current;
          if (!ch || !client.uid) return;
          const { token } = await fetchAgoraToken(ch);
          await client.renewToken(token);
        } catch (err) {
          console.error("[AgoraCall] Token renewal failed:", err);
        }
      });

      client.on("exception", (event) => {
        console.warn("[AgoraCall] SDK exception:", event);
      });

      const { token, uid } = await fetchAgoraToken(channel);
      await client.join(APP_ID, channel, token as string | null, uid);

      const micTrack = await AgoraRTC.createMicrophoneAudioTrack({
        encoderConfig: "music_standard", AEC: true, ANS: true, AGC: true,
      });
      micRef.current = micTrack;
      setLocalMediaTrack(micTrack.getMediaStreamTrack());

      let trackToPublish: ILocalAudioTrack = micTrack;
      if (config?.processAudioTrack) {
        const processed = config.processAudioTrack(micTrack.getMediaStreamTrack());
        if (processed) {
          const custom = AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: processed });
          customTrackRef.current = custom;
          trackToPublish = custom;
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
  }, [status, getSdk, startVolumePolling, config, speakerMode, playRemoteTrack]);

  // ── leave ─────────────────────────────────────────────────────────────────
  const leave = useCallback(async () => {
    stopVolumePolling();
    // Clean up all remote audio elements
    for (const el of remoteAudioEls.current.values()) { el.pause(); el.remove(); }
    remoteAudioEls.current.clear();
    remoteAudioModeRef.current.clear();
    remoteUsersRef.current.clear();
    try {
      customTrackRef.current?.stop(); customTrackRef.current?.close(); customTrackRef.current = null;
      micRef.current?.stop(); micRef.current?.close(); micRef.current = null;
      await clientRef.current?.leave(); clientRef.current = null;
    } catch {}
    setLocalMediaTrack(null);
    setRemoteParticipants([]);
    setLocalUid(null);
    setIsMuted(false);
    setNetworkQuality(0);
    setErrorMsg(null);
    channelRef.current = null;
    setStatus("disconnected");
  }, [stopVolumePolling]);

  // ── toggleMute ────────────────────────────────────────────────────────────
  const toggleMute = useCallback(async () => {
    const next = !isMuted;
    await (customTrackRef.current ?? micRef.current)?.setEnabled(!next).catch(() => {});
    setIsMuted(next);
  }, [isMuted]);

  // ── toggleSpeaker ─────────────────────────────────────────────────────────
  const toggleSpeaker = useCallback(async () => {
    const next = !speakerMode;
    setSpeakerMode(next);

    // Hybrid approach: switch every remote user's playback between
    // "native" (Agora SDK → earpiece on iOS) and "custom" (<audio> element
    // with setSinkId → speaker).
    for (const [uid, user] of remoteUsersRef.current.entries()) {
      const mode = remoteAudioModeRef.current.get(uid);
      const track = user.audioTrack;

      if (next) {
        // ── Switching to SPEAKER ──────────────────────────────────────────
        if (mode === "native" && track) {
          track.stop();                        // stop native playback

          const el = document.createElement("audio");
          el.autoplay = true;
          el.style.display = "none";
          document.body.appendChild(el);

          const stream = track.getMediaStreamTrack
            ? new MediaStream([track.getMediaStreamTrack()])
            : null;

          if (stream) {
            el.srcObject = stream;
            await el.play().catch(() => {});
          }

          remoteAudioEls.current.set(uid, el);
          remoteAudioModeRef.current.set(uid, "custom");
        }

        // Route custom elements to the speaker (default device)
        const el = remoteAudioEls.current.get(uid);
        if (el && typeof (el as HTMLAudioElement & { setSinkId?: unknown }).setSinkId === "function") {
          await (el as HTMLAudioElement & { setSinkId: (id: string) => Promise<void> })
            .setSinkId("").catch(() => {});
        }
      } else {
        // ── Switching to EARPIECE ─────────────────────────────────────────
        if (mode === "custom") {
          const el = remoteAudioEls.current.get(uid);
          if (el) { el.pause(); el.remove(); remoteAudioEls.current.delete(uid); }

          if (track) {
            track.play();                       // resume native → earpiece
          }
          remoteAudioModeRef.current.set(uid, "native");
        }
      }
    }
  }, [speakerMode]);

  useEffect(() => {
    return () => {
      stopVolumePolling();
      for (const el of remoteAudioEls.current.values()) { el.pause(); el.remove(); }
      remoteAudioEls.current.clear();
      remoteAudioModeRef.current.clear();
      remoteUsersRef.current.clear();
      customTrackRef.current?.stop(); customTrackRef.current?.close();
      micRef.current?.stop(); micRef.current?.close();
      clientRef.current?.leave().catch(() => {});
    };
  }, [stopVolumePolling]);

  return {
    status, errorMsg, isMuted, speakerMode, localUid, localVolume,
    networkQuality,
    remoteParticipants, join, leave, toggleMute, toggleSpeaker, localMediaTrack,
  };
}
