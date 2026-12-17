/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unavailable / closed calendar dates (local YYYY-MM-DD keys).
 * Bookings overlapping any date in this set are blocked in client flows.
 */
export const BLOCKED_DATES = new Set<string>([
  '2027-01-23',
  '2027-01-24',
  '2027-01-25',
]);

export const BLOCKED_DATES_ERROR = 'Agenda fechada para este período.';

/**
 * Formats a Date into a local YYYY-MM-DD string without UTC timezone drift.
 */
export function toLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parses a "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm..." string into a local midnight Date.
 */
export function parseLocalDateOnly(dateStr: string | undefined | null): Date | null {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

/**
 * Iterates day-by-day from `checkIn` through `checkOut` (inclusive, using local calendar dates)
 * and returns `true` if any day overlaps `BLOCKED_DATES` (including stays spanning across blocked dates).
 */
export function hasBlockedDateInRange(checkIn: Date, checkOut: Date): boolean {
  if (
    !(checkIn instanceof Date) ||
    !(checkOut instanceof Date) ||
    Number.isNaN(checkIn.getTime()) ||
    Number.isNaN(checkOut.getTime())
  ) {
    return false;
  }

  const startDay = new Date(
    checkIn.getFullYear(),
    checkIn.getMonth(),
    checkIn.getDate(),
    0,
    0,
    0,
    0
  );
  const endDay = new Date(
    checkOut.getFullYear(),
    checkOut.getMonth(),
    checkOut.getDate(),
    0,
    0,
    0,
    0
  );

  if (endDay.getTime() < startDay.getTime()) {
    return false;
  }

  const cursor = new Date(startDay.getTime());
  while (cursor.getTime() <= endDay.getTime()) {
    if (BLOCKED_DATES.has(toLocalDateKey(cursor))) {
      return true;
    }
    cursor.setDate(cursor.getDate() + 1);
  }

  return false;
}

/**
 * Validates client-selected check-in / check-out date strings against `BLOCKED_DATES`.
 * Catches individual blocked dates immediately and full-range overlaps once both dates are chosen.
 */
export function validateBookingAvailability(
  checkInDate: string,
  checkOutDate: string
): {
  isAvailable: boolean;
  checkInBlocked: boolean;
  checkOutBlocked: boolean;
  error: string | null;
} {
  const start = parseLocalDateOnly(checkInDate);
  const end = parseLocalDateOnly(checkOutDate);

  const checkInBlocked = Boolean(start && BLOCKED_DATES.has(toLocalDateKey(start)));
  const checkOutBlocked = Boolean(end && BLOCKED_DATES.has(toLocalDateKey(end)));

  if (start && end) {
    const overlaps = checkInBlocked || checkOutBlocked || hasBlockedDateInRange(start, end);
    return {
      isAvailable: !overlaps,
      checkInBlocked: overlaps,
      checkOutBlocked: overlaps,
      error: overlaps ? BLOCKED_DATES_ERROR : null,
    };
  }

  const singleBlocked = checkInBlocked || checkOutBlocked;
  return {
    isAvailable: !singleBlocked,
    checkInBlocked,
    checkOutBlocked,
    error: singleBlocked ? BLOCKED_DATES_ERROR : null,
  };
}
