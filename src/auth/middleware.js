import { AppError } from '../errors.js';
import { verifyJwt } from './jwt.js';

export function extractBearerToken(req, allowQueryToken = false) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken && typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
}

export function makeAuthMiddleware(jwtSecret, { allowQueryToken = false } = {}) {
  return (req, _res, next) => {
    try {
      const token = extractBearerToken(req, allowQueryToken);
      req.authUser = verifyJwt(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function makeRoleMiddleware(allowedRoles) {
  return (req, _res, next) => {
    if (!req.authUser) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!allowedRoles.includes(req.authUser.role)) {
      return next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.authUser.role}' is not authorized for this resource`,
          { required_roles: allowedRoles }
        )
      );
    }
    next();
  };
}

export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
