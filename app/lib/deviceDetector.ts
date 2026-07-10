/**
 * app/lib/deviceDetector.ts
 * Server-side mobile detection using node-device-detector.
 * Call this from Server Components only (page.tsx, layout.tsx).
 */
import DeviceDetector from "node-device-detector";

const detector = new DeviceDetector({ clientIndexes: true, deviceIndexes: true });

export function detectDevice(userAgent: string): { isMobile: boolean; isTablet: boolean; deviceType: string } {
  const result = detector.detect(userAgent);
  const type = result.device?.type?.toLowerCase() ?? "";
  return {
    isMobile: type === "smartphone",
    isTablet: type === "tablet",
    deviceType: type,
  };
}
