"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  IAgoraRTCClient, IMicrophoneAudioTrack, ILocalAudioTrack,
  IAgoraRTC, IAgoraRTCRemoteUser,
} from "agora-rtc-sdk-ng";
import { fetchAgoraToken } from "../lib/agoraTokenClient";

export type CallStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";

export interface RemoteParticipant { uid: number | string; isSpeaking: boolean; }

export interface AgoraCallState {
  status: CallStatus;
  errorMsg: string | null;
  isMuted: boolean;
  speakerMode: boolean;
  localUid: number | null;
  localVolume: number;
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

  const clientRef      = useRef<IAgoraRTCClient | null>(null);
  const micRef         = useRef<IMicrophoneAudioTrack | null>(null);
  const customTrackRef = useRef<ILocalAudioTrack | null>(null);
  const sdkRef         = useRef<IAgoraRTC | null>(null);
  const volTimerRef    = useRef<ReturnType<typeof setInterval> | null>(null);
  // Store remote audio elements so we can switch their sink
  const remoteAudioEls = useRef<Map<string | number, HTMLAudioElement>>(new Map());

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

  /** Set sink ID on all tracked remote audio elements */
  const applyOutputDevice = useCallback(async (speaker: boolean) => {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
    let sinkId: string | null = null;

    if (speaker) {
      // Speaker mode → default output (empty string). On iOS with a
      // WebRTC session this explicitly routes to the loudspeaker.
      sinkId = "";
    } else {
      // Earpiece mode → find the receiver/earpiece device
      const earpiece = devices.find(d =>
        d.kind === "audiooutput" &&
        /receiver|earpiece|handset|commun/i.test(d.label)
      );
      sinkId = earpiece?.deviceId ?? null; // null = leave natural routing
    }

    for (const el of remoteAudioEls.current.values()) {
      const fn = (el as HTMLAudioElement & { setSinkId?: (id: string, info?: unknown) => Promise<void> }).setSinkId;
      if (typeof fn === "function") {
        // Only call setSinkId when we have an explicit target.
        // When sinkId is null we skip the call, letting the system use
        // its natural audio route (earpiece on iOS with WebRTC).
        if (sinkId !== null) {
          await fn.call(el, sinkId).catch(() => {});
        }
      }
    }
  }, []);

  /** Play remote audio track via a managed <audio> element for sink control */
  const playRemoteTrack = useCallback(async (user: IAgoraRTCRemoteUser) => {
    if (!user.audioTrack) return;

    // Remove old element if any
    const old = remoteAudioEls.current.get(user.uid);
    if (old) { old.pause(); old.remove(); }

    // Create a managed audio element
    const el = document.createElement("audio");
    el.autoplay = true;
    el.style.display = "none";
    document.body.appendChild(el);
    remoteAudioEls.current.set(user.uid, el);

    // Use Agora's getMediaStream to connect to our element
    const stream = user.audioTrack.getMediaStreamTrack
      ? new MediaStream([user.audioTrack.getMediaStreamTrack()])
      : null;

    if (stream) {
      el.srcObject = stream;
      el.play().catch(() => {});
    } else {
      user.audioTrack.play();
    }

    // IMPORTANT: Do NOT call applyOutputDevice here.
    // Let the audio play through the system's natural route (earpiece on iOS
    // when a WebRTC session is active, speaker on desktop). Calling
    // setSinkId("") on initial playback overrides the natural earpiece routing
    // on iOS. The user can toggle via the speaker button later.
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

      const client = AgoraRTC.createClient({
        mode: "rtc", codec: "vp8",
        audioScenario: "game_streaming" as "game_streaming",
      } as Parameters<IAgoraRTC["createClient"]>[0]);
      clientRef.current = client;

      const remoteMap = new Map<string | number, RemoteParticipant>();
      const syncRemotes = () => setRemoteParticipants(Array.from(remoteMap.values()));

      client.on("user-joined",  (u: IAgoraRTCRemoteUser) => { remoteMap.set(u.uid, { uid: u.uid, isSpeaking: false }); syncRemotes(); });
      client.on("user-left",    (u: IAgoraRTCRemoteUser) => {
        const el = remoteAudioEls.current.get(u.uid);
        if (el) { el.pause(); el.remove(); remoteAudioEls.current.delete(u.uid); }
        remoteMap.delete(u.uid);
        syncRemotes();
      });
      client.on("user-published", async (u: IAgoraRTCRemoteUser, mediaType: "audio" | "video") => {
        await client.subscribe(u, mediaType);
        if (mediaType === "audio") {
          await playRemoteTrack(u);
          remoteMap.set(u.uid, { uid: u.uid, isSpeaking: true });
          syncRemotes();
        }
      });
      client.on("user-unpublished", (u: IAgoraRTCRemoteUser) => {
        const p = remoteMap.get(u.uid);
        if (p) { remoteMap.set(u.uid, { ...p, isSpeaking: false }); syncRemotes(); }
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
    try {
      customTrackRef.current?.stop(); customTrackRef.current?.close(); customTrackRef.current = null;
      micRef.current?.stop(); micRef.current?.close(); micRef.current = null;
      await clientRef.current?.leave(); clientRef.current = null;
    } catch {}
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
    await (customTrackRef.current ?? micRef.current)?.setEnabled(!next).catch(() => {});
    setIsMuted(next);
  }, [isMuted]);

  // ── toggleSpeaker ─────────────────────────────────────────────────────────
  const toggleSpeaker = useCallback(async () => {
    const next = !speakerMode;
    setSpeakerMode(next);
    await applyOutputDevice(next);
  }, [speakerMode, applyOutputDevice]);

  useEffect(() => {
    return () => {
      stopVolumePolling();
      for (const el of remoteAudioEls.current.values()) { el.pause(); el.remove(); }
      customTrackRef.current?.stop(); customTrackRef.current?.close();
      micRef.current?.stop(); micRef.current?.close();
      clientRef.current?.leave().catch(() => {});
    };
  }, [stopVolumePolling]);

  return {
    status, errorMsg, isMuted, speakerMode, localUid, localVolume,
    remoteParticipants, join, leave, toggleMute, toggleSpeaker, localMediaTrack,
  };
}
