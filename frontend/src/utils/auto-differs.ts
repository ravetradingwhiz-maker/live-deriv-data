/**
 * Differs — the printer's engine, run in the browser.
 *
 * A straight port of the strategy in server/Services/printerEngine.js, which
 * runs server-side for admins. The rules below are that engine's; what is NOT
 * carried over is its scheduling, and only its scheduling:
 *
 *   - no hourly target and no idling until the next clock hour. The printer
 *     needs hours because it runs unattended for days; a session with a tab
 *     open would sit quiet for most of one. The profit target and max loss are
 *     the brakes here, the way they are for every other strategy on the page.
 *   - no rung cap. The printer stops at four rungs and retreats to the next
 *     hour, which a browser session has nowhere to retreat to, so the ladder
 *     keeps climbing until a round wins or the max loss stops it.
 *
 * Two kinds of round:
 *
 *   Base — one Digit Differs contract on the rarest digit of the rarest
 *   market. Wins on 9 digits in 10 for about +0.07 x stake, loses the lot on
 *   the tenth. That makes the base round the trigger rather than the earner:
 *   one loss costs roughly fourteen wins and cannot be ground back.
 *
 *   Recovery — a loss leaves a deficit, and the deficit replaces the base
 *   round with a single Even, martingaled until it lands. Even pays 1.94x, so
 *   one win clears what is owed and hands straight back to Differs. The ladder
 *   is where the risk lives: it is entered on 10% of base rounds, and it is
 *   uncapped.
 *
 * Three details separate this from the Smart AI ladder in `smart-ai.ts`, which
 * is a port of the same engine behind a different base round. They are the
 * printer's, deliberately:
 *
 *   1. The recovery market is PINNED to the market that lost, where Smart AI
 *      excludes it. A ladder recovers where it lost rather than walking away
 *      from the loss and spreading itself across markets.
 *   2. The first rung waits on two conditions, not one: the pinned market must
 *      end on two odd digits AND show evens ahead over its last 500 digits.
 *   3. The opening rung is its own configured stake rather than a multiple of
 *      the stake that lost, and a rung that WINS holds its stake instead of
 *      climbing.
 *
 * Worth being straight about the market scan. Deriv's digit streams are
 * uniform and independent, so a digit being rare over the last few hundred
 * ticks says nothing about the next one — the odds are 90% whichever barrier is
 * picked, and the printer's own notes record that measurement on 60k ticks
 * found no signal here. It ranks by the coldest digit because that is the
 * ranking the strategy asks for; it does not make a round more likely to win.
 */

/** The markets the scan runs over — the 1-second family, as the printer trades. */
export const DIFFERS_MARKETS = ['1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V'];

/** Below this many ticks a market is treated as not streaming rather than analysed. */
const MIN_SAMPLE = 50;
/** Deriv's floor. */
const MIN_STAKE = 0.35;
/** What each losing rung multiplies the stake by. */
const RECOVERY_MULTIPLIER = 2;
/** The window the Differs barrier scan ranks digits over. */
const BARRIER_WINDOW = 200;
/** The window the even-dominance read measures. */
const DOMINANCE_SAMPLE = 500;
/**
 * Share of that window which must be even before a first rung is let in.
 *
 * Half means a plain majority — more evens than odds — which is what
 * "dominating" asks for. Over a 500-tick window the even share sits within
 * about two points of 0.50 most of the time, so raising this to 0.52 would make
 * it roughly a one-in-five pass and 0.54 a rare one.
 */
const MIN_EVEN_SHARE = 0.5;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * How many decimals a symbol is quoted to.
 *
 * The last digit is the last of those decimals, but JSON numbers have already
 * dropped trailing zeros — 1234.50 arrives as 1234.5 — so reading the final
 * character of the raw number would report 5 where the true digit is 0. The
 * width is recovered from the sample instead: across a few hundred ticks the
 * widest price is the symbol's real pip size, because a tick ending in a
 * non-zero digit turns up almost immediately.
 */
const pipSizeOf = (prices: number[]): number => {
    let width = 0;
    for (const price of prices) {
        const text = String(price);
        const dot = text.indexOf('.');
        if (dot >= 0) width = Math.max(width, text.length - dot - 1);
    }
    return width;
};

/** Last digits for a price series, oldest first — the order Deriv returns. */
const digitsOf = (prices: number[]): number[] => {
    const pip = pipSizeOf(prices);
    return prices.map(price => Number(price.toFixed(pip).slice(-1)));
};

