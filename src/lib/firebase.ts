// Firebase client setup — Authentication is owned by Firebase (project
// novawallet-4596c, under solution.home.bd@gmail.com). This config is a
// client identifier set, safe to ship in the frontend bundle.
//
// Firebase is LAZY: firebase/app + firebase/auth live in their own chunk
// (vendor-firebase) and are NOT part of the initial bundle, so the landing
// page paints without them. loadFirebase() downloads + initializes once
// (cached promise) and hands back the auth instance plus the auth
// functions the store uses. App idle-prefetches it after first paint, so
// by the time a login is submitted it is normally already here; a submit
// that beats the prefetch simply awaits the same promise.
import type { Auth, EmailAuthProvider as EmailAuthProviderType, User } from 'firebase/auth'

const firebaseConfig = {
  apiKey: 'AIzaSyCURYE7tb3y917eZm2kTlY2IflgpM7zECY',
  authDomain: 'novawallet-4596c.firebaseapp.com',
  projectId: 'novawallet-4596c',
  storageBucket: 'novawallet-4596c.firebasestorage.app',
  messagingSenderId: '91232543054',
  appId: '1:91232543054:web:5749a66735d25149bebe1f',
}

export interface FirebaseAuthModule {
  auth: Auth
  signInWithEmailAndPassword: (auth: Auth, email: string, password: string) => Promise<{ user: User }>
  createUserWithEmailAndPassword: (auth: Auth, email: string, password: string) => Promise<{ user: User }>
  signOut: (auth: Auth) => Promise<void>
  onAuthStateChanged: (auth: Auth, next: (user: User | null) => void) => () => void
  reauthenticateWithCredential: (user: User, credential: ReturnType<typeof EmailAuthProviderType.credential>) => Promise<{ user: User }>
  updatePassword: (user: User, newPassword: string) => Promise<void>
  EmailAuthProvider: typeof EmailAuthProviderType
}

let cached: Promise<FirebaseAuthModule> | null = null
let resolved: FirebaseAuthModule | null = null

export function loadFirebase(): Promise<FirebaseAuthModule> {
  if (!cached) {
    cached = (async () => {
      const [{ initializeApp }, authMod] = await Promise.all([
        import('firebase/app'),
        import('firebase/auth'),
      ])
      const mod: FirebaseAuthModule = {
        auth: authMod.getAuth(initializeApp(firebaseConfig)),
        signInWithEmailAndPassword: authMod.signInWithEmailAndPassword,
        createUserWithEmailAndPassword: authMod.createUserWithEmailAndPassword,
        signOut: authMod.signOut,
        onAuthStateChanged: authMod.onAuthStateChanged,
        reauthenticateWithCredential: authMod.reauthenticateWithCredential,
        updatePassword: authMod.updatePassword,
        EmailAuthProvider: authMod.EmailAuthProvider,
      }
      resolved = mod
      return mod
    })().catch((e) => {
      // A failed chunk download must not poison every later attempt
      // (flaky connection, stale deploy): forget it so the next call retries.
      cached = null
      throw e
    })
  }
  return cached
}

/** Synchronous access for callers that only act when Firebase is already
 * loaded (e.g. checking currentUser mid-hydrate, where an API call has
 * necessarily loaded it). Null until loadFirebase() first resolves. */
export const peekFirebase = (): FirebaseAuthModule | null => resolved

/** Fire-and-forget warm-up for idle time; failures are silent because the
 * real caller (login submit, authToken) retries via loadFirebase(). */
export function prefetchFirebase(): void {
  void loadFirebase().catch(() => {})
}
