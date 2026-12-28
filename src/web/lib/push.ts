import { api } from './api.js';

export function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function registerWorker(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
}

function toKey(base64Url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(window.atob(base64), (char) => char.charCodeAt(0));
}

/** Turns notifications on for this device. Resolves to what stands in the way, or to null. */
export async function turnOnPush(): Promise<string | null> {
  if ((await Notification.requestPermission()) !== 'granted') {
    return 'This browser does not allow notifications for AI-Collab.';
  }
  const { publicKey, enabled } = await api.getPushVapidKey();
  if (!enabled || !publicKey) return 'Notifications are not set up on your Mac.';
  const worker = await navigator.serviceWorker.ready;
  const subscription = await worker.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: toKey(publicKey),
  });
  await api.subscribePush(subscription.toJSON());
  return null;
}

/**
 * Tells the Mac again where the notifications of this device go. The Mac forgets that when a device
 * is removed, so it has to hear it once more after the device was paired again.
 *
 * Resolves to 'lost' when the browser allows notifications but has nowhere to send them: a device
 * that is removed is also told to delete what the app stored, and that includes the worker that
 * receives them.
 */
export async function renewPush(): Promise<'sent' | 'lost' | 'off'> {
  if (!pushSupported()) return 'off';
  const worker = (await navigator.serviceWorker.getRegistration()) ?? (await registerWorker());
  if (Notification.permission !== 'granted') return 'off';
  const subscription = await worker.pushManager.getSubscription();
  if (!subscription) return 'lost';
  await api.subscribePush(subscription.toJSON());
  return 'sent';
}
