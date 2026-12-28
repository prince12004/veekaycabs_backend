const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { fail } = require('./util');

const TOKEN_DAYS = Number(process.env.MOBILE_TOKEN_DAYS || 180);

const signMobileToken = (userId) =>
  jwt.sign({ id: String(userId), typ: 'mobile' }, process.env.JWT_SECRET, { expiresIn: `${TOKEN_DAYS}d` });

const LOGIN_AGAIN = 'Session expired. Please login again.';

// Returns the user document, or null when the token is missing/invalid/blocked.
const userFromToken = async (token) => {
  try {
    if (!token || typeof token !== 'string') return null;
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.typ !== 'mobile') return null;
    const user = await User.findById(decoded.id);
    if (!user || user.isDeleted || user.isBlocked) return null;
    return user;
  } catch (e) {
    return null;
  }
};

// Express middleware: req.mUser or a status:0 response
const requireUser = async (req, res, next) => {
  const user = await userFromToken(req.body && req.body.token);
  if (!user) return fail(res, LOGIN_AGAIN, null);
  req.mUser = user;
  return next();
};

module.exports = { signMobileToken, userFromToken, requireUser, LOGIN_AGAIN };
