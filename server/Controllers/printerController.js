const createError = require('http-errors');
const Subscription = require('../Models/Subscription');
const { tiersForProduct } = require('../config/tiers');

/**
 * Which subscriptions include Printer.
 *
 * Read from the tier table rather than written out, so a tier added to a
 * product here cannot be forgotten there. Both sites that sell access to a
 * bot get it; NYX EA, which sells a file, does not.
 */
const PRINTER_TIERS = [...tiersForProduct('nexora'), ...tiersForProduct('quantumsyn')];

/**
 * Opens Printer to anybody signed in, for testing it as a normal user.
 *
 * Off unless PRINTER_OPEN is set. It exists because the alternative while
 * testing is deleting the gate and remembering to put it back, and the gate
 * is the only thing standing between these endpoints and the open internet:
 * they take a trading token and place real orders.
 *
 * Read per request rather than captured at boot, so turning it off is a
 * restart of the process and not a redeploy — and so leaving it on is
 * visible in the environment rather than buried in a build.
 */
const isOpen = () => String(process.env.PRINTER_OPEN || '').trim() === '1';
const Admin = require('../Models/Admin');
const PrinterSession = require('../Models/PrinterSession');
const { encryptToken, decryptToken } = require('../Services/printerCrypto');
const { getAppId, fetchAccounts } = require('../Services/printerDeriv');
const { hourKeyNow } = require('../Services/printerEngine');

const normalizeLoginid = v => String(v || '').trim().toUpperCase();

/**
 * Every printer route is gated server-side. The rest of /api/admin trusts the
 * frontend to hide itself; that is not good enough here, because these
 * endpoints accept a trading token and move real money.
 *
 * Two ways through: an admin, or a live subscription to a product that
 * includes Printer. It was admin-only while it was a tool; it is sold now, and
 * a paying customer who could see the panel but got a 403 from every call
 * would be the worst of both.
 *
 * Accepts the caller's full loginid list (same contract as /api/admin/check) and
 * keys the session on whichever one is allow-listed, so switching Deriv accounts
 * in the UI never orphans a running session.
 */
/**
 * Which loginid a session belongs to, for anyone who is not an admin.
 *
 * Sorted rather than first-seen. The browser sends every loginid on the
 * account, and nothing promises that list arrives in the same order twice
 * — a different device, a fresh login, a changed answer from Deriv. Keyed
 * on whichever happened to be first, the same person could start a session
 * under one id and be looked up under another: no session on screen while
 * one is still trading, and a second one started on top of it.
 *
 * Sorting makes the key a property of the account rather than of the
 * request that asked about it. Admins are unaffected: theirs is the loginid
 * that matched the allow-list, which was already stable.
 */
const sessionKey = loginids => [...loginids].sort()[0];

const requireAdmin = async req => {
    const raw = req.body?.loginids || req.query?.loginids || req.get('x-admin-loginid') || '';
    const loginids = String(raw).split(',').map(normalizeLoginid).filter(Boolean);
    if (!loginids.length) throw createError(400, 'loginids is required');

    const admin = await Admin.findOne({ loginid: { $in: loginids } });
    if (admin) return admin.loginid;

    /* Testing. Anybody signed in, on their own session, keyed like a
       customer’s. */
    if (isOpen()) return sessionKey(loginids);

    /*
     * A paying customer, otherwise.
     *
     * Printer used to be an admin tool, and the gate said so. It is sold now,
     * so a subscription opens it too — but only one for a product that
     * includes it, which is why the tier is checked and not merely the
     * presence of a row. Someone holding a NYX EA licence has not bought
     * this.
     *
     * The session is keyed the same way an admin’s is, so each customer gets
     * their own and nobody can see or stop anybody else’s.
     */
    const sub = await Subscription.findOne({
        loginids: { $in: loginids },
        status: 'active',
        expiresAt: { $gt: new Date() },
        tier: { $in: PRINTER_TIERS },
    });
    if (!sub) throw createError(403, 'Printer needs an active subscription');

    return sessionKey(loginids);
};

