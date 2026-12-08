'use client';
/** Facebook's JS SDK, loaded once, for Embedded Signup (WhatsApp) and "Continue with Facebook" (login). */
declare global { interface Window { FB?: any; fbAsyncInit?: () => void } }
export type FbConfig = { available: boolean; appId?: string; configId?: string; scope?: string; graphVersion?: string };

let fbReady: Promise<any> | null = null;
export function loadFacebook(c: FbConfig): Promise<any> {
  if (fbReady) return fbReady;
  fbReady = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => { window.FB.init({ appId: c.appId, autoLogAppEvents: true, xfbml: false, version: c.graphVersion }); resolve(window.FB); };
    const el = document.createElement('script');
    el.src = 'https://connect.facebook.net/en_US/sdk.js'; el.async = true; el.defer = true; el.crossOrigin = 'anonymous';
    el.onerror = () => { fbReady = null; reject(new Error('Could not load Facebook. Check your internet connection or ad blocker, then try again.')); };
    document.body.appendChild(el);
  });
  return fbReady;
}

/** "Continue with Facebook": Facebook's login window (Login for Business configuration); resolves with a user access token. */
export function facebookLoginToken(c: FbConfig): Promise<string> {
  return loadFacebook(c).then((FB) => new Promise<string>((resolve, reject) => {
    FB.login((res: any) => {
      if (res?.authResponse?.accessToken) resolve(res.authResponse.accessToken);
      else reject(new Error('The Facebook window was closed before you signed in.'));
    }, c.configId ? { config_id: c.configId } : { scope: c.scope ?? 'public_profile,email', auth_type: 'rerequest' });   // a separate login app: classic Facebook Login
  }));
}
