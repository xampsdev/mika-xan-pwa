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

export const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const FIRESTORE_BATCH_LIMIT = 450;

/**
 * Parses a stay check-in/check-out date string into a local Date instance.
 * Date-only values ("YYYY-MM-DD") are anchored to 00:00:00 local time to prevent UTC drift.
 */
export function parseStayDateTime(isoStr: string | undefined | null): Date | null {
  if (!isoStr || typeof isoStr !== 'string') return null;
  const trimmed = isoStr.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0);
  }

  const localMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?$/
  );
  if (localMatch) {
    const [, y, m, d, hh, mm, ss] = localMatch;
    return new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss || 0),
      0
    );
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Returns true if a stay is currently 'pending' and its check-in timestamp has been reached or passed.
 */
export function isStayDueForActivation(
  stay: Pick<Stay, 'status' | 'checkInDate'>,
  now: Date = new Date()
): boolean {
  if (stay.status !== 'pending') return false;
  const checkIn = parseStayDateTime(stay.checkInDate);
  if (!checkIn) return false;
  return now.getTime() >= checkIn.getTime();
}

/**
 * Lazy-evaluates the display status of a stay without requiring a Firestore write first.
 * Pending stays whose check-in time has arrived are evaluated as 'active'.
 */
export function resolveEffectiveStayStatus(
  stay: Pick<Stay, 'status' | 'checkInDate'>,
  now: Date = new Date()
): StayStatus {
  if (isStayDueForActivation(stay, now)) {
    return 'active';
  }
  return stay.status;
}

/**
 * Queries Firestore `stays` where `status == 'pending'`, identifies records where `now >= checkInDate`,
 * and promotes them to `status: 'active'` using `updateDoc` (single) or `writeBatch` (multiple).
 */
export async function sweepAndAutoActivatePendingStays(
  now: Date = new Date()
): Promise<string[]> {
  const pendingQuery = query(collection(db, 'stays'), where('status', '==', 'pending'));
  const snapshot = await getDocs(pendingQuery);

  const dueStayIds: string[] = [];
  snapshot.forEach((docSnap: any) => {
    const data = docSnap.data() as Partial<Stay>;
    if (
      isStayDueForActivation(
        { status: (data?.status as StayStatus) || 'pending', checkInDate: data?.checkInDate || '' },
        now
      )
    ) {
      dueStayIds.push(docSnap.id);
    }
  });

  if (dueStayIds.length === 0) {
    return [];
  }

  const updatePayload = deepCleanUndefined({
    status: 'active' as StayStatus,
    updatedAt: serverTimestamp(),
  });

  if (dueStayIds.length === 1) {
    await updateDoc(doc(db, 'stays', dueStayIds[0]), updatePayload);
    return dueStayIds;
  }

  // Chunk into Firestore batch limits (<500 ops per commit)
  for (let i = 0; i < dueStayIds.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = dueStayIds.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = writeBatch(db);
    chunk.forEach((stayId) => {
      batch.update(doc(db, 'stays', stayId), updatePayload);
    });
    await batch.commit();
  }

  return dueStayIds;
}

export interface UseAutoActivateStaysOptions {
  /** Only executes the sweeper when true (e.g., authenticated Admin session) */
  enabled: boolean;
  /** Periodic sweep cadence in milliseconds (defaults to 5 minutes) */
  intervalMs?: number;
  /** Callback invoked immediately after pending stays are promoted to active */
  onActivated?: (activatedStayIds: string[]) => void;
}

/**
 * Client-side sweeper hook (Spark-plan compatible, zero Cloud Functions).
 * Runs immediately upon mount/activation and repeats on the configured interval.
 */
export function useAutoActivateStays({
  enabled,
  intervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  onActivated,
}: UseAutoActivateStaysOptions): void {
  const onActivatedRef = useRef(onActivated);
  const inFlightRef = useRef<boolean>(false);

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
        const activatedIds = await sweepAndAutoActivatePendingStays(new Date());
        if (!cancelled && activatedIds.length > 0) {
          onActivatedRef.current?.(activatedIds);
        }
      } catch (err) {
        console.warn('Auto-activate stays sweep warning:', err);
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