/** Everything the strategy carries between rounds. */
export interface DiffersState {
    /** What losing rounds have left owed. Above zero means recovery. */
    deficit: number;
    /** The last rung that went out, which is what the next loss climbs from. */
    lastRecoveryStake: number;
    /** Did the round before this one win? A winning rung holds its stake. */
    lastRecoveryWon: boolean;
    /** A fresh ladder waits for its two conditions before the first rung. */
    waitArmed: boolean;
    /** The market the ladder is pinned to — where the losing round was placed. */
    pinnedSymbol: string;
    /** The market the last base round used, so two in a row never reuse one. */
    lastSymbol: string;
}

export const freshDiffersState = (): DiffersState => ({
    deficit: 0,
    lastRecoveryStake: 0,
    lastRecoveryWon: false,
    waitArmed: false,
    pinnedSymbol: '',
    lastSymbol: '',
});

export interface DiffersRound {
    symbol: string;
    contract_type: 'DIGITDIFF' | 'DIGITEVEN';
    barrier?: number;
    stake: number;
    /** What the run panel and journal show. */
    label: string;
    isRecovery: boolean;
}

interface Market {
    symbol: string;
    digits: number[];
}

/** Markets with enough history to act on. */
const usableMarkets = (windows: Record<string, number[]>, excludeSymbol = ''): Market[] => {
    const out: Market[] = [];
    for (const symbol of DIFFERS_MARKETS) {
        if (excludeSymbol && symbol === excludeSymbol) continue;
        const prices = windows[symbol];
        if (!Array.isArray(prices) || prices.length < MIN_SAMPLE) continue;
        out.push({ symbol, digits: digitsOf(prices) });
    }
    return out;
};

/**
 * The digit to buy Differs against on one market: whichever has come up least
 * across the window, since a Differs round loses only when its barrier lands.
 */
const rarestDigit = (digits: number[]): { barrier: number; share: number } => {
    const win = digits.slice(-BARRIER_WINDOW);
    const counts = new Array(10).fill(0);
    for (const digit of win) counts[digit] += 1;
    let best = 0;
    for (let d = 1; d < 10; d++) if (counts[d] < counts[best]) best = d;
    return { barrier: best, share: counts[best] / (win.length || 1) };
};

/** Fraction of the last DOMINANCE_SAMPLE digits that are even. */
const evenShare = (digits: number[]): number => {
    const win = digits.slice(-DOMINANCE_SAMPLE);
    if (!win.length) return 0;
    let evens = 0;
    for (const digit of win) if (digit % 2 === 0) evens += 1;
    return evens / win.length;
};

const evensDominate = (digits: number[]): boolean => evenShare(digits) > MIN_EVEN_SHARE;

/** Are the two most recent digits both odd? History is oldest first. */
const endsWithTwoOdd = (digits: number[]): boolean =>
    digits.length >= 2 && digits[digits.length - 1] % 2 === 1 && digits[digits.length - 2] % 2 === 1;

/**
 * What the next round will stake: the configured stake for a base round, or the
 * next rung of the ladder while there is a deficit to clear.
 *
 * The ladder climbs only on a loss. A rung that wins stays where it is until
 * one loses, so a session recovering at 24 keeps trading 24 rather than
 * doubling into 48 off the back of a win.
 *
 * Split out so a "next stake" readout can show the figure without having to
 * find a market first — it is a function of the ladder alone.
 */
export const nextDiffersStake = (state: DiffersState, baseStake: number, recoveryStart: number): number => {
    if (state.deficit <= 0) return Math.max(MIN_STAKE, round2(baseStake));
    const opening = Math.max(MIN_STAKE, round2(recoveryStart));
    if (state.lastRecoveryStake <= 0) return opening;
    const climbed = state.lastRecoveryWon
        ? state.lastRecoveryStake
        : state.lastRecoveryStake * RECOVERY_MULTIPLIER;
    return Math.max(MIN_STAKE, round2(climbed));
};

/**
 * The round to place next, or null when there is nothing to act on yet —
 * either no market is streaming, or an armed ladder is still waiting.
 *
 * `waitForConditions` is what the first rung's wait hangs on, and it is off at
 * high risk. The wait is a genuinely open-ended one, which is easy to
 * underestimate: the two-odd ending arrives about one tick in four, but the
 * even-dominance half is an average over five hundred of them and therefore
 * drifts rather than flickers. A pinned market that is odd-leaning when the
 * ladder opens can stay odd-leaning for hundreds of ticks, and the rung sits
 * out every one of them. The printer can afford that because it has an hour to
 * fill and no one watching; a session in front of someone cannot.
 */
