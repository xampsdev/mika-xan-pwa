/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Pet, Stay, StayStatus } from '@/types/schema';

export type StayDateInput = unknown;

export interface StayTimeLike {
  status: StayStatus;
  checkInDate?: StayDateInput;
  checkOutDate?: StayDateInput;
  /** Legacy / alternative field aliases */
  checkIn?: StayDateInput;
  checkOut?: StayDateInput;
}

export interface HydratedStayPets {
  petIds: string[];
  resolvedPets: Pet[];
  petNames: string[];
  dogCount: number;
  hasMissingPetRecords: boolean;
}

/**
 * Normalizes Firestore Timestamps, serialized { seconds, nanoseconds }, Date instances,
 * epoch numbers, date-only strings ("YYYY-MM-DD"), local datetimes ("YYYY-MM-DDTHH:mm"),
 * and full ISO-8601 strings into a valid local Date object.
 */
export function parseDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Firestore Timestamp instance (has .toDate()) or serialized { seconds / _seconds }
  if (typeof value === 'object') {
    const obj = value as {
      toDate?: () => Date;
      seconds?: number;
      nanoseconds?: number;
      _seconds?: number;
      _nanoseconds?: number;
    };

    if (typeof obj.toDate === 'function') {
      try {
        const d = obj.toDate();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
      } catch {
        return null;
      }
    }

    const rawSeconds =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : null;

    if (rawSeconds !== null && Number.isFinite(rawSeconds)) {
      const rawNanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      const d = new Date(rawSeconds * 1000 + Math.floor(rawNanos / 1e6));
      return Number.isNaN(d.getTime()) ? null : d;
    }

    return null;
  }

  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  // Date-only "YYYY-MM-DD" anchored to local midnight to avoid UTC day shift
  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const [, y, m, d] = dateOnlyMatch;
    return new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
  }

  // Local datetime without timezone offset "YYYY-MM-DDTHH:mm[:ss[.sss]]"
  const localMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/
  );
  if (localMatch) {
    const [, y, m, d, hh, mm, ss, ms] = localMatch;
    return new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss || 0),
      Number((ms || '0').padEnd(3, '0'))
    );
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function getStayCheckInDate(stay: StayTimeLike): Date | null {
  return parseDate(stay.checkInDate ?? stay.checkIn);
}

export function getStayCheckOutDate(stay: StayTimeLike): Date | null {
  return parseDate(stay.checkOutDate ?? stay.checkOut);
}

/**
 * True if a 'pending' or 'active' stay has reached or passed its scheduled check-out timestamp.
 */
export function isStayDueForCompletion(
  stay: StayTimeLike,
  now: Date = new Date()
): boolean {
  if (stay.status !== 'pending' && stay.status !== 'active') return false;
  const checkOut = getStayCheckOutDate(stay);
  if (!checkOut) return false;
  return now.getTime() >= checkOut.getTime();
}

/**
 * True if a 'pending' stay has reached or passed check-in and has not yet reached check-out.
 */
export function isStayDueForActivation(
  stay: StayTimeLike,
  now: Date = new Date()
): boolean {
  if (stay.status !== 'pending') return false;
  if (isStayDueForCompletion(stay, now)) return false;
  const checkIn = getStayCheckInDate(stay);
  if (!checkIn) return false;
  return now.getTime() >= checkIn.getTime();
}

/**
 * Lazy-evaluates effective stay status using normalized timestamps:
 * - 'completed' if already completed OR now >= checkOut
 * - 'active' if status === 'active' (and now < checkOut) OR (status === 'pending' && now >= checkIn && now < checkOut)
 * - 'pending' otherwise for pending stays
 */
export function resolveEffectiveStayStatus(
  stay: StayTimeLike,
  now: Date = new Date()
): StayStatus {
  if (stay.status === 'completed') return 'completed';
  if (isStayDueForCompletion(stay, now)) return 'completed';
  if (stay.status === 'active') return 'active';
  if (isStayDueForActivation(stay, now)) return 'active';
  return stay.status;
}

/**
 * True when a stay should appear in the Admin "Ativos" tab right now.
 */
export function isStayEffectivelyActive(
  stay: StayTimeLike,
  now: Date = new Date()
): boolean {
  return resolveEffectiveStayStatus(stay, now) === 'active';
}

/**
 * True when a stay is still upcoming / pending (check-in not yet reached and not completed).
 */
export function isStayEffectivelyPending(
  stay: StayTimeLike,
  now: Date = new Date()
): boolean {
  return resolveEffectiveStayStatus(stay, now) === 'pending';
}

