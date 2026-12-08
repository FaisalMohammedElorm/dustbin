import {
  parseAmount,
  pickupSchema,
  registerProfileSchema,
  resetConfirmSchema,
  signUpSchema,
  ticketSchema,
  vehicleDetailsSchema,
} from '@/validation/schemas';

const issues = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  r.success ? [] : r.error!.issues.map((i) => i.path.join('.'));

describe('signUpSchema', () => {
  it('accepts a valid sign-up', () => {
    expect(signUpSchema.safeParse({ email: ' ama@example.com ', password: 'clean2026', confirmPassword: 'clean2026' }).success).toBe(true);
  });
  it('rejects weak or mismatched passwords and bad emails', () => {
    expect(issues(signUpSchema.safeParse({ email: 'nope', password: 'short', confirmPassword: 'x' }))).toEqual(
      expect.arrayContaining(['email', 'password', 'confirmPassword']),
    );
    expect(issues(signUpSchema.safeParse({ email: 'a@b.co', password: 'onlyletters', confirmPassword: 'onlyletters' }))).toEqual([
      'password',
    ]);
  });
});

describe('resetConfirmSchema', () => {
  it('requires a numeric code', () => {
    expect(issues(resetConfirmSchema.safeParse({ code: 'abc', password: 'clean2026', confirmPassword: 'clean2026' }))).toEqual(['code']);
    expect(resetConfirmSchema.safeParse({ code: '123456', password: 'clean2026', confirmPassword: 'clean2026' }).success).toBe(true);
  });
});

describe('registerProfileSchema', () => {
  const base = { fullName: 'Ama Mensah', phone: '024 123 4567', organizationName: '', vehicleType: null, vehiclePlate: '' };

  it('accepts a customer', () => {
    expect(registerProfileSchema.safeParse({ ...base, role: 'customer' }).success).toBe(true);
  });
  it('requires a vehicle for collectors', () => {
    expect(issues(registerProfileSchema.safeParse({ ...base, role: 'collector' }))).toEqual(['vehicleType']);
    expect(registerProfileSchema.safeParse({ ...base, role: 'collector', vehicleType: 'tricycle' }).success).toBe(true);
  });
  it('requires a business name for partners', () => {
    expect(issues(registerProfileSchema.safeParse({ ...base, role: 'partner' }))).toEqual(['organizationName']);
  });
  it('rejects non-Ghana phone numbers', () => {
    expect(issues(registerProfileSchema.safeParse({ ...base, role: 'customer', phone: '+234 803 123 4567' }))).toEqual(['phone']);
  });
  it('cannot be used to register dispatch', () => {
    expect(registerProfileSchema.safeParse({ ...base, role: 'ops' }).success).toBe(false);
  });
});

describe('pickupSchema', () => {
  const valid = {
    localityCode: 'kasoa',
    address: '12 Market Road',
    landmark: '',
    latitude: 5.53,
    longitude: -0.42,
    wasteCategory: 'household',
    serviceCategory: 'basic',
    notes: '',
    timing: 'asap',
  };
  it('accepts a complete request', () => {
    expect(pickupSchema.safeParse(valid).success).toBe(true);
  });
  it('flags missing steps', () => {
    expect(issues(pickupSchema.safeParse({ ...valid, address: ' ', wasteCategory: '', serviceCategory: '' }))).toEqual([
      'address',
      'wasteCategory',
      'serviceCategory',
    ]);
  });
  it('needs no price or payment choice', () => {
    const parsed = pickupSchema.safeParse({ ...valid, paymentMethod: 'card', price: 50 });
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty('paymentMethod');
    expect(parsed.data).not.toHaveProperty('price');
  });
});

describe('vehicleDetailsSchema', () => {
  const valid = { vehicleType: 'tricycle', make: 'Apsonic', model: 'Cargo', registrationNumber: 'gr 1234-24', year: '2021', colour: 'Blue' };
  it('accepts complete details', () => {
    expect(vehicleDetailsSchema.safeParse(valid).success).toBe(true);
  });
  it('requires a registration number for motorised vehicles only', () => {
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, registrationNumber: '' }))).toEqual(['registrationNumber']);
    expect(vehicleDetailsSchema.safeParse({ ...valid, vehicleType: 'bicycle', registrationNumber: '' }).success).toBe(true);
  });
  it('rejects bad registration characters, years and blanks', () => {
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, registrationNumber: 'GR#12' }))).toEqual(['registrationNumber']);
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, year: '1900' }))).toEqual(['year']);
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, year: String(new Date().getFullYear() + 2) }))).toEqual(['year']);
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, year: '21' }))).toEqual(['year']);
    expect(issues(vehicleDetailsSchema.safeParse({ ...valid, make: ' ', model: '', colour: 'x' }))).toEqual(['make', 'model', 'colour']);
  });
});

describe('misc', () => {
  it('parses amounts', () => {
    expect(parseAmount('30')).toBe(30);
    expect(parseAmount('30,5')).toBe(30.5);
    expect(parseAmount('0')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
  });
  it('requires a meaningful support message', () => {
    expect(ticketSchema.safeParse({ category: 'complaint', message: 'bad' }).success).toBe(false);
  });
});
