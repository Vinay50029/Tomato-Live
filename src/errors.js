/**
 * Consistent application error class serialized as { error: { code, message, details? } }.
 */
export class AppError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    const body = {
      error: {
        code: this.code,
        message: this.message,
      },
    };
    if (this.details !== undefined) {
      body.error.details = this.details;
    }
    return body;
  }
}

export function formatError(code, message, details) {
  const body = { error: { code, message } };
  if (details !== undefined) {
    body.error.details = details;
  }
  return body;
}
