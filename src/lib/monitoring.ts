import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { getSupabase, isSupabaseConfigured } from '@/lib/supabase';

export type ErrorKind = 'crash' | 'error' | 'unhandled_rejection' | 'render' | 'auth' | 'network';

/**
 * Lightweight crash and error reporting into public.app_error_logs (dispatch can
 * read it; see ops_health()). Messages are scrubbed of emails, phone numbers and
 * tokens here and again on the server. Never pass passwords, codes or documents.
 * Native crashes (outside JavaScript) need a native SDK such as Sentry — see
 * docs/deployment.md.
 */
const recent = new Map<string, number>();

function scrub(text: string, max: number) {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt]')
    .replace(/\+?\d[\d -]{8,}\d/g, '[number]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[token]')
    .slice(0, max);
}

export function reportError(kind: ErrorKind, error: unknown, route?: string) {
  if (__DEV__ || !isSupabaseConfigured) return;
  const err = error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown error');
  const message = scrub(`${err.name}: ${err.message}`, 500);
  // The same error is reported at most once a minute per session.
  const now = Date.now();
  if ((recent.get(message) ?? 0) > now - 60_000) return;
  recent.set(message, now);
  getSupabase()
    .rpc('log_app_error', {
      p_kind: kind,
      p_message: message,
      p_stack: err.stack ? scrub(err.stack, 4000) : null,
      p_route: route ? scrub(route, 200) : null,
      p_platform: Platform.OS,
      p_app_version: Constants.expoConfig?.version ?? null,
    })
    .then(
      () => undefined,
      () => undefined,
    );
}

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;
type ErrorUtilsShape = { getGlobalHandler(): GlobalHandler; setGlobalHandler(h: GlobalHandler): void };
type HermesShape = { enablePromiseRejectionTracker?: (o: { allRejections: boolean; onUnhandled: (id: number, e: unknown) => void }) => void };

let installed = false;

/** Reports uncaught JS errors and unhandled promise rejections in release builds. */
export function installGlobalErrorHandlers() {
  if (installed || __DEV__) return;
  installed = true;
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsShape }).ErrorUtils;
  if (errorUtils) {
    const previous = errorUtils.getGlobalHandler();
    errorUtils.setGlobalHandler((error, isFatal) => {
      reportError(isFatal ? 'crash' : 'error', error);
      previous(error, isFatal);
    });
  }
  const hermes = (globalThis as { HermesInternal?: HermesShape }).HermesInternal;
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, e) => reportError('unhandled_rejection', e),
  });
}