/**
 * The PAT for this admin: whatever was sent, otherwise the one already stored.
 * Stopping keeps the token on file so restarting never means pasting it again —
 * only "Remove token" clears it.
 */
const resolveToken = async (loginid, supplied) => {
    const token = String(supplied || '').trim();
    if (token) return token;

    const existing = await PrinterSession.findOne({ loginid });
    if (!existing?.tokenEnc) throw createError(422, 'token is required');
    try {
        return decryptToken(existing.tokenEnc);
    } catch {
        // Key derivation changed (MONGODB_URI rotated) — the stored blob is dead.
        throw createError(422, 'Stored token could not be read — please enter it again');
    }
};

/** Shape returned to the UI. Never includes the stored token. */
const publicSession = session => {
    if (!session) return null;
    const next = new Date();
    next.setUTCMinutes(0, 0, 0);
    next.setUTCHours(next.getUTCHours() + 1);

    return {
        active: session.active,
        // Lets the UI offer a restart without asking for the token again.
        hasToken: Boolean(session.tokenEnc),
        account_id: session.account_id,
        account_type: session.account_type,
        currency: session.currency,
        stake: session.stake,
        stopLoss: session.stopLoss,
        takeProfit: session.takeProfit,
        stoppedReason: session.stoppedReason,
        startedAt: session.startedAt,
        stats: session.stats,
        deficit: session.deficit || 0,
        recoveryStartStake: session.recoveryStartStake || 1,
        lastSymbol: session.lastSymbol || '',
        // Shown so a stalled-looking session reads as "waiting for two odd
        // digits" rather than as a bug.
        recoveryWaitArmed: Boolean(session.recoveryWaitArmed),
        recoveryMultiplier: session.recoveryMultiplier,
        lastRecoveryStake: session.lastRecoveryStake || 0,
        hourlyTarget: session.hourlyTarget,
        hourlyProfit: session.hourlyProfit || 0,
        hourRounds: session.hourRounds || 0,
        hourDone: session.hourDone,
        hourEndedReason: session.hourEndedReason || '',
        tradedThisHour: session.lastHourKey === hourKeyNow(),
        nextHourAt: session.active ? next.toISOString() : null,
        trades: [...session.trades]
            .slice(-50)
            .reverse()
            .map(t => ({
                hourKey: t.hourKey,
                symbol: t.symbol,
                stake: t.stake,
                mode: t.mode || 'differs',
                status: t.status,
                profit: t.profit,
                reason: t.reason,
                placedAt: t.placedAt,
                legs: t.legs.map(l => ({
                    contract_type: l.contract_type,
                    barrier: l.barrier,
                    contract_id: l.contract_id,
                    buy_price: l.buy_price,
                    error: l.error,
                })),
            })),
    };
};

