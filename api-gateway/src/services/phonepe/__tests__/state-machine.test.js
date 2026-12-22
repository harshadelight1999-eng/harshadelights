const {
  transitionPayment,
  transitionRefund,
  normalizePhonePePaymentState,
  normalizePhonePeRefundState
} = require('../state-machine');

describe('PhonePe state machine', () => {
  test('allows forward payment transitions only and treats same state as a no-op', () => {
    expect(transitionPayment('INITIATED', 'CREATED')).toEqual({ changed: true, state: 'CREATED' });
    expect(transitionPayment('CREATED', 'PENDING')).toEqual({ changed: true, state: 'PENDING' });
    expect(transitionPayment('PENDING', 'COMPLETED')).toEqual({ changed: true, state: 'COMPLETED' });
    expect(transitionPayment('PENDING', 'FAILED')).toEqual({ changed: true, state: 'FAILED' });
    expect(transitionPayment('PENDING', 'EXPIRED')).toEqual({ changed: true, state: 'EXPIRED' });
    expect(transitionPayment('COMPLETED', 'COMPLETED')).toEqual({ changed: false, state: 'COMPLETED' });
  });

  test('rejects backward and post-terminal payment transitions', () => {
    expect(() => transitionPayment('COMPLETED', 'FAILED')).toThrow(/cannot move from COMPLETED to FAILED/);
    expect(() => transitionPayment('FAILED', 'COMPLETED')).toThrow(/cannot move/);
    expect(() => transitionPayment('EXPIRED', 'COMPLETED')).toThrow(/cannot move/);
    expect(() => transitionPayment('CREATED', 'INITIATED')).toThrow(/cannot move/);
    expect(() => transitionPayment('PENDING', 'BANANA')).toThrow(/Unknown target/);
  });

  test('refund: PENDING can move once to COMPLETED or FAILED; terminal states are final', () => {
    expect(transitionRefund('PENDING', 'COMPLETED')).toEqual({ changed: true, state: 'COMPLETED' });
    expect(transitionRefund('PENDING', 'FAILED')).toEqual({ changed: true, state: 'FAILED' });
    expect(transitionRefund('FAILED', 'FAILED')).toEqual({ changed: false, state: 'FAILED' });
    expect(() => transitionRefund('COMPLETED', 'FAILED')).toThrow(/cannot move/);
    expect(() => transitionRefund('FAILED', 'COMPLETED')).toThrow(/cannot move/);
  });

  test('normalizes vendor states and rejects unknown values', () => {
    expect(normalizePhonePePaymentState('PENDING')).toBe('PENDING');
    expect(normalizePhonePePaymentState('CREATED')).toBe('PENDING');
    expect(normalizePhonePePaymentState('COMPLETED')).toBe('COMPLETED');
    expect(normalizePhonePePaymentState('FAILED')).toBe('FAILED');
    expect(() => normalizePhonePePaymentState('SOMETHING_ELSE')).toThrow(/Unexpected PhonePe payment state/);

    expect(normalizePhonePeRefundState('CONFIRMED')).toBe('PENDING');
    expect(normalizePhonePeRefundState('PENDING')).toBe('PENDING');
    expect(normalizePhonePeRefundState('COMPLETED')).toBe('COMPLETED');
    expect(normalizePhonePeRefundState('FAILED')).toBe('FAILED');
  });
});
