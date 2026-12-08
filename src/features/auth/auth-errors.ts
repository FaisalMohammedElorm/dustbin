import { errorMessage } from '@/lib/format';

/**
 * Supabase Auth messages rewritten for people. Messages never confirm whether an
 * email is registered (no account enumeration).
 */
export function authErrorMessage(e: unknown): string {
  const raw = errorMessage(e);
  const m = raw.toLowerCase();
  if (m.includes('invalid login credentials')) return 'Email or password is incorrect.';
  if (m.includes('email not confirmed')) return 'Confirm your email first. Open the link we sent you, then sign in.';
  if (m.includes('token has expired') || m.includes('otp has expired') || m.includes('invalid otp') || m.includes('token is invalid')) {
    return 'That code is invalid or has expired. Request a new code and try again.';
  }
  if (m.includes('rate limit') || m.includes('too many') || m.includes('security purposes')) {
    return 'Too many attempts. Wait a minute, then try again.';
  }
  if (m.includes('same as the old') || m.includes('different from the old')) return 'Choose a password you have not used before.';
  if (m.includes('weak') || m.includes('password should')) return 'Choose a stronger password: at least 8 characters with a letter and a number.';
  if (m.includes('user already registered')) return 'An account with this email already exists. Sign in instead.';
  if (m.includes('banned')) return 'This account is not available. Contact DustBin support.';
  if (m.includes('network') || m.includes('fetch failed') || m.includes('timed out')) {
    return 'Could not reach DustBin. Check your connection and try again.';
  }
  return raw;
}
