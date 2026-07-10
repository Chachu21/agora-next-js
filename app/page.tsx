/**
 * app/page.tsx
 *
 * Entry page for the Solar Session voice call demo.
 *
 * SolarSessionLoader is a Client Component that wraps the heavy
 * browser-only SolarSessionCall with `next/dynamic + ssr: false`.
 * The `ssr: false` flag must live inside a Client Component per Next.js 16.
 */

import SolarSessionLoader from "./components/SolarSessionLoader";

/**
 * Mock matching-engine state.
 * In production, derive these from the session/channel match API.
 */
const MOCK_MATCH = {
  languagePair: "EN-ES",
  city: "Tokyo",
  channel: "solar-session-demo",
} as const;

export default function Home() {
  return (
    <main className="flex-1 flex flex-col">
      <SolarSessionLoader
        languagePair={MOCK_MATCH.languagePair}
        city={MOCK_MATCH.city}
        channel={MOCK_MATCH.channel}
      />
    </main>
  );
}
