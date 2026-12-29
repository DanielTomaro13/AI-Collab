import { ApiClientError, api } from './api.js';

const WAITING_KEY = 'ai_collab_sign_out';

/** The owner signed out on this device, and the Mac has not heard it yet. */
export function signOutWaits(): boolean {
  try {
    return localStorage.getItem(WAITING_KEY) !== null;
  } catch {
    return false;
  }
}

/** For a device that is connected again. Its new sign-in must not end because of the old one. */
export function forgetSignOut(): void {
  try {
    localStorage.removeItem(WAITING_KEY);
  } catch {
    // Without storage nothing was remembered either
  }
}

/**
 * Ends the sign-in of this device on the Mac. It is remembered until the Mac has heard it, also
 * when the app is closed before that. Throws when the Mac could not be told.
 */
export async function signOut(): Promise<void> {
  try {
    localStorage.setItem(WAITING_KEY, '1');
  } catch {
    // Without storage it only counts when the Mac hears it now
  }
  try {
    await api.logout();
  } catch (err) {
    // The Mac does not know this device any more, so there is nothing left to end.
    if (!(err instanceof ApiClientError && err.status === 401)) throw err;
  }
  forgetSignOut();
}
