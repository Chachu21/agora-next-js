"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgoraCall } from "../hooks/useAgoraCall";
import { useSolarEngine, type SolarStage } from "../hooks/useSolarEngine";

// ── Language data ─────────────────────────────────────────────────────────────
const LANGUAGES: Record<string, string> = {
  EN: "English", ES: "Español", JA: "日本語",
  FR: "Français", DE: "Deutsch", PT: "Português", ZH: "中文", KO: "한국어",
};

function parseLangPair(pair: string): [string, string] {
  const [a, b] = pair.split("-");
  return [a?.toUpperCase() || "EN", b?.toUpperCase() || "ES"];
}

// ── Stage config ──────────────────────────────────────────────────────────────
const STAGES: Record<SolarStage, { label: string; icon: string; color: string; desc: string }> = {
  dawn:   { label: "Dawn",   icon: "🌅", color: "#f97316", desc: "Sub-bass sine wave 80–120 Hz · −40 dB" },
  noon:   { label: "Noon",   icon: "☀️", color: "#facc15", desc: "Absolute silence · zero audio threads" },
  dusk:   { label: "Dusk",   icon: "🌇", color: "#a855f7", desc: "One-shot 150 Hz · 3-second breathe envelope" },
  sunset: { label: "Sunset", icon: "🌃", color: "#06b6d4", desc: "HPF at 5 kHz · brightness modulation only" },
};

function formatTime(s: number) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

function lerpColor(t: number): string {
  const stops = [
    { t: 0.0, r: 0xf9, g: 0x73, b: 0x16 }, // dawn  orange
    { t: 0.5, r: 0xfa, g: 0xcc, b: 0x15 }, // noon  yellow
    { t: 0.7, r: 0xa8, g: 0x55, b: 0xf7 }, // dusk  purple
    { t: 1.0, r: 0x06, g: 0xb6, b: 0xd4 }, // sunset cyan
  ];
  const p = Math.max(0, Math.min(1, t));
  let i = 0;
  while (i < stops.length - 2 && stops[i + 1].t < p) i++;
  const a = stops[i], b = stops[i + 1];
  const k = b.t === a.t ? 0 : (p - a.t) / (b.t - a.t);
  const r = Math.round(a.r + (b.r - a.r) * k);
  const g = Math.round(a.g + (b.g - a.g) * k);
  const bl = Math.round(a.b + (b.b - a.b) * k);
  return `rgb(${r},${g},${bl})`;
}

// ── Props ─────────────────────────────────────────────────────────────────────
interface Props {
  languagePair?: string;
  city?: string;
  channel?: string;
  isMobile?: boolean;
}

