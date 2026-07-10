import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /**
   * Next.js 16 uses Turbopack as the default bundler.
   * We provide an empty `turbopack` config to silence the warning about
   * a `webpack` config without a corresponding `turbopack` config.
   *
   * agora-rtc-sdk-ng references some Node.js modules at the module level,
   * but because the entire component is loaded via `next/dynamic` with
   * `ssr: false`, those references are never evaluated on the server and
   * Turbopack does not need explicit browser polyfill fallbacks.
   */
  turbopack: {},
};

export default nextConfig;
