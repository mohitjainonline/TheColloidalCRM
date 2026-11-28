import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
export default {
  output: 'standalone',                       // small runtime image, low RAM
  poweredByHeader: false,
  // The browser talks to /api/* on this origin; Next forwards it to the API (no CORS, one public hostname, easy to move).
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${process.env.API_INTERNAL_URL || 'http://localhost:4000'}/:path*` }];
  },
  experimental: {
    outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url))
  }
};
