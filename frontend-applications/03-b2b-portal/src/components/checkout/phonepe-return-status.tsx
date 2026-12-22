'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  PhonePeRequestError,
  describePaymentState,
  fetchPhonePePaymentStatus,
  formatPaise,
  type PhonePePaymentView
} from '@/lib/phonepe';

const POLL_INTERVAL_MS = 2500;
const MAX_AUTO_POLLS = 36; // ~90 seconds, then manual "Check again"

interface PhonePeReturnStatusProps {
  merchantOrderId: string;
  pollIntervalMs?: number;
  maxAutoPolls?: number;
}

export function PhonePeReturnStatus({
  merchantOrderId,
  pollIntervalMs = POLL_INTERVAL_MS,
  maxAutoPolls = MAX_AUTO_POLLS
}: PhonePeReturnStatusProps) {
  const [payment, setPayment] = useState<PhonePePaymentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [autoPollingDone, setAutoPollingDone] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attemptsRef = useRef(0);
  const cancelledRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const checkStatus = useCallback(
    async (isAuto: boolean) => {
      if (!merchantOrderId) return;
      if (isAuto) attemptsRef.current += 1;
      setChecking(true);
      try {
        const result = await fetchPhonePePaymentStatus(merchantOrderId);
        if (cancelledRef.current) return;
        setPayment(result);
        setError(null);
        if (result.state !== 'PENDING') {
          clearTimer();
        } else if (isAuto && attemptsRef.current >= maxAutoPolls) {
          clearTimer();
          setAutoPollingDone(true);
        }
      } catch (statusError) {
        if (cancelledRef.current) return;
        if (statusError instanceof PhonePeRequestError) {
          setError(statusError.message);
        } else {
          setError('Could not load the payment status. Please check again.');
        }
      } finally {
        if (!cancelledRef.current) setChecking(false);
      }
    },
    [merchantOrderId, clearTimer, maxAutoPolls]
  );

  useEffect(() => {
    cancelledRef.current = false;
    attemptsRef.current = 0;
    setAutoPollingDone(false);
    if (!merchantOrderId) return undefined;

    checkStatus(true);
    timerRef.current = setInterval(() => checkStatus(true), pollIntervalMs);

    return () => {
      cancelledRef.current = true;
      clearTimer();
    };
  }, [merchantOrderId, pollIntervalMs, checkStatus, clearTimer]);

  const handleCheckAgain = () => {
    attemptsRef.current = 0;
    setAutoPollingDone(false);
    clearTimer();
    checkStatus(false).then(() => {
      if (!cancelledRef.current) {
        timerRef.current = setInterval(() => checkStatus(true), pollIntervalMs);
      }
    });
  };

  if (!merchantOrderId) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Missing payment reference</CardTitle>
          <CardDescription>This page needs the merchantOrderId that PhonePe sent back.</CardDescription>
        </CardHeader>
        <CardContent>
          <Link href="/checkout/phonepe">
            <Button>Start a new PhonePe payment</Button>
          </Link>
        </CardContent>
      </Card>
    );
  }

  const state = payment ? payment.state : null;
  const guidance = state ? describePaymentState(state) : null;
  const stillWaiting = !payment && !error;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {state === 'COMPLETED' && <CheckCircle2 className="h-5 w-5 text-green-600" />}
          {state === 'FAILED' || state === 'EXPIRED' ? <XCircle className="h-5 w-5 text-red-600" /> : null}
          {(state === 'PENDING' || stillWaiting) && <Clock className="h-5 w-5 text-yellow-600" />}
          {guidance ? guidance.title : 'Checking payment status'}
        </CardTitle>
        <CardDescription>
          Reference: <span className="font-mono">{merchantOrderId}</span>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {stillWaiting && (
          <p className="text-sm text-gray-600 flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Confirming with the payment server...
          </p>
        )}

        {error && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {payment && guidance && (
          <>
            <div
              className={
                guidance.tone === 'success'
                  ? 'rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800'
                  : guidance.tone === 'pending'
                    ? 'rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3 text-sm text-yellow-800'
                    : 'rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700'
              }
            >
              {guidance.message}
            </div>

            <div className="rounded-lg border bg-gray-50 px-4 py-3 text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-gray-600">Amount</span>
                <span className="font-semibold">{formatPaise(payment.amountPaise)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">Order</span>
                <span className="font-mono">{payment.orderId}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">Payment state</span>
                <span className="font-mono">{payment.state}</span>
              </div>
              {payment.failureReason && (
                <div className="flex justify-between">
                  <span className="text-gray-600">Reason</span>
                  <span className="font-mono">{payment.failureReason}</span>
                </div>
              )}
            </div>
          </>
        )}

        {state === 'PENDING' && autoPollingDone && !error && (
          <p className="text-sm text-gray-600 flex items-center gap-1">
            <AlertTriangle className="h-4 w-4 text-yellow-600" /> Automatic checking paused. PhonePe may still be
            processing. Check again in a moment.
          </p>
        )}

        <div className="flex flex-wrap gap-3">
          {(state === 'PENDING' || error || stillWaiting) && (
            <Button type="button" variant="outline" onClick={handleCheckAgain} disabled={checking}>
              {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
              Check again
            </Button>
          )}

          {guidance && guidance.canRetry && (
            <Link href="/checkout/phonepe">
              <Button type="button">Start a new payment</Button>
            </Link>
          )}
          {state === 'COMPLETED' && (
            <Link href="/orders">
              <Button type="button">Go to orders</Button>
            </Link>
          )}
        </div>

        <p className="text-xs text-gray-500">
          This page shows only the status confirmed by our server. It does not trust values in the page address.
        </p>
      </CardContent>
    </Card>
  );
}
