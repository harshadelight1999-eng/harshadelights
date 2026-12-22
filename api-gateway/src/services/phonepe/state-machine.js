/**
 * Strict state machines for PhonePe payments and refunds.
 *
 * Payment states (internal):
 *   INITIATED   record saved, PhonePe create call not confirmed yet
 *   CREATED     PhonePe accepted the order and returned a checkout URL
 *   PENDING     customer has started paying / status is undecided
 *   COMPLETED   verified paid (webhook or status API)
 *   FAILED      verified failed
 *   EXPIRED     order expired unpaid
 *
 * Refund states:
 *   PENDING -> COMPLETED | FAILED  (terminal)
 */

const { PhonePeError, CODES } = require('./errors');

const PAYMENT_STATES = Object.freeze({
  INITIATED: 'INITIATED',
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED'
});

const REFUND_STATES = Object.freeze({
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
});

const PAYMENT_TRANSITIONS = Object.freeze({
  INITIATED: ['CREATED', 'PENDING', 'COMPLETED', 'FAILED', 'EXPIRED'],
  CREATED: ['PENDING', 'COMPLETED', 'FAILED', 'EXPIRED'],
  PENDING: ['COMPLETED', 'FAILED', 'EXPIRED'],
  COMPLETED: [],
  FAILED: [],
  EXPIRED: []
});

const REFUND_TRANSITIONS = Object.freeze({
  PENDING: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: []
});

const OPEN_PAYMENT_STATES = Object.freeze([PAYMENT_STATES.INITIATED, PAYMENT_STATES.CREATED, PAYMENT_STATES.PENDING]);

function isTerminalPaymentState(state) {
  return state === PAYMENT_STATES.COMPLETED || state === PAYMENT_STATES.FAILED || state === PAYMENT_STATES.EXPIRED;
}

function isOpenPaymentState(state) {
  return OPEN_PAYMENT_STATES.includes(state);
}

function canTransitionPayment(from, to) {
  if (!PAYMENT_TRANSITIONS[from]) return false;
  if (from === to) return false;
  return PAYMENT_TRANSITIONS[from].includes(to);
}

/**
 * Validate a payment transition.
 * - same state -> { changed: false, state } (idempotent no-op)
 * - allowed move -> { changed: true, state: to }
 * - anything else (including a late webhook trying to move a terminal state)
 *   -> throws PHONEPE_INVALID_STATE_TRANSITION
 */
function transitionPayment(from, to) {
  if (!PAYMENT_STATES[from] && !Object.values(PAYMENT_STATES).includes(from)) {
    throw new PhonePeError(CODES.INVALID_TRANSITION, `Unknown payment state: ${from}`, {
      httpStatus: 500,
      details: { from, to }
    });
  }
  if (!Object.values(PAYMENT_STATES).includes(to)) {
    throw new PhonePeError(CODES.INVALID_TRANSITION, `Unknown target payment state: ${to}`, {
      httpStatus: 500,
      details: { from, to }
    });
  }
  if (from === to) {
    return { changed: false, state: from };
  }
  if (!canTransitionPayment(from, to)) {
    throw new PhonePeError(
      CODES.INVALID_TRANSITION,
      `Payment state cannot move from ${from} to ${to}`,
      { httpStatus: 409, details: { from, to } }
    );
  }
  return { changed: true, state: to };
}

function canTransitionRefund(from, to) {
  if (!REFUND_TRANSITIONS[from]) return false;
  if (from === to) return false;
  return REFUND_TRANSITIONS[from].includes(to);
}

function transitionRefund(from, to) {
  if (from === to) {
    return { changed: false, state: from };
  }
  if (!canTransitionRefund(from, to)) {
    throw new PhonePeError(
      CODES.INVALID_TRANSITION,
      `Refund state cannot move from ${from} to ${to}`,
      { httpStatus: 409, details: { from, to } }
    );
  }
  return { changed: true, state: to };
}

/**
 * Map PhonePe order states to our states.
 * CREATED is treated as PENDING (undecided). Unknown states are rejected.
 */
function normalizePhonePePaymentState(vendorState) {
  const state = String(vendorState || '').toUpperCase();
  if (state === 'PENDING' || state === 'CREATED') return PAYMENT_STATES.PENDING;
  if (state === 'COMPLETED') return PAYMENT_STATES.COMPLETED;
  if (state === 'FAILED') return PAYMENT_STATES.FAILED;
  throw new PhonePeError(CODES.BAD_RESPONSE, `Unexpected PhonePe payment state: ${vendorState}`, {
    httpStatus: 502,
    details: { vendorState }
  });
}

/**
 * Map PhonePe refund states. CONFIRMED means accepted but not yet settled, so
 * it is treated as PENDING (open).
 */
function normalizePhonePeRefundState(vendorState) {
  const state = String(vendorState || '').toUpperCase();
  if (state === 'PENDING' || state === 'CONFIRMED') return REFUND_STATES.PENDING;
  if (state === 'COMPLETED') return REFUND_STATES.COMPLETED;
  if (state === 'FAILED' || state === 'REJECTED') return REFUND_STATES.FAILED;
  throw new PhonePeError(CODES.BAD_RESPONSE, `Unexpected PhonePe refund state: ${vendorState}`, {
    httpStatus: 502,
    details: { vendorState }
  });
}

module.exports = {
  PAYMENT_STATES,
  REFUND_STATES,
  PAYMENT_TRANSITIONS,
  REFUND_TRANSITIONS,
  OPEN_PAYMENT_STATES,
  isTerminalPaymentState,
  isOpenPaymentState,
  canTransitionPayment,
  transitionPayment,
  canTransitionRefund,
  transitionRefund,
  normalizePhonePePaymentState,
  normalizePhonePeRefundState
};
