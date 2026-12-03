const express = require('express');
const rateLimit = require('express-rate-limit');
const feedbackController = require('../Controllers/feedbackController');

const router = express.Router();

/* Read on every dashboard load, so limited generously. */
const readLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });

/* Writing is rare and is the only endpoint here that creates anything, so it
   is held much tighter — a handful an hour is more than anyone needs to say
   their piece, and it blunts a flood before the per-account check does. */
const writeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false });

// GET /api/feedback — approved feedback for the dashboard carousel.
router.get('/', readLimiter, feedbackController.listApproved);

// POST /api/feedback — leave feedback; it waits for an admin.
router.post('/', writeLimiter, feedbackController.submit);

module.exports = router;
