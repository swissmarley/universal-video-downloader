/**
 * Helpers for building SourceAssessments, shared by the detectors and the inspector.
 */
import { toUserError, UvdError, userError, type ErrorCode } from '../shared/errors';
import type { SourceAssessment, UserError } from '../shared/types';

/** Failures that say something definitive about the source itself. */
const DEFINITIVE: ReadonlySet<string> = new Set<ErrorCode>([
  'PROTECTED',
  'ENCRYPTED',
  'LIVE',
  'UNSUPPORTED_FORMAT',
  'UNSUPPORTED_CODEC',
  'MALFORMED_MANIFEST',
  'TOO_LARGE',
  'MISSING_SEGMENTS',
  'PRIVATE_NETWORK',
  'UNSAFE_URL',
  'INVALID_URL',
]);

export function emptyAssessment(): SourceAssessment {
  return { downloadability: 'investigate', formats: [], conversionRequired: false, verified: false, warnings: [], childUrls: [] };
}

/**
 * Converts a failure into an assessment. Definitive failures (DRM, encryption, live…)
 * make the source unsupported; transient or access-related ones only mean it could not
 * be checked, so it stays "investigate" with the reason attached.
 */
export function assessmentFromError(error: unknown, base: Partial<SourceAssessment> = {}): SourceAssessment {
  const user: UserError = error instanceof UvdError ? toUserError(error) : isUserErrorLike(error) ? error : toUserError(error);
  const definitive = DEFINITIVE.has(user.code);
  const assessment: SourceAssessment = {
    ...emptyAssessment(),
    ...base,
    downloadability: definitive ? 'unsupported' : 'investigate',
    formats: [],
    defaultFormatId: undefined,
    reason: user.message,
    verified: definitive,
  };
  if (user.suggestion) assessment.suggestion = user.suggestion;
  if (user.code === 'PROTECTED' || user.code === 'ENCRYPTED') assessment.isProtected = true;
  if (user.code === 'LIVE') assessment.isLive = true;
  return assessment;
}

function isUserErrorLike(value: unknown): value is UserError {
  return typeof value === 'object' && value !== null && !(value instanceof Error) && typeof (value as UserError).code === 'string' && typeof (value as UserError).message === 'string';
}

/** An assessment that is unsupported for the given reason, whatever the code's usual severity. */
export function unsupported(code: ErrorCode, overrides: Partial<Omit<UserError, 'code'>> = {}, base: Partial<SourceAssessment> = {}): SourceAssessment {
  return { ...assessmentFromError(userError(code, overrides), base), downloadability: 'unsupported', verified: true };
}
