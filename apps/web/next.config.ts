import type { NextConfig } from "next";

const temporaryDistDir = process.env.SENTINELOPS_NEXT_DIST_DIR;

/**
 * The Browser E2E runner may opt into a per-run build directory. The strict
 * name prevents an environment value from making Next take ownership of an
 * arbitrary path; normal builds retain the standard `.next` directory.
 */
const distDir = temporaryDistDir && /^\.next-browser-e2e-[a-f0-9]{32}$/u.test(temporaryDistDir)
  ? temporaryDistDir
  : ".next";

const nextConfig: NextConfig = { distDir };

export default nextConfig;
