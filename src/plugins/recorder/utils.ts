/**
 * Deep utility types and plain-object merging.
 *
 * Intended primarily for Recorder configuration objects.
 */

// ============================================================
// 1. Utility Types
// ============================================================

export type DeepRequired<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends object ? DeepRequired<NonNullable<T[K]>> : NonNullable<T[K]>;
};

export type DeepReadonly<T> = {
  readonly [K in keyof T]: T[K] extends object ? DeepReadonly<T[K]> : T[K];
};

export type DeepMutable<T> = {
  -readonly [K in keyof T]: T[K] extends object ? DeepMutable<T[K]> : T[K];
};

// ============================================================
// 2. Plain Object Detection
// ============================================================

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

// ============================================================
// 3. Deep Merge
// ============================================================

/**
 * Merge two plain configuration objects.
 *
 * Rules:
 * - The base object is not modified.
 * - Nested plain objects are merged recursively.
 * - Undefined override values are ignored.
 * - Arrays and non-plain values are replaced, not merged.
 * - Prototype-sensitive property names are ignored.
 *
 * This function performs merging, not option validation.
 */
export function deepMerge<T extends object>(base: T, override?: object): DeepMutable<T> {
  const result: Record<string, unknown> = {};

  const blockedKeys = new Set(['__proto__', 'constructor', 'prototype']);

  // Copy base values.
  for (const [key, value] of Object.entries(base)) {
    if (blockedKeys.has(key)) continue;

    result[key] = isPlainObject(value) ? deepMerge(value) : value;
  }

  if (override === undefined) {
    return result as DeepMutable<T>;
  }

  // Apply override values.
  for (const [key, value] of Object.entries(override)) {
    if (blockedKeys.has(key)) continue;
    if (value === undefined) continue;

    const current = result[key];

    if (isPlainObject(current) && isPlainObject(value)) {
      result[key] = deepMerge(current, value);
    } else if (isPlainObject(value)) {
      result[key] = deepMerge(value);
    } else {
      result[key] = value;
    }
  }

  return result as DeepMutable<T>;
}
