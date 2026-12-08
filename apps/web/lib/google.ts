'use client';
/** Google Identity Services ("Sign in with Google"), loaded once. Renders Google's own button; gives an ID token. */
declare global { interface Window { google?: any } }
let gisReady: Promise<any> | null = null;
function loadGoogle(): Promise<any> {
  if (gisReady) return gisReady;
  gisReady = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = 'https://accounts.google.com/gsi/client'; el.async = true; el.defer = true;
    el.onload = () => resolve(window.google);
    el.onerror = () => { gisReady = null; reject(new Error('Could not load Google sign-in. Check your internet connection or ad blocker.')); };
    document.body.appendChild(el);
  });
  return gisReady;
}
export function renderGoogleButton(el: HTMLElement, clientId: string, onCredential: (credential: string) => void): Promise<void> {
  return loadGoogle().then((g) => {
    g.accounts.id.initialize({ client_id: clientId, callback: (r: { credential?: string }) => { if (r?.credential) onCredential(r.credential); }, ux_mode: 'popup' });
    g.accounts.id.renderButton(el, { type: 'standard', theme: 'outline', size: 'large', text: 'continue_with', width: Math.min(el.clientWidth || 320, 400), locale: navigator.language || 'en' });   // the person's language, not the one Google guesses from the network
  });
}
