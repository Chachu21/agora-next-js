/**
 * app/components/SolarSessionLoader.tsx
 *
 * Thin Client Component wrapper that holds the `next/dynamic` call with
 * `ssr: false`. Per the Next.js 16 docs:
 *   "ssr: false is not allowed with next/dynamic in Server Components.
 *    Please move it into a Client Component."
 *
 * This file MUST be a Client Component (`"use client"`) so that the
 * `ssr: false` flag is legal and the heavy browser-only bundle
 * (agora-rtc-sdk-ng + Web Audio API) never runs on the server.
 */

"use client";

import dynamic from "next/dynamic";

interface Props {
  languagePair?: string;
  city?: string;
  channel?: string;
}

/**
 * Declared at module level (not inside render) as required by Next.js —
 * the dynamic() call must be statically analyzable.
 */
const SolarSessionCall = dynamic(
  () => import("./SolarSessionCall"),
  {
    ssr: false,
    loading: () => (
      <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center">
        <div className="text-center">
          <div
            className="w-10 h-10 rounded-full border-2 border-t-orange-500 animate-spin mx-auto mb-4"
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

export default function SolarSessionLoader({ languagePair, city, channel }: Props) {
  return (
    <SolarSessionCall
      languagePair={languagePair}
      city={city}
      channel={channel}
    />
  );
}
