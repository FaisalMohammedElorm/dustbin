/**
 * Password rules shown to users. The enforced minimum (validation/schemas.ts and
 * the Supabase Auth password policy) is 8+ characters with a letter and a number;
 * the extra checks only raise the strength score.
 */
export function passwordChecks(value: string) {
  return [
    { label: '8+ characters', met: value.length >= 8 },
    { label: 'A letter', met: /[A-Za-z]/.test(value) },
    { label: 'A number', met: /\d/.test(value) },
  ];
}

/** 0 (empty/too weak) … 4 (strong). */
export function passwordStrength(value: string): 0 | 1 | 2 | 3 | 4 {
  if (!value) return 0;
  const required = passwordChecks(value).every((c) => c.met);
  if (!required) return 1;
  let score = 2;
  if (value.length >= 12) score++;
  if ((/[A-Z]/.test(value) && /[a-z]/.test(value)) || /[^A-Za-z0-9]/.test(value)) score++;
  return Math.min(score, 4) as 2 | 3 | 4;
}
