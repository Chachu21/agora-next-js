"use client";

import dynamic from "next/dynamic";

interface Props {
  languagePair?: string;
  city?: string;
  channel?: string;
  isMobile?: boolean;
}

const SolarSessionCall = dynamic(
  () => import("./SolarSessionCall"),
  {
    ssr: false,
    loading: () => (
      <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center">
        <div className="text-center">
          <div
            className="w-10 h-10 rounded-full border-2 animate-spin mx-auto mb-4"
            style={{ borderColor: "#f97316 transparent transparent transparent" }}
          />
          <p className="text-white/30 text-sm tracking-widest uppercase font-mono">
            Initializing Solar Session…
          </p>
        </div>
      </div>
    ),
  }
);

export default function SolarSessionLoader(props: Props) {
  return <SolarSessionCall {...props} />;
}
