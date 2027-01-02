import type { CapacitorConfig } from '@capacitor/cli';

/**
 * One Team (N12): the live web app (login, every page) inside a Capacitor WebView. The app adds only what a browser
 * cannot do: direct dialing, call log + recordings sync, push (native plugin OneTeam + @capacitor/push-notifications).
 * The site is loaded from ONE_URL (default the live address); only that host is navigated in the app, every other
 * link opens in the browser. `www/` is the offline / error page shown when the site cannot be reached.
 */
const url = process.env.ONE_URL ?? 'https://one.thecolloidal.com';

const config: CapacitorConfig = {
  appId: 'com.thecolloidal.oneteam',
  appName: 'One Team',
  webDir: 'www',
  server: {
    url: `${url}/app`,
    allowNavigation: [new URL(url).host],
    errorPath: 'offline.html',
    androidScheme: 'https'
  },
  android: {
    allowMixedContent: false,
    webContentsDebuggingEnabled: false
  },
  plugins: {
    SplashScreen: { launchShowDuration: 1200, launchAutoHide: true, backgroundColor: '#4f46e5', androidScaleType: 'CENTER_CROP', showSpinner: false },
    PushNotifications: { presentationOptions: ['badge', 'sound', 'alert'] }
  }
};

export default config;
