import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

// Permission is asked for at most once per session, on the first notification
// attempt. Only a grant is cached: after a refusal the state is re-read on each
// attempt, so allowing notifications later in System Settings takes effect
// without restarting the app. Everything is best-effort — notification failure
// must never surface as an app error.
let granted = false;
let requested = false;

export function notify(title: string, body: string): void {
  void (async () => {
    try {
      if (!granted) granted = await isPermissionGranted();
      if (!granted && !requested) {
        requested = true;
        granted = (await requestPermission()) === "granted";
      }
      if (granted) sendNotification({ title, body });
    } catch {
      /* notifications unavailable */
    }
  })();
}