export default function SolarSessionCall({
  languagePair = "EN-ES",
  city = "Tokyo",
  channel: defaultChannel = "solar-session",
  isMobile = false,
}: Props) {
  const solar = useSolarEngine();
  const agora = useAgoraCall({
    isMobile,
    processAudioTrack: solar.processMicTrack,
  });

  const [channel, setChannel] = useState(defaultChannel);
  const [langs] = useState(() => parseLangPair(languagePair));
  const [langIdx, setLangIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const engineStarted = useRef(false);

  const activeLang = LANGUAGES[langs[langIdx]] ?? langs[langIdx];
  const stage = STAGES[solar.stage];

  // Prefill room name from URL query parameter ?room=XYZ
  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const r = params.get("room");
      if (r) {
        setChannel(r.toLowerCase().trim());
      }
    }
  }, []);

  const generateRandomRoom = useCallback(() => {
    const num = Math.floor(1000 + Math.random() * 9000);
    setChannel(`solar-${num}`);
  }, []);

  const getInviteUrl = useCallback(() => {
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("room", channel);
      return url.toString();
    }
    return "";
  }, [channel]);

  const copyInviteLink = useCallback(() => {
    const url = getInviteUrl();
    if (url && typeof navigator !== "undefined") {
      navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [getInviteUrl]);

  // Start the solar engine once connected
  useEffect(() => {
    if (agora.status === "connected" && !engineStarted.current) {
      engineStarted.current = true;
      solar.start();
    }
  }, [agora.status, solar]);

  const handleJoin = useCallback(async () => {
    if (!channel.trim()) return;
    await agora.join(channel.trim().toLowerCase().replace(/\s+/g, "-"));
  }, [agora, channel]);

  const handleLeave = useCallback(async () => {
    solar.stop();
    engineStarted.current = false;
    await agora.leave();
  }, [solar, agora]);

  // Speaker toggle — visible on all devices
  const showSpeakerToggle = true;

  // Auto-leave when call duration reaches 5 minutes (300 seconds)
  useEffect(() => {
    if (agora.status === "connected" && solar.elapsed >= solar.totalDuration) {
      handleLeave();
    }
  }, [agora.status, solar.elapsed, solar.totalDuration, handleLeave]);

  // Night mode body override
  useEffect(() => {
    document.documentElement.style.background = solar.nightMode ? "#000" : "";
    return () => { document.documentElement.style.background = ""; };
  }, [solar.nightMode]);

  // ── Night Mode Screen ────────────────────────────────────────────────────
  if (solar.nightMode) {
    return (
      <div className="fixed inset-0 bg-black flex flex-col items-center justify-center z-50 gap-6">
        <p className="text-white/30 text-xs tracking-[0.4em] uppercase">Night Switch · Active · {stage.label}</p>
        <h1 className="text-white font-bold tracking-tighter" style={{ fontSize: "clamp(4rem,15vw,10rem)" }}>
          {activeLang}
        </h1>
        <p className="text-white/40 text-lg tracking-widest uppercase">{city}</p>
        <div className="flex gap-3 mt-10">
          <Btn id="nm-mute" onClick={agora.toggleMute} variant={agora.isMuted ? "warn" : "ghost"} title={agora.isMuted ? "Unmute" : "Mute"}><MicIcon muted={agora.isMuted} /></Btn>
          <Btn id="nm-sun" onClick={solar.toggleNightMode} variant="ghost" title="Exit night"><SunIcon /></Btn>
          <Btn id="nm-end" onClick={handleLeave} variant="danger" title="End call"><PhoneOffIcon /></Btn>
        </div>
      </div>
    );
  }

  // ── Lobby ────────────────────────────────────────────────────────────────
  if (agora.status === "idle" || agora.status === "disconnected" || agora.status === "error") {
    return (
      <div className="min-h-screen bg-[#080810] flex items-center justify-center p-6 relative overflow-hidden">
        {/* Background glow */}
        <div className="absolute inset-0 pointer-events-none"
          style={{ background: "radial-gradient(ellipse 70% 60% at 50% 40%, #f9731612, transparent)" }} />

        <div className="relative z-10 w-full max-w-sm flex flex-col gap-8">
          {/* Title */}
          <div className="text-center">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-white/40 text-xs tracking-widest uppercase mb-6">
              <span className="w-1.5 h-1.5 rounded-full bg-orange-500 animate-pulse" />
              Solar Session
            </div>
            <h1 className="text-white text-4xl font-bold tracking-tight">Voice Exchange</h1>
            <p className="text-white/40 text-sm mt-2">{city} · {languagePair}</p>
          </div>

          {/* Stage preview pills */}
          <div className="grid grid-cols-4 gap-2">
            {(Object.entries(STAGES) as [SolarStage, typeof STAGES.dawn][]).map(([key, s]) => (
              <div key={key} className="flex flex-col items-center gap-1.5 p-2 rounded-xl bg-white/3 border border-white/6">
                <span className="text-lg">{s.icon}</span>
                <span className="text-white/40 text-[10px] uppercase tracking-wide">{s.label}</span>
              </div>
            ))}
          </div>

          {/* Channel input */}
          <div className="flex flex-col gap-2">
            <label htmlFor="channel-input" className="text-white/50 text-xs tracking-widest uppercase px-1">Room Name</label>
            <div className="flex gap-2">
              <input
                id="channel-input"
                type="text"
                value={channel}
                onChange={e => setChannel(e.target.value)}
                onKeyDown={e => e.key === "Enter" && handleJoin()}
                placeholder="my-room"
                className="flex-1 bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder:text-white/20 text-sm outline-none focus:border-orange-500/50 transition-colors"
              />
              <button
                type="button"
                onClick={generateRandomRoom}
                className="px-3 bg-white/5 border border-white/10 rounded-xl text-white/60 hover:text-white hover:bg-white/10 text-xs font-mono transition-colors"
                title="Generate random room ID"
              >
                Random
              </button>
            </div>
            {channel.trim() && (
              <button
                type="button"
                onClick={copyInviteLink}
                className="text-left text-orange-500/80 hover:text-orange-400 text-xs mt-1 transition-colors flex items-center gap-1.5"
              >
                <span>📎 {copied ? "Invite Link Copied!" : "Copy Invite Link"}</span>
              </button>
            )}
          </div>

          {/* Device / Echo warning tip */}
          <div className="rounded-xl bg-blue-500/5 border border-blue-500/10 p-3 text-white/40 text-xs flex flex-col gap-1.5 leading-relaxed">
            <span className="text-white/60 font-semibold uppercase tracking-wider text-[10px]">💡 Multi-Device Test Tip</span>
            <span>
              Open the invite link on another device. For the best echo-free experience when devices are in the same room, please use **headphones** or mute the speaker on one of the devices.
            </span>
          </div>

          {/* Error */}
          {agora.errorMsg && (
            <div className="rounded-xl bg-red-500/10 border border-red-500/20 p-4 text-red-400 text-xs font-mono leading-relaxed">
              {agora.errorMsg.includes("invalid vendor key")
                ? "⚠ Invalid Agora App ID — verify NEXT_PUBLIC_AGORA_APP_ID in .env then restart the dev server."
                : agora.errorMsg}
            </div>
          )}

          {/* Join button */}
          <button
            id="join-btn"
            onClick={handleJoin}
            disabled={!channel.trim()}
            className="w-full h-14 rounded-2xl bg-orange-500 hover:bg-orange-400 disabled:opacity-30 disabled:cursor-not-allowed text-white font-semibold text-base transition-all active:scale-95 shadow-lg shadow-orange-500/20"
          >
            Join Room
          </button>
        </div>
      </div>
    );
  }

  // ── In-Call ──────────────────────────────────────────────────────────────
  const allParticipants = [
    { uid: agora.localUid ?? 0, label: "You", volume: agora.localVolume, isMuted: agora.isMuted, isLocal: true },
    ...agora.remoteParticipants.map(r => ({ uid: r.uid, label: `User ${String(r.uid).slice(-4)}`, volume: r.isSpeaking ? 60 : 0, isMuted: false, isLocal: false })),
  ];

  return (
    <div className="min-h-screen bg-[#080810] flex flex-col items-center justify-center p-6 relative overflow-hidden">
      {/* Ambient glow — smoothly transitions across the 5 min session */}
      <div className="absolute inset-0 pointer-events-none"
        style={{ background: `radial-gradient(ellipse 80% 60% at 50% 40%, ${lerpColor(solar.elapsed / solar.totalDuration)}14, transparent 70%)` }} />

      <div className="relative z-10 w-full max-w-md flex flex-col gap-6">

        {/* Header */}
        <div className="text-center">
          <button id="lang-btn" onClick={() => setLangIdx(i => (i + 1) % langs.length)}
            className="group text-5xl font-bold tracking-tight transition-colors duration-500 cursor-pointer select-none"
            style={{ color: stage.color }}>
            {activeLang}
          </button>
          <p className="text-white/40 text-xs mt-1 tracking-widest uppercase">tap to swap · {city} · #{channel}</p>
        </div>

        {/* Stage pipeline */}
        <div className="flex items-center">
          {(["dawn","noon","dusk","sunset"] as SolarStage[]).map((s, i, arr) => {
            const m = STAGES[s];
            const isActive = s === solar.stage;
            const isPast = arr.indexOf(solar.stage) > i;
            return (
              <div key={s} className="flex items-center flex-1">
                <div className="flex flex-col items-center flex-1 gap-1">
                  <div className="w-3 h-3 rounded-full transition-all duration-700"
                    style={{ background: isActive ? m.color : isPast ? m.color + "55" : "#ffffff15",
                      boxShadow: isActive ? `0 0 14px ${m.color}` : "none",
                      transform: isActive ? "scale(1.5)" : "scale(1)" }} />
                  <span className="text-[9px] transition-colors duration-500"
                    style={{ color: isActive ? m.color : "#ffffff25" }}>{m.icon}</span>
                </div>
                {i < arr.length - 1 && (
                  <div className="h-px flex-1 mx-0.5 transition-all duration-700"
                    style={{ background: isPast ? `${m.color}50` : "#ffffff10" }} />
                )}
              </div>
            );
          })}
        </div>

        {/* Stage info card */}
        <div className="rounded-2xl border border-white/6 bg-white/3 p-4 text-center transition-all duration-700"
          style={{ boxShadow: `0 0 40px -12px ${stage.color}50` }}>
          <span className="text-2xl">{stage.icon}</span>
          <p className="text-white font-semibold mt-1">{stage.label}</p>
          <p className="text-white/35 text-xs font-mono mt-0.5">{stage.desc}</p>
        </div>

        {/* Participants */}
        <div className={`grid gap-3 ${allParticipants.length === 1 ? "grid-cols-1" : "grid-cols-2"}`}>
          {allParticipants.map(p => (
            <ParticipantCard key={String(p.uid)} {...p} stageColor={stage.color} />
          ))}
        </div>

        {/* Intensity envelope + progress */}
        <div className="flex flex-col gap-2">
          {/* Time + Intensity badge */}
          <div className="flex justify-between items-center text-[10px] font-mono text-white/30">
            <span>{formatTime(solar.elapsed)}</span>
            <IntensityBadge intensity={solar.intensity} />
            <span>{formatTime(solar.totalDuration)}</span>
          </div>

          {/* Sine‑wave envelope graph */}
          <WaveformGraph
            elapsed={solar.elapsed}
            totalDuration={solar.totalDuration}
          />

          {/* Level meter (progress bar) */}
          <div className="w-full h-1.5 rounded-full bg-white/8 overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-100"
              style={{
                width: `${Math.min((solar.elapsed / solar.totalDuration) * 100, 100)}%`,
                background: `linear-gradient(90deg, #f97316, #facc15, #06b6d4)`,
              }}
            />
          </div>
        </div>

        {/* Status */}
        <div className="flex items-center justify-center gap-2">
          <span className={`w-2 h-2 rounded-full ${agora.status === "reconnecting" ? "bg-amber-400 animate-pulse" : "bg-emerald-400"}`}
            style={{ boxShadow: `0 0 8px ${agora.status === "reconnecting" ? "#f59e0b" : "#4ade80"}` }} />
          <span className="text-white/40 text-xs font-mono">
            {agora.status === "reconnecting" ? "Reconnecting" : "Live"} · {allParticipants.length} participant{allParticipants.length !== 1 ? "s" : ""} · #{channel}
          </span>
          <NetworkIndicator quality={agora.networkQuality} />
        </div>

        {/* Controls */}
        <div className="flex items-center justify-center gap-4">
          <Btn id="mute-btn" onClick={agora.toggleMute} variant={agora.isMuted ? "warn" : "default"} title={agora.isMuted ? "Unmute" : "Mute"}>
            <MicIcon muted={agora.isMuted} />
          </Btn>
          <Btn id="end-btn" onClick={handleLeave} variant="danger" size="lg" title="End call">
            <PhoneOffIcon />
          </Btn>
          <Btn id="night-btn" onClick={solar.toggleNightMode} variant="ghost" title="Night Switch">
            <MoonIcon />
          </Btn>
          {/* Speaker / Earpiece toggle — only visible on phone/tablet devices */}
          {showSpeakerToggle && (
            <Btn
              id="speaker-btn"
              onClick={agora.toggleSpeaker}
              variant={agora.speakerMode ? "default" : "ghost"}
              title={agora.speakerMode ? "Switch to Earpiece" : "Switch to Speaker"}
            >
              {agora.speakerMode ? <SpeakerIcon /> : <EarpieceIcon />}
            </Btn>
          )}
        </div>

        <p className="text-center text-white/15 text-xs">Solar Session · Procedural Audio Engine</p>
      </div>
    </div>
  );
}

// ── Participant card ──────────────────────────────────────────────────────────
function ParticipantCard({ label, volume, isMuted, isLocal, stageColor }: {
  uid: number | string; label: string; volume: number;
  isMuted: boolean; isLocal: boolean; stageColor: string;
}) {
  const isSpeaking = volume > 8 && !isMuted;
  const initials = label.slice(0, 2).toUpperCase();
  return (
    <div className="flex flex-col items-center gap-3 p-4 rounded-2xl bg-white/3 border border-white/6">
      {/* Avatar with speaking ring */}
      <div className="relative">
        <div className="w-16 h-16 rounded-full flex items-center justify-center text-white font-bold text-lg transition-all duration-200"
          style={{ background: `linear-gradient(135deg, ${stageColor}40, ${stageColor}20)`,
            boxShadow: isSpeaking ? `0 0 0 3px ${stageColor}, 0 0 20px ${stageColor}60` : "0 0 0 2px #ffffff10" }}>
          {initials}
        </div>
        {isMuted && (
          <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-[#080810] border border-white/10 flex items-center justify-center">
            <MicIcon muted size={10} />
          </div>
        )}
      </div>
      {/* Volume bar */}
      <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden">
        <div className="h-full rounded-full transition-all duration-75"
          style={{ width: `${Math.min(volume, 100)}%`, background: isSpeaking ? stageColor : "#ffffff20" }} />
      </div>
      <span className="text-white/50 text-xs">{label}{isLocal ? " (you)" : ""}</span>
    </div>
  );
}

// ── Network quality indicator (0–3 bars) ─────────────────────────────────────
function NetworkIndicator({ quality }: { quality: number }) {
  // Agora quality: 0=unknown, 1=excellent, 2=good, 3=poor, 4=bad, 5=very bad, 6=disconnected
  const bars = quality <= 1 ? 3 : quality <= 2 ? 2 : quality <= 3 ? 1 : 0;
  const color =
    bars === 3 ? "#22c55e" :
    bars === 2 ? "#f59e0b" :
    bars === 1 ? "#ef4444" :
                "#6b7280";
  const label =
    bars === 3 ? "Excellent" :
    bars === 2 ? "Fair" :
    bars === 1 ? "Poor" :
                "No signal";
  return (
    <div className="flex items-center gap-1.5" aria-label={`Network: ${label}`}>
      <div className="flex gap-[2px] items-end h-3">
        {[1, 2, 3].map((i) => (
          <div key={i} style={{
            width: 3, height: i * 3 + 2, borderRadius: 1,
            backgroundColor: i <= bars ? color : "rgba(255,255,255,0.15)",
            transition: "background-color 0.5s ease",
          }} />
        ))}
      </div>
      <span className="text-[9px] font-mono" style={{ color }}>
        {bars === 3 ? "" : label}
      </span>
    </div>
  );
}

// ── Intensity badge (dB, clamped at −40) ──────────────────────────────────────
function intensityToDbfs(pct: number): { db: number; label: string } {
  if (pct <= 0) return { db: -20, label: "Silent" };
  const db = Math.max(-20, Math.round(20 * Math.log10(pct / 100)));
  const label =
    db >= -1   ? "Peak" :
    db >= -6   ? "Loud" :
    db >= -12  ? "Moderate" :
    db >= -20  ? "Quiet" :
    db >= -30  ? "Faint" :
                 "Near silence";
  return { db, label };
}

function IntensityBadge({ intensity }: { intensity: number }) {
  const { db, label } = intensityToDbfs(intensity);
  const display = db <= -20 ? "−∞" : `${db} dB`;
  const color =
    db >= -1   ? "#facc15" :
    db >= -6   ? "#f97316" :
    db >= -12  ? "#a855f7" :
    db >= -20  ? "#06b6d4" :
                 "#4a90d9";
  return (
    <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/5 border border-white/10">
      <span className="text-white/40 text-[9px] uppercase tracking-wider">Level</span>
      <span className="text-sm font-bold font-mono tabular-nums" style={{ color }}>
        {display}
      </span>
      <span className="text-white/30 text-[9px] uppercase tracking-wider">{label}</span>
    </div>
  );
}

// ── Sine‑wave envelope visualiser (sin², quieter ends) ────────────────────
function sineEnvelopeIntensity(elapsed: number, totalDuration: number): number {
  const t = Math.min(elapsed, totalDuration);
  const raw = Math.sin((t / totalDuration) * Math.PI);
  return raw * raw;
}

function WaveformGraph({ elapsed, totalDuration }: {
  elapsed: number; totalDuration: number;
}) {
  const w = 300, h = 48;

  const pathD = (() => {
    const pts: string[] = [];
    const n = 120;
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * totalDuration;
      const v = sineEnvelopeIntensity(t, totalDuration);
      pts.push(`${i === 0 ? 'M' : 'L'}${(i / n) * w},${h - v * h}`);
    }
    return pts.join(' ');
  })();

  const dotX = (Math.min(elapsed, totalDuration) / totalDuration) * w;
  const dotV = sineEnvelopeIntensity(elapsed, totalDuration);
  const dotY = h - dotV * h;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-10" preserveAspectRatio="none">
      {/* Peak guideline */}
      <line x1={w * 0.5} y1={h} x2={w * 0.5} y2={h - 6} stroke="#ffffff12" strokeWidth="1" />
      {/* Envelope curve */}
      <path d={pathD} fill="none" stroke="url(#envGrad)" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" />
      {/* Live position dot */}
      <circle cx={dotX} cy={dotY} r="3.5" fill="#fff" stroke="url(#envGrad)" strokeWidth="1.5"
        style={{ transition: "cx 0.1s linear, cy 0.1s linear" }} />
      {/* Phase labels */}
      <text x={w * 0.25} y={h - 3} fill="#ffffff18" fontSize="8" textAnchor="middle" fontFamily="monospace">RISE</text>
      <text x={w * 0.5}  y={3}   fill="#facc1560" fontSize="8" textAnchor="middle" fontFamily="monospace" fontWeight="bold">PEAK</text>
      <text x={w * 0.75} y={h - 3} fill="#ffffff18" fontSize="8" textAnchor="middle" fontFamily="monospace">FADE</text>
      <defs>
        <linearGradient id="envGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%"   stopColor="#f97316" />
          <stop offset="50%"  stopColor="#facc15" />
          <stop offset="100%" stopColor="#06b6d4" />
        </linearGradient>
      </defs>
    </svg>
  );
}

