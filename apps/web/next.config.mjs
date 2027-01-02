import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
export default {
  output: 'standalone',                       // small runtime image, low RAM
  poweredByHeader: false,
  // The browser talks to /api/* on this origin; Next forwards it to the API (no CORS, one public hostname, easy to move).
  async rewrites() {
    const api = process.env.API_INTERNAL_URL || 'http://localhost:4000';
    return [
      { source: '/api/:path*', destination: `${api}/:path*` },
      // N8 One MCP server: OAuth discovery at the site root, where MCP clients look for it (RFC 8414 / RFC 9728 path forms)
      { source: '/.well-known/oauth-authorization-server/:path*', destination: `${api}/.well-known/oauth-authorization-server/:path*` },
      { source: '/.well-known/oauth-authorization-server', destination: `${api}/.well-known/oauth-authorization-server` },
      { source: '/.well-known/oauth-protected-resource/:path*', destination: `${api}/.well-known/oauth-protected-resource/:path*` },
      { source: '/.well-known/oauth-protected-resource', destination: `${api}/.well-known/oauth-protected-resource` },
      // N12 One Team app: Android App Links (links to /app/... open in the app when it is installed)
      { source: '/.well-known/assetlinks.json', destination: `${api}/.well-known/assetlinks.json` }
    ];
  },
  experimental: {
    outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url))
  }
};