/**
 * Extracts unique non-empty pet IDs from both multi-dog `stay.petIds` and legacy `stay.petId`.
 */
export function getStayPetIds(
  stay: Pick<Stay, 'petId' | 'petIds'>
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushId = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    ordered.push(cleaned);
  };

  if (Array.isArray(stay.petIds)) {
    stay.petIds.forEach(pushId);
  }
  pushId(stay.petId);

  return ordered;
}

/**
 * Hydrates pet objects, display names, and dogCount for a stay across both `petIds` and `petId`.
 * Never drops a stay if `petId` is absent or if pet documents are still loading / missing.
 */
export function hydrateStayPets(
  stay: Pick<Stay, 'petId' | 'petIds' | 'petNames' | 'dogCount' | 'pricingBreakdown'>,
  petsByIdMap: Map<string, Pet>
): HydratedStayPets {
  const petIds = getStayPetIds(stay);
  const resolvedPets: Pet[] = [];
  const petNames: string[] = [];

  petIds.forEach((id, idx) => {
    const pet = petsByIdMap.get(id);
    if (pet) {
      resolvedPets.push(pet);
      if (pet.nameAndBreed?.trim()) {
        petNames.push(pet.nameAndBreed.trim());
      } else if (stay.petNames?.[idx]?.trim()) {
        petNames.push(stay.petNames[idx].trim());
      }
    } else if (stay.petNames?.[idx]?.trim()) {
      petNames.push(stay.petNames[idx].trim());
    }
  });

  // Include any cached petNames if petIds was empty or had fewer entries
  if (Array.isArray(stay.petNames)) {
    stay.petNames.forEach((cachedName) => {
      const cleaned = cachedName?.trim();
      if (cleaned && !petNames.includes(cleaned)) {
        petNames.push(cleaned);
      }
    });
  }

  const dogCount = Math.max(
    typeof stay.dogCount === 'number' && stay.dogCount > 0 ? stay.dogCount : 0,
    typeof stay.pricingBreakdown?.dogCount === 'number' && stay.pricingBreakdown.dogCount > 0
      ? stay.pricingBreakdown.dogCount
      : 0,
    petIds.length,
    resolvedPets.length,
    petNames.length,
    1
  );

  const hasMissingPetRecords =
    petIds.length > resolvedPets.length || (petIds.length === 0 && resolvedPets.length === 0);

  if (petNames.length === 0) {
    petNames.push(
      dogCount > 1 ? `${dogCount} pets (carregando ficha...)` : 'Pet (carregando ficha...)'
    );
  }

  return {
    petIds,
    resolvedPets,
    petNames,
    dogCount,
    hasMissingPetRecords,
  };
}

const STATUS_PRIORITY: Record<StayStatus, number> = {
  active: 3,
  pending: 2,
  completed: 1,
};

/**
 * Selects the highest-priority stay for a pet card so a future pending booking
 * never shadows a currently active stay.
 */
export function selectPriorityStayForPet<T extends StayTimeLike>(
  existing: T | undefined,
  candidate: T,
  now: Date = new Date()
): T {
  if (!existing) return candidate;

  const existingStatus = resolveEffectiveStayStatus(existing, now);
  const candidateStatus = resolveEffectiveStayStatus(candidate, now);

  if (STATUS_PRIORITY[candidateStatus] !== STATUS_PRIORITY[existingStatus]) {
    return STATUS_PRIORITY[candidateStatus] > STATUS_PRIORITY[existingStatus]
      ? candidate
      : existing;
  }

  const existingIn = getStayCheckInDate(existing)?.getTime() ?? 0;
  const candidateIn = getStayCheckInDate(candidate)?.getTime() ?? 0;

  if (candidateStatus === 'pending') {
    // Prefer earliest upcoming pending check-in
    if (existingIn === 0) return candidate;
    if (candidateIn === 0) return existing;
    return candidateIn < existingIn ? candidate : existing;
  }

  if (candidateStatus === 'active') {
    // Prefer earliest check-out among active stays
    const existingOut = getStayCheckOutDate(existing)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const candidateOut = getStayCheckOutDate(candidate)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return candidateOut < existingOut ? candidate : existing;
  }

  // Completed: prefer most recent check-in
  return candidateIn > existingIn ? candidate : existing;
}

/**
 * Formats a stay timestamp into compact Brazilian date + time ("DD/MM/YYYY às HH:mm").
 */
export function formatStayDateTimeShort(value: unknown): string {
  const date = parseDate(value);
  if (!date) return 'Data não informada';

  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');

  return `${dd}/${mm}/${yyyy} às ${hh}:${min}`;
}
