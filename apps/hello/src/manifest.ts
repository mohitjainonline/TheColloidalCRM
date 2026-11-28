import { defineManifest } from '@crm/app-sdk';

export const manifest = defineManifest({
  slug: 'hello',
  name: 'Hello',
  tagline: 'Sample app for developers.',
  icon: '👋',
  version: '0.1.0',
  priceMonthlyInr: 0,
  dependsOn: [],
  tablePrefix: 'hel_',
  engines: ['postgres'],
  provides: [{ name: 'greet', scope: 'hello:greet' }],
  events: { emits: ['greeting.created'], consumes: ['greeting.created'] },
  ui: { bundle: '/ui/hello.js', nav: [{ label: 'Hello', path: '/hello', icon: '👋' }] },
  guide: { setupSteps: ['Nothing to set up. Open Hello and say hi.'] }
});
