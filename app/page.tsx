import { headers } from "next/headers";
import SolarSessionLoader from "./components/SolarSessionLoader";
import { detectDevice } from "./lib/deviceDetector";

export default async function Home() {
  const hdrs = await headers();
  const ua = hdrs.get("user-agent") ?? "";
  const { isMobile } = detectDevice(ua);

  return (
    <main className="flex-1 flex flex-col">
      <SolarSessionLoader
        languagePair="EN-ES"
        city="Tokyo"
        channel="solar-session"
        isMobile={isMobile}
      />
    </main>
  );
}
