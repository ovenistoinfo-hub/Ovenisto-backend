import type { Request, Response, NextFunction } from 'express';
import { ApiError } from '../utils/ApiError.js';

/** `?page=-1` reached Prisma as a negative skip and came back as a 500. */
export const checkPaging = (req: Request, _res: Response, next: NextFunction) => {
  for (const key of ['page', 'limit']) {
    const v = req.query[key];
    if (v !== undefined && !/^[1-9]\d*$/.test(String(v))) return next(ApiError.badRequest(`${key} must be 1 or more`));
  }
  next();
};
