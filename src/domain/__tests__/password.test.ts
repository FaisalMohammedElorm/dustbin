import { passwordChecks, passwordStrength } from '@/domain/password';
import { authErrorMessage } from '@/features/auth/auth-errors';
import { changePasswordSchema } from '@/validation/schemas';

describe('password strength', () => {
  it('lists the enforced requirements', () => {
    expect(passwordChecks('abc').map((c) => c.met)).toEqual([false, true, false]);
    expect(passwordChecks('clean2026').every((c) => c.met)).toBe(true);
  });
  it('scores 0–4', () => {
    expect(passwordStrength('')).toBe(0);
    expect(passwordStrength('short1')).toBe(1);
    expect(passwordStrength('clean2026')).toBe(2);
    expect(passwordStrength('cleanghana2026')).toBe(3);
    expect(passwordStrength('Clean-Ghana-2026')).toBe(4);
  });
});

describe('auth error messages', () => {
  it('rewrites Supabase errors without revealing whether an account exists', () => {
    expect(authErrorMessage(new Error('Invalid login credentials'))).toMatch(/don.t match an account|incorrect/);
    expect(authErrorMessage(new Error('Token has expired or is invalid'))).toMatch(/invalid or has expired/);
    expect(authErrorMessage(new Error('For security purposes, you can only request this after 42 seconds.'))).toMatch(/Too many attempts/);
    expect(authErrorMessage(new Error('New password should be different from the old password.'))).toMatch(/not used before/);
    expect(authErrorMessage(new Error('Something else'))).toBe('Something else');
  });
});

describe('changePasswordSchema', () => {
  const ok = { currentPassword: 'old2026pass', password: 'clean2026', confirmPassword: 'clean2026' };
  it('accepts a valid change', () => expect(changePasswordSchema.safeParse(ok).success).toBe(true));
  it('rejects reuse, mismatch and weak passwords', () => {
    expect(changePasswordSchema.safeParse({ ...ok, password: 'old2026pass', confirmPassword: 'old2026pass' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ ...ok, confirmPassword: 'other2026' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ ...ok, password: 'short', confirmPassword: 'short' }).success).toBe(false);
  });
});
