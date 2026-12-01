import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Standalone bundle for shared-code multi-instance Linux systemd + macOS .app preview.
  output: "standalone",
  experimental: {},
};

export default nextConfig;