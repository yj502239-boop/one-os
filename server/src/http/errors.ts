import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, ZodSchema } from 'zod';

export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, message, 'bad_request', details);
export const unauthorized = (message = 'Authentication required') => new AppError(401, message, 'unauthorized');
export const forbidden = (message = 'You do not have permission to perform this action') =>
  new AppError(403, message, 'forbidden');
export const notFound = (message = 'Resource not found') => new AppError(404, message, 'not_found');
export const conflict = (message: string, details?: unknown) => new AppError(409, message, 'conflict', details);
export const unprocessable = (message: string, details?: unknown) => new AppError(422, message, 'validation_error', details);

/** Wrap async route handlers so rejections reach the error middleware. */
export function asyncH(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** Validate a payload with zod and return typed data, or throw a 422. */
export function validate<T>(schema: ZodSchema<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    }));
    throw unprocessable('Validation failed', issues);
  }
  return result.data;
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(422).json({
      error: 'Validation failed',
      code: 'validation_error',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }
  // Translate PostgreSQL constraint errors into client-safe responses.
  const pg = err as { code?: string; detail?: string; constraint?: string; message?: string };
  if (pg && typeof pg.code === 'string') {
    if (pg.code === '23505') {
      res.status(409).json({ error: 'A record with these values already exists', code: 'conflict' });
      return;
    }
    if (pg.code === '23503') {
      res.status(400).json({ error: 'Referenced record does not exist or is still in use', code: 'bad_request' });
      return;
    }
    if (pg.code === '23514') {
      res.status(422).json({ error: 'One of the values is not allowed', code: 'validation_error' });
      return;
    }
    if (pg.code === '22P02') {
      res.status(400).json({ error: 'Invalid identifier or value format', code: 'bad_request' });
      return;
    }
  }
  // eslint-disable-next-line no-console
  console.error('[ONE OS] unhandled error', err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error', code: 'internal_error' });
  void req;
}
