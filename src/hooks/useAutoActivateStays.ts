/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import {
  db,
  collection,
  query,
  where,
  getDocs,
  doc,
  updateDoc,
  writeBatch,
  serverTimestamp,
  deepCleanUndefined,
} from '@/lib/firebase';
import type { Stay, StayStatus } from '@/types/schema';
import {
  parseDate,
  isStayDueForCompletion,
  isStayDueForActivation,
  resolveEffectiveStayStatus,
} from '@/utils/stayFiltering';

export const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const FIRESTORE_BATCH_LIMIT = 450;
const SWEEPABLE_STATUSES: StayStatus[] = ['pending', 'active'];

export interface StayStatusTransition {
  stayId: string;
  previousStatus: StayStatus;
  nextStatus: StayStatus;
}

// Re-export normalized date & effective status helpers for backward compatibility
export {
  parseDate,
  parseDate as parseStayDateTime,
  isStayDueForCompletion,
  isStayDueForActivation,
  resolveEffectiveStayStatus,
};

/**
 * Queries Firestore `stays` where `status` is `'pending'` or `'active'`, compares normalized
 * `now` against `checkInDate`/`checkIn` and `checkOutDate`/`checkOut`, and persists ONLY changed
 * statuses via `updateDoc` (single) or `writeBatch` (multiple).
 */
export async function sweepAndAutoTransitionStays(
  now: Date = new Date()
): Promise<StayStatusTransition[]> {
  const sweepQuery = query(
    collection(db, 'stays'),
    where('status', 'in', SWEEPABLE_STATUSES)
  );
  const snapshot = await getDocs(sweepQuery);

  const transitions: StayStatusTransition[] = [];
  snapshot.forEach((docSnap: any) => {
    const data = docSnap.data() as Partial<Stay> & { checkIn?: unknown; checkOut?: unknown };
    const previousStatus = data?.status as StayStatus | undefined;
    if (previousStatus !== 'pending' && previousStatus !== 'active') return;

    const nextStatus = resolveEffectiveStayStatus(
      {
        status: previousStatus,
        checkInDate: data?.checkInDate,
        checkOutDate: data?.checkOutDate,
        checkIn: data?.checkIn,
        checkOut: data?.checkOut,
      },
      now
    );

    if (nextStatus !== previousStatus) {
      transitions.push({
        stayId: docSnap.id,
        previousStatus,
        nextStatus,
      });
    }
  });

  if (transitions.length === 0) {
    return [];
  }

  if (transitions.length === 1) {
    const only = transitions[0];
    await updateDoc(
      doc(db, 'stays', only.stayId),
      deepCleanUndefined({
        status: only.nextStatus,
        updatedAt: serverTimestamp(),
      })
    );
    return transitions;
  }

  // Chunk into Firestore batch limits (<500 ops per commit)
  for (let i = 0; i < transitions.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = transitions.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = writeBatch(db);
    chunk.forEach(({ stayId, nextStatus }) => {
      batch.update(
        doc(db, 'stays', stayId),
        deepCleanUndefined({
          status: nextStatus,
          updatedAt: serverTimestamp(),
        })
      );
    });
    await batch.commit();
  }

  return transitions;
}

/**
 * Backward-compatible alias returning IDs of stays transitioned to 'active'.
 */
export async function sweepAndAutoActivatePendingStays(
  now: Date = new Date()
): Promise<string[]> {
  const transitions = await sweepAndAutoTransitionStays(now);
  return transitions
    .filter((t) => t.nextStatus === 'active')
    .map((t) => t.stayId);
}

export interface UseAutoActivateStaysOptions {
  /** Only executes the sweeper when true (e.g., authenticated Admin session) */
  enabled: boolean;
  /** Periodic sweep cadence in milliseconds (defaults to 5 minutes) */
  intervalMs?: number;
  /** Callback invoked with all status transitions (pending->active, pending/active->completed) */
  onTransitioned?: (transitions: StayStatusTransition[]) => void;
  /** Legacy callback invoked with IDs promoted to 'active' */
  onActivated?: (activatedStayIds: string[]) => void;
}

/**
 * Client-side auto-transition sweeper hook (Spark-plan compatible, zero Cloud Functions).
 * Promotes pending stays to 'active' at check-in and pending/active stays to 'completed' at check-out.
 * Runs immediately upon mount/activation and repeats on the configured interval.
 */
export function useAutoActivateStays({
  enabled,
  intervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  onTransitioned,
  onActivated,
}: UseAutoActivateStaysOptions): void {
  const onTransitionedRef = useRef(onTransitioned);
  const onActivatedRef = useRef(onActivated);
  const inFlightRef = useRef<boolean>(false);

  useEffect(() => {
    onTransitionedRef.current = onTransitioned;
  }, [onTransitioned]);

  useEffect(() => {
    onActivatedRef.current = onActivated;
  }, [onActivated]);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;

    const runSweep = async () => {
      if (inFlightRef.current || cancelled) return;
      inFlightRef.current = true;
      try {
        const transitions = await sweepAndAutoTransitionStays(new Date());
        if (!cancelled && transitions.length > 0) {
          onTransitionedRef.current?.(transitions);
          const activatedIds = transitions
            .filter((t) => t.nextStatus === 'active')
            .map((t) => t.stayId);
          if (activatedIds.length > 0) {
            onActivatedRef.current?.(activatedIds);
          }
        }
      } catch (err) {
        console.warn('Auto-transition stays sweep warning:', err);
      } finally {
        inFlightRef.current = false;
      }
    };

    runSweep();
    const intervalId = window.setInterval(runSweep, intervalMs);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [enabled, intervalMs]);
}