module.exports = {
    // POST /api/printer/accounts  { loginid, token }
    // Resolves a PAT to its real accounts so the admin can pick one. The token
    // is not stored by this call.
    accounts: async (req, res, next) => {
        try {
            const loginid = await requireAdmin(req);
            const token = await resolveToken(loginid, req.body?.token);

            const appId = getAppId();
            if (!appId) throw createError(503, 'MARKUP_APP_ID is not configured on the server');

            const accounts = await fetchAccounts(token, appId).catch(err => {
                throw createError(err.status === 401 ? 401 : 502, err.message || 'Could not validate token');
            });
            if (!accounts.length) throw createError(422, 'No options accounts found for this token');

            // Demo first, so the safer option is what the UI preselects.
            accounts.sort((a, b) => (a.account_type === b.account_type ? 0 : a.account_type === 'demo' ? -1 : 1));
            res.json({ accounts });
        } catch (error) {
            next(error);
        }
    },

    // POST /api/printer/start  { loginid, token, account_id, stake, stopLoss?, takeProfit? }
    start: async (req, res, next) => {
        try {
            const loginid = await requireAdmin(req);
            const token = await resolveToken(loginid, req.body?.token);
            const accountId = String(req.body?.account_id || '').trim();
            const stake = Number(req.body?.stake);
            const stopLoss = Number(req.body?.stopLoss) || 0;
            const takeProfit = Number(req.body?.takeProfit) || 0;
            const hourlyTarget = Number(req.body?.hourlyTarget) || 2;
            const recoveryMultiplier = Number(req.body?.recoveryMultiplier) || 2;
            const recoveryStartStake = Number(req.body?.recoveryStartStake) || 1;
            // Fixed for the life of the session: changing the opening trade
            // halfway would leave a ladder that began under one strategy being
            // paid off under the other.
            const STRATEGIES = ['differs', 'even'];
            const strategy = STRATEGIES.includes(req.body?.strategy) ? req.body.strategy : 'differs';

            if (!accountId) throw createError(422, 'account_id is required');
            if (!Number.isFinite(stake) || stake < 0.35) throw createError(422, 'stake must be at least 0.35');
            if (recoveryStartStake < 0.35) throw createError(422, 'recoveryStartStake must be at least 0.35');
            if (req.body?.strategy && !STRATEGIES.includes(req.body.strategy)) {
                throw createError(422, `strategy must be one of: ${STRATEGIES.join(', ')}`);
            }

            const appId = getAppId();
            if (!appId) throw createError(503, 'MARKUP_APP_ID is not configured on the server');

            // Re-resolve so a mismatched token/account pair is caught before the
            // session goes live rather than at the top of the next hour.
            const accounts = await fetchAccounts(token, appId).catch(err => {
                throw createError(err.status === 401 ? 401 : 502, err.message || 'Could not validate token');
            });
            const account = accounts.find(a => a.account_id === accountId);
            if (!account) throw createError(422, 'That account does not belong to this token');

            const session = await PrinterSession.findOneAndUpdate(
                { loginid },
                {
                    $set: {
                        loginid,
                        account_id: account.account_id,
                        account_type: account.account_type,
                        currency: account.currency,
                        tokenEnc: encryptToken(token),
                        appId: String(appId),
                        stake,
                        stopLoss,
                        takeProfit,
                        hourlyTarget,
                        recoveryMultiplier,
                        recoveryStartStake,
                        strategy,
                        lastRecoveryStake: 0,
                        // A fresh start owes nothing and has no market to avoid.
                        lastSymbol: '',
                        recoveryWaitArmed: false,
                        recoveryLatched: false,
                        hourlyProfit: 0,
                        hourRounds: 0,
                        hourDone: false,
                        hourEndedReason: '',
                        roundInFlight: false,
                        active: true,
                        stoppedReason: '',
                        startedAt: new Date(),
                        // A fresh start never inherits the previous hour's claim
                        // or a deficit from an earlier session.
                        lastHourKey: '',
                        deficit: 0,
                        stats: { trades: 0, wins: 0, losses: 0, profit: 0 },
                        trades: [],
                    },
                },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            );

            console.log(
                `[Printer] ${loginid} started on ${account.account_id} (${account.account_type}) ` +
                    `at ${stake} ${account.currency}`
            );
            res.json({ session: publicSession(session), balance: account.balance });
        } catch (error) {
            next(error);
        }
    },

    // POST /api/printer/stop  { loginid }
    stop: async (req, res, next) => {
        try {
            const loginid = await requireAdmin(req);
            const session = await PrinterSession.findOneAndUpdate(
                { loginid },
                { $set: { active: false, stoppedReason: 'Stopped by admin' } },
                { new: true }
            );
            if (!session) throw createError(404, 'No printer session for this account');
            res.json({ session: publicSession(session) });
        } catch (error) {
            next(error);
        }
    },

    // DELETE /api/printer/token  { loginid } — stop and forget the stored PAT.
    removeToken: async (req, res, next) => {
        try {
            const loginid = await requireAdmin(req);
            await PrinterSession.deleteOne({ loginid });
            res.json({ session: null });
        } catch (error) {
            next(error);
        }
    },

    // GET /api/printer/status?loginid=...
    status: async (req, res, next) => {
        try {
            const loginid = await requireAdmin(req);
            const session = await PrinterSession.findOne({ loginid });
            res.json({ session: publicSession(session) });
        } catch (error) {
            next(error);
        }
    },
};
