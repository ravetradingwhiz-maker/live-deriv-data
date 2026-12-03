const express = require('express');
const rateLimit = require('express-rate-limit');
const adminController = require('../Controllers/adminController');
const settingsController = require('../Controllers/settingsController');
const feedbackController = require('../Controllers/feedbackController');
const { requireAdminToken } = require('../Middlewares/adminToken');

const router = express.Router();

const checkLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
const markupLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });
/* The allow-list routes are driven by hand a few times a year; anything
   hammering them is not an administrator. */
const manageLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

// The frontend checks the logged-in account loginid(s).
router.get('/check', checkLimiter, adminController.check);

/*
 * Admin management — by hand (Postman, curl), never by a browser.
 *
 * Behind the shared secret: `POST` here writes the allow-list that turns
 * admin mode on across the bots and the clones, and it stood open to the
 * internet. Send it as `X-Admin-Token`, or as a bearer token.
 *
 * POST/DELETE body: { "loginid": "ROT90364524" }
 */
router.get('/list', manageLimiter, requireAdminToken, adminController.list);
router.post('/', manageLimiter, requireAdminToken, adminController.add);
router.delete('/', manageLimiter, requireAdminToken, adminController.remove);

/* Appearance — what the app looks like, not what it charges. The public
   read lives on /api/settings; this pair is the admin page behind it. */
router.get('/settings', settingsController.getAdminAppearance);
router.put('/settings', settingsController.setAdminAppearance);

// Subscriptions CRUD
router.get('/subscriptions', adminController.listSubscriptions);
router.post('/subscriptions', adminController.createSubscription);
router.patch('/subscriptions/:id', adminController.updateSubscription);
router.delete('/subscriptions/:id', adminController.deleteSubscription);

// Payments (read-only)
router.get('/payments', adminController.listPayments);

// Markup (Deriv v4 REST proxy)
router.get('/markup', markupLimiter, adminController.markup);

// Pricing
router.get('/pricing', adminController.getPricing);

// ── Feedback moderation ──────────────────────────────────────────────────
// Nothing reaches the dashboard until one of these approves it.
router.get('/feedback', feedbackController.listAll);
router.patch('/feedback/:id', feedbackController.setStatus);
router.delete('/feedback/:id', feedbackController.remove);
router.put('/pricing', adminController.setPricing);

// Payment methods (which options the checkout offers)
router.get('/payment-methods', adminController.getPaymentMethods);
router.put('/payment-methods', adminController.setPaymentMethods);

// PayHero service wallet — the float every M-Pesa push draws its fee from.
router.get('/payhero/wallet', adminController.payHeroWallet);
router.post('/payhero/topup', adminController.payHeroTopUp);

module.exports = router;
