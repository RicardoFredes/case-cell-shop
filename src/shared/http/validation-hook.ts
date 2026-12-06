import type { ZodError } from 'zod';
import { ValidationError } from '@/shared/errors/index.js';

/** Turns zod issues into a 422 `ValidationError` with one entry per field (`items.0.quantity`). */
export function toValidationError(error: ZodError): ValidationError {
  return new ValidationError(
    'Um ou mais campos são inválidos.',
    error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
  );
}

/**
 * Default validation hook for every route (body, query, params, headers). A route that needs a different
 * status for one target declares its own hook and delegates the rest here.
 */
export function validationHook(result: { success: true } | { success: false; error: ZodError }): void {
  if (!result.success) throw toValidationError(result.error);
}
