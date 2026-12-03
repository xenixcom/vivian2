
/**
 * Recorder error definitions and normalization.
 *
 * Native platforms return:
 *   { code: RecorderErrorCode, detail?: string }
 *
 * Standard numeric codes and messages are defined here.
 *
 * Code format: abcd
 *   a  = module (2 = Recorder)
 *   b  = category
 *   cd = sequence (01..99)
 *
 * Categories:
 *   21xx Lifecycle & State
 *   22xx Permission & Security
 *   23xx Hardware & Device
 *   24xx Storage & FileSystem
 *   25xx Network & Transport (reserved)
 *   26xx Processing & Codec
 *   27xx OS & Resource
 *   28xx Policy & Quota
 *   29xx Unknown & External
 */

// ============================================================
// 1. Error Definitions
// ============================================================

export const RECORDER_ERRORS = {
  // 21xx: Lifecycle & State
  INVALID_STATE: {
    numCode: 2101,
    message: 'Recorder is in an invalid state for this operation.',
  },
  INVALID_OPTIONS: {
    numCode: 2102,
    message: 'Recorder options are invalid.',
  },

  // 22xx: Permission & Security
  PERMISSION_DENIED: {
    numCode: 2201,
    message: 'Microphone permission was denied.',
  },
  PERMISSION_UNKNOWN: {
    numCode: 2202,
    message: 'Microphone permission state is unknown.',
  },
  INSECURE_CONTEXT: {
    numCode: 2203,
    message: 'Audio recording requires a secure context (HTTPS).',
  },

  // 23xx: Hardware & Device
  MICROPHONE_UNAVAILABLE: {
    numCode: 2301,
    message: 'Microphone is unavailable.',
  },
  DEVICE_DISCONNECTED: {
    numCode: 2302,
    message: 'Microphone device was disconnected during recording.',
  },

  // 24xx: Storage & FileSystem
  STORAGE_FULL: {
    numCode: 2401,
    message: 'Insufficient storage space to save the recording.',
  },
  FILE_WRITE_FAILED: {
    numCode: 2402,
    message: 'Failed to write recording data to storage.',
  },

  // 25xx: Network & Transport (reserved)

  // 26xx: Processing & Codec
  RECORDING_FAILED: {
    numCode: 2601,
    message: 'Recording failed.',
  },
  ENCODING_FAILED: {
    numCode: 2602,
    message: 'Recording could not be encoded.',
  },
  UNSUPPORTED_FORMAT: {
    numCode: 2603,
    message: 'Requested audio output format is not supported.',
  },

  // 27xx: OS & Resource
  AUDIO_INTERRUPTED: {
    numCode: 2701,
    message: 'Recording was interrupted by the system.',
  },
  BACKGROUND_RESTRICTED: {
    numCode: 2702,
    message: 'Recording was stopped due to OS background execution restrictions.',
  },

  // 28xx: Policy & Quota
  LIMIT_REACHED: {
    numCode: 2801,
    message: 'Maximum recording duration reached.',
  },
  MAX_SUSPEND_REACHED: {
    numCode: 2802,
    message: 'Maximum paused duration reached.',
  },
  MIN_DURATION_NOT_REACHED: {
    numCode: 2803,
    message: 'Recording did not meet the minimum required duration.',
  },

  // 29xx: Unknown & External
  UNKNOWN: {
    numCode: 2999,
    message: 'An unknown recorder error occurred.',
  },
} as const;

export type RecorderErrorCode = keyof typeof RECORDER_ERRORS;

// ============================================================
// 2. Error Results
// ============================================================

/**
 * Minimal error payload emitted by native implementations.
 */
export interface RecorderRawErrorResult {
  code: RecorderErrorCode;
  detail?: string;
}

/**
 * Normalized error representation for application code.
 */
export interface RecorderErrorResult {
  code: RecorderErrorCode;
  numCode: number;
  message: string;
  detail?: string;
}

// ============================================================
// 3. Recorder Error
// ============================================================

export class RecorderError extends Error {
  public readonly code: RecorderErrorCode;
  public readonly numCode: number;
  public readonly detail?: string;

  constructor(code: RecorderErrorCode, detail?: string) {
    const spec = RECORDER_ERRORS[code];

    super(
      detail
        ? `${spec.message} (${detail})`
        : spec.message,
    );

    this.name = 'RecorderError';
    this.code = code;
    this.numCode = spec.numCode;
    this.detail = detail;
  }

  public toResult(): RecorderErrorResult {
    return createErrorResult(this.code, this.detail);
  }
}

// ============================================================
// 4. Browser Error Mapping
// ============================================================

/**
 * Map browser exceptions only when the cause is
 * sufficiently identifiable from the error name.
 *
 * Ambiguous errors fall back to UNKNOWN.
 */
const DOM_ERROR_MAP: Readonly<Record<string, RecorderErrorCode>> = {
  NotAllowedError: 'PERMISSION_DENIED',
  PermissionDeniedError: 'PERMISSION_DENIED',

  NotFoundError: 'MICROPHONE_UNAVAILABLE',
  DevicesNotFoundError: 'MICROPHONE_UNAVAILABLE',
  NotReadableError: 'MICROPHONE_UNAVAILABLE',
  TrackStartError: 'MICROPHONE_UNAVAILABLE',

  QuotaExceededError: 'STORAGE_FULL',

  OverconstrainedError: 'INVALID_OPTIONS',
  NotSupportedError: 'UNSUPPORTED_FORMAT',
  InvalidStateError: 'INVALID_STATE',
};

// ============================================================
// 5. Helpers
// ============================================================

function isRecorderErrorCode(
  value: unknown,
): value is RecorderErrorCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(
      RECORDER_ERRORS,
      value,
    )
  );
}

function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function createErrorResult(
  code: RecorderErrorCode,
  detail?: string,
): RecorderErrorResult {
  const spec = RECORDER_ERRORS[code];

  return {
    code,
    numCode: spec.numCode,
    message: spec.message,
    ...(detail ? { detail } : {}),
  };
}

// ============================================================
// 6. Normalize Errors
// ============================================================

/**
 * Convert native, browser, or application errors
 * into a standard RecorderErrorResult.
 *
 * Resolution priority:
 *   1. RecorderError instance
 *   2. Explicit Recorder error code
 *   3. Known browser exception name
 *   4. UNKNOWN
 *
 * Preserve diagnostic details whenever available.
 */
export function parseRecorderError(
  err: unknown,
): RecorderErrorResult {
  if (err instanceof RecorderError) {
    return err.toResult();
  }

  if (typeof err === 'string') {
    return createErrorResult(
      'UNKNOWN',
      getNonEmptyString(err),
    );
  }

  if (typeof err !== 'object' || err === null) {
    return createErrorResult('UNKNOWN');
  }

  const raw = err as {
    code?: unknown;
    name?: unknown;
    detail?: unknown;
    message?: unknown;
  };

  const explicitCode = isRecorderErrorCode(raw.code)
    ? raw.code
    : undefined;

  const browserCode =
    typeof raw.name === 'string'
      ? DOM_ERROR_MAP[raw.name]
      : undefined;

  const code = explicitCode ?? browserCode ?? 'UNKNOWN';

  const detail =
    getNonEmptyString(raw.detail) ??
    getNonEmptyString(raw.message);

  return createErrorResult(code, detail);
}
