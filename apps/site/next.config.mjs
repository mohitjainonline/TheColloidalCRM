/** @type {import('next').NextConfig} */
export default {
  output: 'export',          // plain HTML/CSS/JS in out/: served by a tiny static server, no Node at runtime
  poweredByHeader: false,
  images: { unoptimized: true }
};