export const chooseDiffersRound = (
    windows: Record<string, number[]>,
    state: DiffersState,
    baseStake: number,
    recoveryStart: number,
    waitForConditions = true
): DiffersRound | null => {
    // A deficit carried from earlier losses replaces the base round with the
    // ladder until it is paid off.
    if (state.deficit > 0) {
        /* Pinned: the ladder recovers on the market that lost, and the wait is
           read on that market and no other. No pin means no round has filled
           yet, which a ladder cannot reach — guarded anyway so one can never be
           stranded with nothing to trade on. */
        const markets = usableMarkets(windows);
        if (!markets.length) return null;
        const market = state.pinnedSymbol
            ? markets.find(m => m.symbol === state.pinnedSymbol)
            : markets[0];
        if (!market) return null;

        /* Both halves of the wait, on the pinned market: the two-odd ending
           that was already here, and the wider read that evens are ahead over
           the last few hundred ticks. Only the first rung waits, and only when
           the risk level asks for conditions at all — see `waitForConditions`
           below. */
        if (state.waitArmed && waitForConditions) {
            if (!endsWithTwoOdd(market.digits)) return null;
            if (!evensDominate(market.digits)) return null;
        }

        return {
            symbol: market.symbol,
            contract_type: 'DIGITEVEN',
            stake: nextDiffersStake(state, baseStake, recoveryStart),
            label: 'Even',
            isRecovery: true,
        };
    }

    /* Base round: the market whose rarest digit is rarest of all. Consecutive
       base rounds never reuse a market, so a session spreads instead of
       stacking on one.

       Spreading is a preference, though, not a rule worth stalling for. When
       the market just traded is the only one streaming, excluding it leaves
       nothing to trade and the strategy waits for a second feed that may never
       arrive — so the exclusion is dropped rather than the round. */
    const markets = usableMarkets(windows, state.lastSymbol);
    const pool = markets.length ? markets : usableMarkets(windows);
    if (!pool.length) return null;

    const pick = pool
        .map(market => ({ market, ...rarestDigit(market.digits) }))
        .reduce((a, b) => (b.share < a.share ? b : a));

    return {
        symbol: pick.market.symbol,
        contract_type: 'DIGITDIFF',
        barrier: pick.barrier,
        stake: nextDiffersStake(state, baseStake, recoveryStart),
        label: `Differs ${pick.barrier}`,
        isRecovery: false,
    };
};

/**
 * Would this round, losing outright, take the session past its max loss?
 *
 * Checked before the purchase fires rather than only after it settles —
 * otherwise a doubled recovery stake can land the session well past the
 * configured limit before the reactive check ever runs. Both round types are a
 * single contract, so either can lose its whole stake.
 */
export const wouldBreachMaxLoss = (netProfit: number, maxLoss: number, round: DiffersRound): boolean => {
    if (!(maxLoss > 0)) return false;
    return round2(netProfit - round.stake) <= -Math.abs(maxLoss);
};

/** Record a round that actually went out. */
export const markDiffersPlaced = (state: DiffersState, round: DiffersRound): void => {
    if (round.isRecovery) {
        // The ladder is open from here, so the wait is spent and every further
        // rung goes straight in.
        state.lastRecoveryStake = round.stake;
        state.waitArmed = false;
    } else {
        /* Where the ladder will recover if this loses. Pinned on the base round
           rather than on settlement, because by then the market that lost is
           only knowable from here. */
        state.lastSymbol = round.symbol;
        state.pinnedSymbol = round.symbol;
    }
};

/**
 * Fold a settled round back into the state.
 *
 * It does not need to be told WHICH round settled, unlike the Smart AI
 * version, which has a side rotation to advance: this ladder carries
 * everything in the deficit, and whether the next rung climbs or holds is a
 * question about the profit alone.
 */
export const settleDiffersRound = (state: DiffersState, profit: number): void => {
    const wasInRecovery = state.deficit > 0;

    // A losing round adds to the deficit; a winning one pays it down.
    state.deficit = Math.max(0, round2(state.deficit - profit));

    /* Whether the next rung climbs or holds. Set from every round, because a
       base round that loses is what the opening rung answers. */
    state.lastRecoveryWon = profit >= 0;

    /* Opening a fresh ladder arms the wait for its first rung only. Deepening
       one that is already open must not re-arm it — that is the point of the
       wait applying once: a rung that loses is followed immediately, not after
       another confirmation. */
    if (!wasInRecovery && state.deficit > 0) state.waitArmed = true;

    // Debt cleared — the ladder resets, so the next one opens at the configured
    // rung again rather than continuing from the one that cleared it.
    if (state.deficit === 0) {
        state.lastRecoveryStake = 0;
        state.lastRecoveryWon = false;
        state.waitArmed = false;
        state.pinnedSymbol = '';
    }
};