// ── Button ────────────────────────────────────────────────────────────────────
const BTN_VARIANTS = {
  default: "bg-white/8 hover:bg-white/14 border-white/10 text-white/80",
  warn:    "bg-amber-500/20 hover:bg-amber-500/30 border-amber-400/30 text-amber-400",
  danger:  "bg-red-500/20 hover:bg-red-500/30 border-red-500/30 text-red-400",
  ghost:   "bg-transparent hover:bg-white/6 border-white/8 text-white/50 hover:text-white/80",
};

function Btn({ id, onClick, variant = "default", size = "md", title, children, disabled }: {
  id: string; onClick: () => void; variant?: keyof typeof BTN_VARIANTS;
  size?: "md" | "lg"; title: string; children: React.ReactNode; disabled?: boolean;
}) {
  return (
    <button id={id} onClick={onClick} title={title} aria-label={title} disabled={disabled}
      className={["rounded-2xl border backdrop-blur-sm transition-all duration-200 flex items-center justify-center focus:outline-none active:scale-95 disabled:opacity-30",
        size === "lg" ? "w-16 h-16" : "w-12 h-12", BTN_VARIANTS[variant]].join(" ")}>
      {children}
    </button>
  );
}

// ── Icons ─────────────────────────────────────────────────────────────────────
function MicIcon({ muted = false, size = 18 }: { muted?: boolean; size?: number }) {
  return muted ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="2" x2="22" y2="22" /><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
      <path d="M5 10v2a7 7 0 0 0 12 0" /><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" /><line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}

function PhoneOffIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.42 19.42 0 0 1 4.32 15" />
      <path d="M2 2l20 20" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}

function SpeakerIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
    </svg>
  );
}

function EarpieceIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
      <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="5" />
      <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
      <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
      <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
    </svg>
  );
}
