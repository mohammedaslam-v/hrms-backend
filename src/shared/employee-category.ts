import { ApiError } from '../utils/api-error';

/**
 * Valid business/brand categories for an employee, independent of functional
 * department and portal role.
 */
export const EMPLOYEE_CATEGORIES = ['Bambinos', 'Zing', 'Archways'] as const;

export type EmployeeCategory = (typeof EMPLOYEE_CATEGORIES)[number];

const CANONICAL_BY_LOWER = new Map<string, EmployeeCategory>(
  EMPLOYEE_CATEGORIES.map((c) => [c.toLowerCase(), c]),
);

/**
 * Validates and normalizes an incoming category value on writes.
 * - `undefined` means the field was omitted on a partial update.
 * - `null` or blank string clears the category.
 * - Valid names match case-insensitively and return canonical casing.
 */
export function parseEmployeeCategory(value: unknown): EmployeeCategory | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw ApiError.badRequest(`Category must be one of: ${EMPLOYEE_CATEGORIES.join(', ')}.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  const canonical = CANONICAL_BY_LOWER.get(trimmed.toLowerCase());
  if (!canonical) {
    throw ApiError.badRequest(`Category must be one of: ${EMPLOYEE_CATEGORIES.join(', ')}.`);
  }
  return canonical;
}

/** Normalizes a category read from the database without throwing on legacy/unexpected values. */
export function readEmployeeCategory(value: unknown): EmployeeCategory | string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return CANONICAL_BY_LOWER.get(trimmed.toLowerCase()) ?? trimmed;
}
