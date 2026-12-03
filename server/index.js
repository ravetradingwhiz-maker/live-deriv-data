const express = require('express');
const createError = require('http-errors');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
require('dotenv').config();
require('./Middlewares/dbConnection');

const app = express();

app.use(helmet());
app.set('trust proxy', 1);

const allowedOrigins = [
    process.env.ALLOWED_ORIGIN_1,
    process.env.ALLOWED_ORIGIN_2,
    process.env.ALLOWED_ORIGIN_3,
    process.env.ALLOWED_ORIGIN_4,
    process.env.ALLOWED_ORIGIN_5,
].filter(Boolean);

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin) return callback(null, true); // server-to-server (webhooks)
            if (allowedOrigins.includes(origin)) return callback(null, true);
            callback(new Error('Not allowed by CORS'));
        },
        credentials: true,
        methods: 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        allowedHeaders: 'Content-Type, Authorization',
    })
);

// Keep the raw body so the Paystack webhook can verify its HMAC signature.
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

app.get('/', (req, res) => res.send('Nexora payments API is running'));

app.use('/api/payments', require('./Routes/payments'));
app.use('/api/subscription', require('./Routes/subscription'));
app.use('/api/rewards', require('./Routes/rewards'));
app.use('/api/profile', require('./Routes/profile'));
app.use('/api/admin', require('./Routes/admin'));
app.use('/api/settings', require('./Routes/settings'));
app.use('/api/printer', require('./Routes/printer'));
app.use('/api/feedback', require('./Routes/feedback'));

// Seed the admin allow-list so auto-detection recognises the admins out of the
// box. Idempotent — queued behind the mongoose connection, safe on every boot.
require('./Models/Admin')
    .seedDefaults()
    .catch(err => console.error('[admin] seed failed:', err.message));

// Background sweep: confirm pending on-chain payments even if the payer closed
// the checkout tab.
const { pollPendingOrders } = require('./Controllers/paymentController');
setInterval(() => pollPendingOrders().catch(() => {}), 30000);

// Retires lapsed subscriptions so the stored status stops contradicting the
// expiry date. Access does not depend on this — the check compares dates.
require('./Services/subscriptionService').start();

// Hourly O5U4 printer — keeps trading for started sessions with no browser open.
require('./Services/printerEngine').start();

// 404 + error handler
app.use((req, res, next) => next(createError(404, 'Not Found')));
app.use((err, req, res, next) => {
    res.status(err.status || 500).json({
        success: false,
        error: { message: err.message || 'Internal Server Error', status: err.status || 500 },
    });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`[server] Nexora payments API on port ${PORT}`));
