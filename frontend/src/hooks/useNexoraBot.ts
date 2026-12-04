/**
 * Nexora AI Free — automated trading engine.
 *
 * A lightweight, adaptive signal engine for Deriv volatility indices. It reads
 * the live tick feed and builds two first-order Markov models from it:
 *
 *   • Parity model  — transitions between even/odd last digits (Even/Odd trades)
 *   • Direction model — transitions between up/down ticks (Rise/Fall trades)
 *
 * Each model's prediction is blended with the observed stationary frequency, so
 * a streak (pattern) and the overall digit/percentage bias both feed the
 * confidence. The bot only fires when confidence clears the risk threshold.
 *
 * "Mix" runs both models each tick and trades whichever is more confident.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
    buyWithParameters,
    type BuyResult,
    getActiveSymbols,
    getProposalPayout,
    subscribeOpenContract,
    subscribeTicks,
    type ActiveSymbol,
} from '@/services/trade-api';
import type { Subscription } from '@/services/trade-ws';
import {
    chooseSmartAiRound,
    freshSmartAiState,
    markSmartAiPlaced,
    settleSmartAiRound,
    wouldBreachMaxLoss,
    SMART_AI_MARKETS,
    type SmartAiRound,
} from '@/utils/smart-ai';
import {
    chooseDiffersRound,
    freshDiffersState,
    markDiffersPlaced,
    settleDiffersRound,
    wouldBreachMaxLoss as differsWouldBreachMaxLoss,
    DIFFERS_MARKETS,
    type DiffersRound,
} from '@/utils/auto-differs';
import { useAdminOptional } from '@/context/AdminContext';
import { usePortfolioOptional } from '@/context/PortfolioContext';
import {
    digitWins,
    directionExit,
    isDigitContract,
    isDirectionContract,
    pickRoundDigit,
    withLastDigit,
} from '@/utils/admin-ticks';
import { FALLBACK_SYMBOLS } from '@/constants/symbols';

const symbolDisplayName = (symbol: string): string =>
    FALLBACK_SYMBOLS.find(s => s.symbol === symbol)?.display_name ?? symbol;

/** A concrete contract family the engine can model and trade. */
export type NexoraFamily = 'rise_fall' | 'even_odd' | 'over_under' | 'matches_differs';
/** Premium named bots, each locked to a fixed contract type. */
export type NexoraPremiumStrategy = 'matches_printer' | 'over8_killer' | 'tickstrike_pro' | 'auto_switcher';
/** A user-selectable strategy: a single family, a meta-strategy, or a premium bot. */
/** Multi-leg strategies: one decision, several contracts bought together. */
export type NexoraCombo = 'over2_under7';

export type NexoraStrategy =
    | NexoraFamily
    | NexoraCombo
    | 'mix'
    | 'smart_ai'
    | 'differs_printer'
    | NexoraPremiumStrategy;
export type RiskLevel = 'low' | 'medium' | 'high';

/**
 * Strategies that scan the 1-second markets themselves rather than modelling
 * the selected one, and which therefore own their market, their stake and
 * their recovery. They are routed out before the family models are evaluated,
 * and they are what the multi-market tick feed exists for.
 */
const SELF_SCANNING = new Set<NexoraStrategy>(['smart_ai', 'differs_printer']);
export const isSelfScanning = (s: NexoraStrategy): boolean => SELF_SCANNING.has(s);

const PREMIUM_SET = new Set<NexoraStrategy>(['matches_printer', 'over8_killer', 'tickstrike_pro', 'auto_switcher']);
export const isPremiumStrategy = (s: NexoraStrategy): s is NexoraPremiumStrategy => PREMIUM_SET.has(s);

export interface NexoraConfig {
    strategy: NexoraStrategy;
    risk: RiskLevel;
    symbol: string;
    stake: number;
    profitTarget: number;
    maxLoss: number;
    currency: string;
    /** Families that `mix` / `smart_ai` may choose from (default: EO + RF). */
    families?: NexoraFamily[];
    /**
     * The opening rung of the Differs recovery ladder.
     *
     * Its own setting rather than a multiple of the stake, because Differs
     * stakes are sized so one win is worth having and the Even only has to
     * cover the deficit — see `utils/auto-differs.ts`. Read by that strategy
     * alone; every other one ignores it.
     */
    recoveryStart?: number;
}

/** Fallback opening rung when the caller does not set one. */
const DEFAULT_RECOVERY_START = 1;

const DEFAULT_FAMILIES: NexoraFamily[] = ['even_odd', 'rise_fall'];

interface RiskProfile {
    /** Minimum model confidence required before a trade is placed. */
    minConfidence: number;
    /** Stake multiplier applied per consecutive loss (1 = flat staking). */
    martingale: number;
    /** Cap on the martingale step so stake can't run away. */
    maxStep: number;
    /** Rise/Fall contract duration in ticks. */
    riseDuration: number;
}

// Balanced thresholds: selective enough to skip coin-flip ticks (fewer, better
// trades) without stalling. Lower risk = more selective + flat stake; higher
// risk = looser + gentler recovery staking so losing streaks don't blow up.
const RISK: Record<RiskLevel, RiskProfile> = {
    low: { minConfidence: 0.54, martingale: 1, maxStep: 0, riseDuration: 3 },
    medium: { minConfidence: 0.525, martingale: 1.6, maxStep: 2, riseDuration: 2 },
    high: { minConfidence: 0.51, martingale: 2.0, maxStep: 3, riseDuration: 1 },
};

/** Human-readable staking mode for the selected risk (for UI labels). */
export const riskStakingLabel = (risk: RiskLevel): string => {
    const p = RISK[risk];
    return p.martingale <= 1
        ? 'Flat stake — no martingale'
        : `Martingale ×${p.martingale} on loss (capped at ${p.maxStep} steps)`;
};

export interface NexoraSignal {
    family: string;
    contract_type: string;
    label: string;
    predictionText: string;
    conf: number;
    passes: boolean;
    /** Normalised edge in [0,1] so families can be ranked against each other. */
    strength: number;
    /** Digit barrier for digit contracts (matches/differs, over/under) or the selected tick (TICKHIGH). */
    barrier?: number;
    /** Contract duration in ticks. Falls back to the family default when omitted. */
    duration?: number;
    /** Market to trade. Falls back to the configured symbol when omitted. */
    symbol?: string;
    /** Stake to trade. Falls back to the risk profile's martingale when omitted. */
    stake?: number;
    /** Set on a Smart AI round, which owns its own market, stake and recovery. */
    smart?: SmartAiRound;
    /** Set on a Differs round, which likewise owns its market, stake and ladder. */
    differs?: DiffersRound;
    /**
     * Several contracts bought on the same tick, for a combo strategy.
     *
     * Each leg is staked separately, so a two-leg round risks twice the
     * configured stake. The round settles only once every leg has.
     */
    legs?: { contract_type: string; label: string; barrier?: number; duration?: number }[];
}

export interface DigitStat {
    digit: number;
    pct: number;
}

export interface DigitBehaviour {
    dist: DigitStat[];
    evenPct: number;
    oddPct: number;
    currentDigit: number | null;
    recentDirs: ('up' | 'down')[];
    sampleSize: number;
}

export interface SessionStats {
    netProfit: number;
    trades: number;
    wins: number;
    losses: number;
}

export interface JournalEntry {
    id: number;
    result: 'win' | 'loss' | 'error';
    text: string;
    profit?: number;
}

/** Emitted once a session ends by hitting the profit target or the max loss,
 *  so the UI can show a celebratory / stop modal. */
export interface SessionResult extends SessionStats {
    reason: 'target' | 'maxloss';
    currency: string;
}

export type BotStatus =
    | { kind: 'idle'; text: string }
    | { kind: 'running'; text: string }
    | { kind: 'trading'; text: string }
    | { kind: 'target'; text: string }
    | { kind: 'error'; text: string };

// ---------------------------------------------------------------------------
// Pure model math
// ---------------------------------------------------------------------------

const lastDigitOf = (price: number, decimals: number): number => {
    const s = price.toFixed(decimals);
    return Number(s[s.length - 1]);
};

const decimalsFromPip = (pip: number): number => Math.max(0, Math.round(-Math.log10(pip || 0.01)));

/**
 * First-order Markov prediction for a binary state sequence (values 0/1).
 * Returns P(next === 1), blended with the stationary frequency of 1s so both
 * the immediate pattern and the overall bias contribute.
 */
const predictBinary = (states: number[], blend = 0.65): { pOne: number; conf: number } => {
    const n = states.length;
    if (n < 8) return { pOne: 0.5, conf: 0.5 };

    let ones = 0;
    for (const s of states) ones += s;
    const freqOne = ones / n;

    const cur = states[n - 1];
    let c0 = 0;
    let c1 = 0;
    for (let i = 1; i < n; i++) {
        if (states[i - 1] === cur) {
            if (states[i] === 1) c1++;
            else c0++;
        }
    }
    const tot = c0 + c1;
    const markovOne = tot ? c1 / tot : freqOne;

    const pOne = blend * markovOne + (1 - blend) * freqOne;
    return { pOne, conf: Math.max(pOne, 1 - pOne) };
};

const DIGIT_WINDOW = 120;

/**
 * What the premium strategies count as "recent".
 *
 * They were reading the same 120-tick digit window as the free families, and
 * TickStrike was reading the whole 500-tick price history. Over a window that
 * long the statistic barely moves between ticks, so a gate it happens to sit
 * just under holds for minutes at a time and the bot stays on "Scanning market
 * for the next signal…". Sixty ticks is still enough to measure a bias and
 * short enough to actually respond to one.
 */
const PREMIUM_WINDOW = 60;

// Build a two-sided (yes/no) signal for a ~50/50 family from P(yes).
const mkBinary = (
    family: NexoraFamily,
    pYes: number,
    yes: { label: string; type: string; barrier?: number },
    no: { label: string; type: string; barrier?: number },
    minConf: number
): NexoraSignal => {
    const isYes = pYes >= 0.5;
    const conf = isYes ? pYes : 1 - pYes;
    const side = isYes ? yes : no;
    return {
        family,
        contract_type: side.type,
        label: side.label,
        predictionText: side.label,
        conf,
        passes: conf >= minConf,
        strength: (conf - 0.5) / 0.5,
        barrier: side.barrier,
    };
};

/** Risk-scaled edge a digit must clear for Matches/Differs to fire. */
const MD_GATES: Record<RiskLevel, { match: number; diff: number }> = {
    low: { match: 0.06, diff: 0.035 },
    medium: { match: 0.045, diff: 0.025 },
    high: { match: 0.03, diff: 0.015 },
};

/**
 * Evaluate every contract family against the current tick window. Each family
 * yields a directional signal with a win-probability, a `passes` gate, and a
 * normalised `strength` so meta-strategies (Mix / Smart AI) can rank them.
 */
const evaluateFamilies = (
    quotes: number[],
    decimals: number,
    risk: RiskLevel
): Record<NexoraFamily, NexoraSignal> => {
    const minConf = RISK[risk].minConfidence;
    const digits = quotes.map(q => lastDigitOf(q, decimals));
    const win = digits.slice(-DIGIT_WINDOW);

    // Sequences for the Markov models.
    const parity = win.map(d => d % 2); // 1 = odd
    const highLow = win.map(d => (d > 4 ? 1 : 0)); // 1 = high (5-9)
    const dirs: number[] = [];
    for (let i = 1; i < quotes.length; i++) dirs.push(quotes[i] > quotes[i - 1] ? 1 : 0);

    // Even / Odd  (P(even) = 1 - P(odd))
    const par = predictBinary(parity);
    const eo = mkBinary(
        'even_odd',
        1 - par.pOne,
        { label: 'Even', type: 'DIGITEVEN' },
        { label: 'Odd', type: 'DIGITODD' },
        minConf
    );

    // Rise / Fall
    const dir = predictBinary(dirs);
    const rf = mkBinary(
        'rise_fall',
        dir.pOne,
        { label: 'Rise', type: 'CALL' },
        { label: 'Fall', type: 'PUT' },
        minConf
    );

    // Over 4 / Under 5  (P(high) drives Over)
    const hl = predictBinary(highLow);
    const ou = mkBinary(
        'over_under',
        hl.pOne,
        { label: 'Over 4', type: 'DIGITOVER', barrier: 4 },
        { label: 'Under 5', type: 'DIGITUNDER', barrier: 5 },
        minConf
    );

    // Matches / Differs from the digit-frequency distribution.
    const counts = new Array(10).fill(0);
    for (const d of win) counts[d]++;
    const n = win.length || 1;
    const probs = counts.map(c => c / n);
    let maxD = 0;
    let minD = 0;
    for (let i = 1; i < 10; i++) {
        if (probs[i] > probs[maxD]) maxD = i;
        if (probs[i] < probs[minD]) minD = i;
    }
    const u = 0.1; // uniform digit probability
    const pMost = probs[maxD];
    const pLeast = probs[minD];
    const strengthMatch = Math.max(0, (pMost - u) / (1 - u));
    const strengthDiff = Math.max(0, (u - pLeast) / u);
    const gate = MD_GATES[risk];
    let md: NexoraSignal;
    if (strengthMatch >= strengthDiff) {
        md = {
            family: 'matches_differs',
            contract_type: 'DIGITMATCH',
            label: `Matches ${maxD}`,
            predictionText: `Next digit = ${maxD}`,
            conf: pMost,
            barrier: maxD,
            passes: pMost - u >= gate.match,
            strength: strengthMatch,
        };
    } else {
        md = {
            family: 'matches_differs',
            contract_type: 'DIGITDIFF',
            label: `Differs ${minD}`,
            predictionText: `Next digit ≠ ${minD}`,
            conf: 1 - pLeast,
            barrier: minD,
            passes: u - pLeast >= gate.diff,
            strength: strengthDiff,
        };
    }

    return { even_odd: eo, rise_fall: rf, over_under: ou, matches_differs: md };
};

/** Pick the signal a (non-premium) strategy would act on right now. */
const selectSignal = (
    sigs: Record<NexoraFamily, NexoraSignal>,
    strategy: NexoraFamily | 'mix',
    families: NexoraFamily[]
): NexoraSignal => {
    if (strategy === 'mix') {
        return families.map(f => sigs[f]).reduce((a, b) => (b.strength > a.strength ? b : a));
    }
    return sigs[strategy];
};

// ── Premium bots ───────────────────────────────────────────────────────────
// Each premium strategy is one fixed contract type with its own signal logic.
// Tick budgets: Matches 1, Over 8 5, TickStrike 5, Auto Switcher 2.
const premiumSignal = (
    strategy: NexoraPremiumStrategy,
    quotes: number[],
    decimals: number,
    risk: RiskLevel
): NexoraSignal | null => {
    const digits = quotes.map(q => lastDigitOf(q, decimals));
    const win = digits.slice(-PREMIUM_WINDOW);
    const n = win.length || 1;
    if (win.length < 12) return null;

    if (strategy === 'matches_printer') {
        // Combine the stationary frequency with a 1st-order digit Markov
        // (which digit most often follows the current one), then play the digit
        // with the best blended score.
        const counts = new Array(10).fill(0);
        for (const d of win) counts[d]++;
        const freq = counts.map(c => c / n);
        const cur = win[win.length - 1];
        const tCounts = new Array(10).fill(0);
        let tTot = 0;
        for (let i = 1; i < win.length; i++) {
            if (win[i - 1] === cur) {
                tCounts[win[i]]++;
                tTot++;
            }
        }
        const markov = tCounts.map(c => (tTot ? c / tTot : 0.1));
        const blend = 0.6;
        let best = 0;
        let bestScore = -1;
        for (let d = 0; d < 10; d++) {
            const score = blend * markov[d] + (1 - blend) * freq[d];
            if (score > bestScore) {
                bestScore = score;
                best = d;
            }
        }
        const passes = bestScore - 0.1 >= MD_GATES[risk].match;
        return {
            family: 'matches_printer',
            contract_type: 'DIGITMATCH',
            label: `Matches ${best}`,
            predictionText: `Next digit = ${best}`,
            conf: bestScore,
            barrier: best,
            duration: 1,
            passes,
            strength: Math.max(0, (bestScore - 0.1) / 0.9),
        };
    }

    if (strategy === 'over8_killer') {
        // Over 8 → win only on digit 9. Fire when 9 is over-represented recently.
        const p9 = win.filter(d => d === 9).length / n;
        /* Over a 60-tick window the expected share of 9s is 0.10 with a spread
           of about 0.04, so 0.14 asked for a full standard deviation of excess
           before it would fire — rare, and rarer still for being sticky. */
        const need = { low: 0.12, medium: 0.11, high: 0.1 }[risk];
        return {
            family: 'over8_killer',
            contract_type: 'DIGITOVER',
            label: 'Over 8',
            predictionText: 'Last digit > 8',
            conf: Math.max(p9, 0.1),
            barrier: 8,
            duration: 5,
            passes: p9 >= need,
            strength: Math.max(0, (p9 - 0.1) / 0.9),
        };
    }

    if (strategy === 'tickstrike_pro') {
        // High tick → predict the 5th tick is the highest of the series. Favoured
        // by upward momentum, so gate on a bullish direction model.
        /* The recent window, not the whole 500-tick history: averaged over
           that much the up/down probability sits a hair from 0.5 and barely
           moves, so landing just under the gate stalled the bot for minutes. */
        const recent = quotes.slice(-PREMIUM_WINDOW);
        const dirs: number[] = [];
        for (let i = 1; i < recent.length; i++) dirs.push(recent[i] > recent[i - 1] ? 1 : 0);
        const up = predictBinary(dirs);
        return {
            family: 'tickstrike_pro',
            contract_type: 'TICKHIGH',
            label: 'Tick High',
            predictionText: 'Last of 5 ticks is the highest',
            conf: up.pOne,
            barrier: 5, // selected tick (the 5th)
            duration: 5,
            passes: up.pOne >= 0.5, // eager: any bullish lean
            strength: Math.max(0, (up.pOne - 0.5) / 0.5),
        };
    }

    // auto_switcher → Only Ups / Only Downs over 2 ticks, direction from the
    // tick-direction Markov; it flips automatically with the trend.
    const dirs: number[] = [];
    for (let i = 1; i < quotes.length; i++) dirs.push(quotes[i] > quotes[i - 1] ? 1 : 0);
    const dir = predictBinary(dirs);
    const up = dir.pOne >= 0.5;
    const conf = up ? dir.pOne : 1 - dir.pOne;
    return {
        family: 'auto_switcher',
        contract_type: up ? 'RUNHIGH' : 'RUNLOW',
        label: up ? 'Only Ups' : 'Only Downs',
        predictionText: up ? '2 ticks all rise' : '2 ticks all fall',
        conf,
        duration: 2,
        passes: true, // always picks a side and trades — it auto-switches each round
        strength: Math.max(0, (conf - 0.5) / 0.5),
    };
};

/**
 * The signal the current config would act on right now (premium or family).
 * Smart AI is not one of them: it scans its own markets rather than modelling
 * the selected one, so it is built straight from the round it would place.
 */
const currentSignal = (
    strategy: Exclude<NexoraStrategy, 'smart_ai' | 'differs_printer'>,
    quotes: number[],
    decimals: number,
    risk: RiskLevel,
    families: NexoraFamily[]
): NexoraSignal | null => {
    if (isPremiumStrategy(strategy)) return premiumSignal(strategy, quotes, decimals, risk);
    // A combo is not one of the families, so it cannot be selected from them.
    if (strategy === 'over2_under7') return over2Under7Signal(quotes, decimals);
    return selectSignal(evaluateFamilies(quotes, decimals, risk), strategy, families);
};

/** Presents a Smart AI round the way the rest of the hook expects a signal. */
const smartSignalOf = (round: SmartAiRound): NexoraSignal => ({
    family: 'smart_ai',
    contract_type: round.contract_type,
    label: round.label,
    predictionText: round.isRecovery
        ? 'Recovering — last digit even'
        : round.contract_type === 'DIGITUNDER'
          ? 'Last digit under 8'
          : 'Last digit over 1',
    // The real odds, not a model output: 8 digits in 10 for the base rotation,
    // 5 in 10 for an Even.
    conf: round.isRecovery ? 0.5 : 0.8,
    passes: true,
    strength: 1,
    barrier: round.barrier,
    duration: 1,
    symbol: round.symbol,
    stake: round.stake,
    smart: round,
});

/** Presents a Differs round the way the rest of the hook expects a signal. */
const differsSignalOf = (round: DiffersRound): NexoraSignal => ({
    family: 'differs_printer',
    contract_type: round.contract_type,
    label: round.label,
    predictionText: round.isRecovery ? 'Recovering — last digit even' : `Next digit ≠ ${round.barrier}`,
    // The real odds, not a model output: 9 digits in 10 for a Differs, 5 in 10
    // for the Even that recovers it.
    conf: round.isRecovery ? 0.5 : 0.9,
    passes: true,
    strength: 1,
    barrier: round.barrier,
    duration: 1,
    symbol: round.symbol,
    stake: round.stake,
    differs: round,
});

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Over 2 + Under 7, bought on the same tick.
 *
 * Over 2 wins on digits 3-9; Under 7 wins on 0-6. Digits 3,4,5,6 win BOTH legs;
 * everything else wins exactly one and loses the other, so the round only turns
 * a profit when the middle band lands.
 *
 * Ungated by request: it trades every tick rather than waiting for 3-6 to take
 * an unusual share of the window. The reading is still reported so the run is
 * readable, but it no longer decides anything. Both legs pay roughly 1.36x and
 * the band is 40% of a uniform distribution, so a round carries a small
 * negative edge; the profit target and max-loss guard are what bound a session.
 */
const over2Under7Signal = (quotes: number[], decimals: number): NexoraSignal => {
    const win = quotes.map(q => lastDigitOf(q, decimals)).slice(-DIGIT_WINDOW);
    const counts = new Array(10).fill(0);
    for (const d of win) counts[d]++;
    const n = win.length || 1;
    const pMiddle = (counts[3] + counts[4] + counts[5] + counts[6]) / n;

    return {
        family: 'over2_under7',
        // The engine buys `legs`; this keeps the single-contract field honest
        // for anything that reads it without looking for a combo.
        contract_type: 'DIGITOVER',
        barrier: 2,
        label: 'Over 2 + Under 7',
        predictionText: `Next digit in 3-6 (${(pMiddle * 100).toFixed(0)}% recently)`,
        conf: pMiddle,
        passes: true,
        strength: Math.max(0, (pMiddle - 0.4) / 0.6),
        duration: 1,
        legs: [
            { contract_type: 'DIGITOVER', label: 'Over 2', barrier: 2, duration: 1 },
            { contract_type: 'DIGITUNDER', label: 'Under 7', barrier: 7, duration: 1 },
        ],
    };
};

// Cache the symbol catalogue once (used only for pip → decimals).
let symbolsCache: Promise<ActiveSymbol[]> | null = null;
const loadSymbols = (): Promise<ActiveSymbol[]> => (symbolsCache ??= getActiveSymbols());

const EMPTY_BEHAVIOUR: DigitBehaviour = {
    dist: Array.from({ length: 10 }, (_, digit) => ({ digit, pct: 0 })),
    evenPct: 50,
    oddPct: 50,
    currentDigit: null,
    recentDirs: [],
    sampleSize: 0,
};

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export const useNexoraBot = (config: NexoraConfig) => {
    const [ticksReady, setTicksReady] = useState(false);
    const [behaviour, setBehaviour] = useState<DigitBehaviour>(EMPTY_BEHAVIOUR);
    const [signal, setSignal] = useState<NexoraSignal | null>(null);
    const [stats, setStats] = useState<SessionStats>({ netProfit: 0, trades: 0, wins: 0, losses: 0 });
    const [journal, setJournal] = useState<JournalEntry[]>([]);
    const [isRunning, setIsRunning] = useState(false);
    const [status, setStatus] = useState<BotStatus>({ kind: 'idle', text: 'Configure your bot and run.' });
    const [sessionResult, setSessionResult] = useState<SessionResult | null>(null);

    const quotesRef = useRef<number[]>([]);
    // Smart AI scans several markets at once, so it keeps a price window per
    // symbol rather than the single one the family models read.
    const windowsRef = useRef<Record<string, number[]>>({});
    const smartRef = useRef(freshSmartAiState());
    const differsRef = useRef(freshDiffersState());
    const decimalsRef = useRef(2);
    const cfgRef = useRef(config);
    cfgRef.current = config;

    // Admin (fake-trade) mode — when active, trades are simulated instead of real.
    const admin = useAdminOptional();
    const adminRef = useRef(admin);
    adminRef.current = admin;
    // Portfolio feed, so simulated trades still show in Open Positions.
    const portfolio = usePortfolioOptional();
    const portfolioRef = useRef(portfolio);
    portfolioRef.current = portfolio;

    const runningRef = useRef(false);
    const inFlightRef = useRef(false);
    const stepRef = useRef(0);
    // Mix mode: index of the family whose turn it is + a quiet counter, so we
    // keep the enabled families balanced without stalling.
    const mixTurnRef = useRef(0);
    const mixWaitRef = useRef(0);
    const netRef = useRef(0);
    const statsRef = useRef<SessionStats>({ netProfit: 0, trades: 0, wins: 0, losses: 0 });
    /* An array, because a combo round has one subscription per leg. Holding
       only the first would leak the rest when a run is stopped or unmounted. */
    const pocSubRef = useRef<Subscription[]>([]);
    const journalIdRef = useRef(0);

    const pushJournal = useCallback((entry: Omit<JournalEntry, 'id'>) => {
        const id = ++journalIdRef.current;
        setJournal(prev => [{ id, ...entry }, ...prev].slice(0, 12));
    }, []);

    const stopInternal = useCallback((reason: 'user' | 'target' | 'maxloss' | 'error', message?: string) => {
        runningRef.current = false;
        setIsRunning(false);
        if (reason === 'target') setStatus({ kind: 'target', text: 'Profit target reached 🎯' });
        else if (reason === 'maxloss') setStatus({ kind: 'error', text: 'Max loss reached — bot stopped.' });
        else if (reason === 'error') setStatus({ kind: 'error', text: message ?? 'Bot stopped on error.' });
        else setStatus({ kind: 'idle', text: 'Bot stopped.' });

        // Surface a result modal when the session ends on a target/loss boundary.
        if (reason === 'target' || reason === 'maxloss') {
            setSessionResult({ reason, currency: cfgRef.current.currency, ...statsRef.current });
        }
    }, []);

    const clearSessionResult = useCallback(() => setSessionResult(null), []);

    const refreshDisplay = useCallback(() => {
        const q = quotesRef.current;
        const dec = decimalsRef.current;
        if (q.length < 6) return;

        const win = q.slice(-100);
        const digits = win.map(p => lastDigitOf(p, dec));
        const counts = new Array(10).fill(0);
        for (const d of digits) counts[d]++;
        const dist = counts.map((c, digit) => ({ digit, pct: (c / digits.length) * 100 }));
        const evenCount = digits.filter(d => d % 2 === 0).length;
        const evenPct = (evenCount / digits.length) * 100;

        const recentDirs: ('up' | 'down')[] = [];
        for (let i = Math.max(1, q.length - 15); i < q.length; i++) recentDirs.push(q[i] > q[i - 1] ? 'up' : 'down');

        setBehaviour({
            dist,
            evenPct,
            oddPct: 100 - evenPct,
            currentDigit: lastDigitOf(q[q.length - 1], dec),
            recentDirs,
            sampleSize: digits.length,
        });

        const cfg = cfgRef.current;
        if (cfg.strategy === 'smart_ai') {
            const round = chooseSmartAiRound(windowsRef.current, smartRef.current, cfg.stake);
            setSignal(round ? smartSignalOf(round) : null);
        } else if (cfg.strategy === 'differs_printer') {
            const round = chooseDiffersRound(
                windowsRef.current,
                differsRef.current,
                cfg.stake,
                cfg.recoveryStart ?? DEFAULT_RECOVERY_START,
                cfg.risk !== 'high'
            );
            setSignal(round ? differsSignalOf(round) : null);
        } else {
            setSignal(currentSignal(cfg.strategy, q, dec, cfg.risk, cfg.families ?? DEFAULT_FAMILIES));
        }
    }, []);

    const onContractSettled = useCallback(
        (profit: number, sig: NexoraSignal) => {
            const won = profit >= 0;
            netRef.current = round2(netRef.current + profit);
            const s = statsRef.current;
            s.netProfit = netRef.current;
            s.trades += 1;
            if (won) s.wins += 1;
            else s.losses += 1;
            setStats({ ...s });
            stepRef.current = won ? 0 : stepRef.current + 1;
            pushJournal({
                result: won ? 'win' : 'loss',
                text: `${sig.label} • ${won ? '+' : ''}${profit.toFixed(2)}`,
                profit,
            });
            inFlightRef.current = false;
            if (sig.smart) settleSmartAiRound(smartRef.current, sig.smart, profit);
            if (sig.differs) settleDiffersRound(differsRef.current, profit);

            const cfg = cfgRef.current;
            if (netRef.current >= cfg.profitTarget) {
                stopInternal('target');
                return;
            }
            if (netRef.current <= -Math.abs(cfg.maxLoss)) {
                stopInternal('maxloss');
                return;
            }
            if (runningRef.current) setStatus({ kind: 'running', text: 'Scanning market for the next signal…' });
        },
        [pushJournal, stopInternal]
    );

    const placeTrade = useCallback(
        async (sig: NexoraSignal) => {
            inFlightRef.current = true;
            const cfg = cfgRef.current;
            const prof = RISK[cfg.risk];
            // Smart AI sizes its own stake — flat for the rotation, doubling up the
            // recovery ladder — so the risk profile's martingale does not apply to it.
            const stake =
                sig.stake ??
                round2(cfg.stake * Math.pow(prof.martingale, Math.min(stepRef.current, prof.maxStep)));
            const symbol = sig.symbol ?? cfg.symbol;
            const duration = sig.duration ?? (sig.family === 'rise_fall' ? prof.riseDuration : 1);

            setStatus({
                kind: 'trading',
                text: `Trading ${sig.label} • $${stake.toFixed(2)} • ${(sig.conf * 100).toFixed(0)}% confidence`,
            });

            // ── Admin fake-trade path: simulate the outcome, no real order ──
            const adminCtx = adminRef.current;
            if (adminCtx?.active) {
                // Each leg is its own contract, so each is proposed, simulated
                // and shown separately — a combo round is two positions, and
                // the journal would lie if it showed one.
                const parts = sig.legs ?? [
                    {
                        contract_type: sig.contract_type,
                        label: sig.label,
                        barrier: sig.barrier,
                        duration,
                    },
                ];

                let comboProfit = 0;
                const placed: { contractId: number; profit: number }[] = [];

                /* The tick the round is entered on, quoted to the symbol's own
                   decimals. A simulated contract never reaches Deriv, so nothing
                   else will ever fill in its spots, and the transactions panel
                   would show a dash where every other row shows a price. The
                   feed is the one the signal was read from, so this is the price
                   the round is notionally taken at. */
                const spot = (q?: number) => (q == null ? undefined : q.toFixed(decimalsRef.current));
                /* The traded market's own feed, which is not always the
                   configured one: a Smart AI round picks its own market, and
                   reading the configured symbol's last tick would put another
                   market's price on the row. */
                const feed = () => {
                    const w = windowsRef.current[symbol];
                    // A scanned market gets an empty window before its first tick
                    // lands, so an existing one is not yet a usable one.
                    if (w?.length) return w;
                    // quotesRef is the configured market alone. Another market's
                    // price on this row would be worse than no price at all.
                    return symbol === cfgRef.current.symbol ? quotesRef.current : [];
                };
                const entryQuote = feed()[feed().length - 1];
                const startedAt = Math.floor(Date.now() / 1000);

                /* Every leg of a round is bought on one tick, so one tick has to
                   explain all of them. The verdict is drawn once, the tick is
                   built to produce it, and each leg then reads its own result
                   off that tick — which is what the market does.

                   Drawing a verdict per leg is how Over 2 + Under 7 could report
                   both legs losing, which no digit produces: Over 2 loses on 0-2
                   and Under 7 on 7-9. */
                const dec = decimalsRef.current;
                const roundWin = adminCtx.decideRound(stake);
                const digitRound = parts.every(leg => isDigitContract(leg.contract_type));
                const directionRound =
                    !digitRound && parts.length === 1 && isDirectionContract(parts[0].contract_type);
                const roundDigit = digitRound ? pickRoundDigit(parts, roundWin) : null;

                for (const leg of parts) {
                    const legDuration = leg.duration ?? duration;
                    // Send the REAL proposal first so the simulated payout matches Deriv.
                    const payout = await getProposalPayout({
                        contract_type: leg.contract_type,
                        symbol,
                        amount: stake,
                        duration: legDuration,
                        duration_unit: 't',
                        barrier: leg.barrier,
                        currency: cfg.currency,
                    });
                    /* The tick settles the leg wherever a tick can be built for
                       it. Anything else — a tick-high round, say — keeps the
                       round's own verdict, since there is no spot to construct
                       that would mean anything. */
                    const legWin = roundDigit == null ? roundWin : digitWins(leg.contract_type, leg.barrier, roundDigit);
                    const outcome = adminCtx.simulate(
                        stake,
                        leg.contract_type,
                        leg.barrier,
                        payout ?? undefined,
                        legWin
                    );
                    if (outcome.insufficient) {
                        pushJournal({ result: 'error', text: 'Insufficient balance' });
                        inFlightRef.current = false;
                        stopInternal('error', 'Insufficient balance');
                        return;
                    }
                    comboProfit = round2(comboProfit + outcome.profit);
                    const contractId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
                    placed.push({ contractId, profit: outcome.profit });
                    // Show the simulated trade live in Open Positions with its fixed
                    // value (like a real position), then settle after its duration.
                    portfolioRef.current?.addAdminPosition({
                        contract_id: contractId,
                        contract_type: leg.contract_type,
                        display_name: symbolDisplayName(symbol),
                        underlying: symbol,
                        buy_price: stake,
                        bid_price: round2(Math.max(0, stake + outcome.profit)),
                        profit: outcome.profit,
                        currency: cfg.currency,
                        purchase_time: startedAt,
                        entry_spot: entryQuote,
                        entry_spot_display_value: spot(entryQuote),
                        entry_tick_time: startedAt,
                        date_start: startedAt,
                        tick_count: legDuration,
                        barrier: leg.barrier == null ? undefined : String(leg.barrier),
                    });
                }

                if (sig.smart) markSmartAiPlaced(smartRef.current, sig.smart);
                if (sig.differs) markDiffersPlaced(differsRef.current, sig.differs);
                const settleMs = duration * 1000 + 400 + Math.random() * 400;
                setTimeout(() => {
                    /* Built from the verdict, not read off the feed. A digit
                       round keeps the market's own price and overwrites only the
                       last digit, so the level is real and the fiction is one
                       digit wide. A direction round has to move the whole quote,
                       because where the exit sits against the entry IS its
                       result and a forced digit would say nothing. */
                    const live = feed()[feed().length - 1] ?? entryQuote;
                    let exitStr: string | undefined;
                    if (roundDigit != null && live != null) {
                        exitStr = withLastDigit(live, dec, roundDigit);
                    } else if (directionRound && entryQuote != null) {
                        exitStr = directionExit(entryQuote, parts[0].contract_type, roundWin, dec);
                    } else {
                        exitStr = spot(live);
                    }
                    const exit = {
                        exit_tick: exitStr == null ? undefined : Number(exitStr),
                        exit_tick_display_value: exitStr,
                        exit_tick_time: Math.floor(Date.now() / 1000),
                    };
                    for (const p of placed) portfolioRef.current?.settleAdminPosition(p.contractId, p.profit, exit);
                    // One round, one settlement: the legs net off against each other.
                    onContractSettled(comboProfit, sig);
                }, settleMs);
                return;
            }

            const parts = sig.legs ?? [
                { contract_type: sig.contract_type, label: sig.label, barrier: sig.barrier, duration },
            ];

            /* Fired together, not one after another. These are one-tick
               contracts: waiting for the first leg's reply before sending the
               second costs a full round trip to Deriv, and if that crosses a
               tick boundary the legs settle against different digits — which
               is two unrelated bets, not this strategy. */
            const results = await Promise.all(
                parts.map(leg =>
                    buyWithParameters({
                        contract_type: leg.contract_type,
                        symbol,
                        amount: stake,
                        duration: leg.duration ?? duration,
                        duration_unit: 't',
                        barrier: leg.barrier,
                        currency: cfg.currency,
                    }).catch(
                        (err): BuyResult => ({
                            error: { code: 'BuyFailed', message: String(err?.message ?? err) },
                        })
                    )
                )
            );

            const bought = results.filter(r => !r.error && r.contract_id).map(r => r.contract_id as number);
            const rejected = results.filter(r => r.error || !r.contract_id);

            if (!bought.length) {
                const msg = rejected[0]?.error?.message ?? 'Trade rejected';
                pushJournal({ result: 'error', text: msg });
                inFlightRef.current = false;
                stopInternal('error', msg);
                return;
            }

            /* A partial fill still has to settle. A bought leg is live and
               cannot be unbought, so the round counts what it got rather than
               stopping and leaving that contract unwatched — which would drop
               its profit out of the session's figures entirely. */
            if (rejected.length) {
                pushJournal({
                    result: 'error',
                    text: `${rejected.length} of ${parts.length} contracts rejected — settling the rest`,
                });
            }

            if (sig.smart) markSmartAiPlaced(smartRef.current, sig.smart);
            if (sig.differs) markDiffersPlaced(differsRef.current, sig.differs);

            /* The round settles only once every leg has. A combo's legs net off
               against each other, so reporting the first one to come back would
               hand the martingale and the max-loss guard a number that is not
               the round's result. */
            let pending = bought.length;
            let comboProfit = 0;
            const subs: Awaited<ReturnType<typeof subscribeOpenContract>>[] = [];

            for (const contractId of bought) {
                const sub = await subscribeOpenContract(contractId, (poc: any) => {
                    if (!poc?.is_sold) return;
                    comboProfit = round2(comboProfit + (Number(poc.profit) || 0));
                    pending -= 1;
                    if (pending > 0) return;
                    for (const s of subs) s?.forget();
                    pocSubRef.current = [];
                    onContractSettled(comboProfit, sig);
                });
                subs.push(sub);
            }
            // Kept so an external stop can still cancel every leg's stream.
            pocSubRef.current = subs;
        },
        [onContractSettled, pushJournal, stopInternal]
    );

    const maybeTrade = useCallback(() => {
        if (!runningRef.current || inFlightRef.current) return;
        const q = quotesRef.current;
        const cfg = cfgRef.current;
        const strat = cfg.strategy;
        /* Warm-up on the selected symbol, for the strategies that model it. A
           self-scanning one does not read this window at all — it has its own
           per-market floor inside the scan — so waiting on a feed it never
           trades would hold it up for nothing. */
        if (q.length < 18 && !isSelfScanning(strat)) return;

        let pick: NexoraSignal | null = null;
        if (isPremiumStrategy(strat)) {
            const s = premiumSignal(strat, q, decimalsRef.current, cfg.risk);
            if (s?.passes) pick = s;
            if (!pick) return;
            void placeTrade(pick);
            return;
        }

        // A combo owns its own legs and is not one of the families, so it is
        // routed out before they are evaluated.
        if (strat === 'over2_under7') {
            void placeTrade(over2Under7Signal(q, decimalsRef.current));
            return;
        }

        // Smart AI picks its own market and stake and never consults the family
        // models, so it is routed out before they are evaluated. A null round means
        // nothing is streaming yet, or a fresh ladder is still waiting for its two
        // odd digits — either way, hold and look again on the next tick.
        if (strat === 'smart_ai') {
            const round = chooseSmartAiRound(windowsRef.current, smartRef.current, cfg.stake);
            if (!round) return;
            if (wouldBreachMaxLoss(netRef.current, cfg.maxLoss, round)) {
                stopInternal('maxloss');
                return;
            }
            void placeTrade(smartSignalOf(round));
            return;
        }

        /* Differs scans its own markets and runs the printer's ladder, so it is
           routed out here too. A null round means nothing is streaming yet, or
           a fresh ladder is still waiting on its pinned market — either way,
           hold and look again on the next tick.

           The ladder is uncapped, so this guard is the only thing standing
           between a deep rung and an account: it is checked against the round's
           worst case BEFORE the buy, not only after it settles. */
        if (strat === 'differs_printer') {
            const round = chooseDiffersRound(
                windowsRef.current,
                differsRef.current,
                cfg.stake,
                cfg.recoveryStart ?? DEFAULT_RECOVERY_START,
                cfg.risk !== 'high'
            );
            if (!round) return;
            if (differsWouldBreachMaxLoss(netRef.current, cfg.maxLoss, round)) {
                stopInternal('maxloss');
                return;
            }
            void placeTrade(differsSignalOf(round));
            return;
        }

        const sigs = evaluateFamilies(q, decimalsRef.current, cfg.risk);
        if (strat === 'mix') {
            // Round-robin across families so the split stays balanced; if the
            // family whose turn it is stays quiet, let another go once.
            const fams = cfg.families ?? DEFAULT_FAMILIES;
            const turn = mixTurnRef.current % fams.length;
            const turnSig = sigs[fams[turn]];
            if (turnSig.passes) {
                pick = turnSig;
                mixTurnRef.current = (turn + 1) % fams.length;
                mixWaitRef.current = 0;
            } else if (mixWaitRef.current >= 10) {
                const alt = fams.map(f => sigs[f]).find(s => s.family !== turnSig.family && s.passes);
                if (alt) {
                    pick = alt;
                    mixWaitRef.current = 0;
                } else {
                    mixWaitRef.current += 1;
                }
            } else {
                mixWaitRef.current += 1;
            }
        } else {
            const s = sigs[strat];
            if (s.passes) pick = s;
        }

        if (!pick) return;
        void placeTrade(pick);
    }, [placeTrade, stopInternal]);

    /* Held in a ref so the multi-market feed below can prompt a decision
       without taking `maybeTrade` as a dependency — it is a new closure on most
       renders, and depending on it would tear down and reopen five tick
       subscriptions every time. */
    const maybeTradeRef = useRef(maybeTrade);
    maybeTradeRef.current = maybeTrade;

    const handleTick = useCallback(
        (msg: any) => {
            if (msg?.history?.prices) {
                quotesRef.current = msg.history.prices.map(Number).slice(-500);
                windowsRef.current[cfgRef.current.symbol] = quotesRef.current;
                setTicksReady(true);
                refreshDisplay();
                return;
            }
            if (msg?.tick?.quote != null) {
                quotesRef.current.push(Number(msg.tick.quote));
                if (quotesRef.current.length > 600) quotesRef.current.shift();
                // Re-pointed every tick rather than once: the history message above
                // replaces the array outright instead of mutating it.
                windowsRef.current[cfgRef.current.symbol] = quotesRef.current;
                setTicksReady(true);
                refreshDisplay();
                maybeTrade();
            }
        },
        [refreshDisplay, maybeTrade]
    );

    /**
     * Reset on the drawer's Reset.
     *
     * The card's Total P/L is this hook's own running total, not a sum over
     * the portfolio's session history, so clearing that history left the
     * figure standing. The drawer bumps `clearedAt`; this clears the counters
     * behind the figure along with the journal and the last session's result.
     *
     * A running bot is left alone, matching what Reset already does elsewhere:
     * `netRef` is what the profit target and max loss are measured against, so
     * zeroing it mid-run would quietly move both goalposts.
     */
    const clearedAt = portfolio?.clearedAt ?? 0;
    useEffect(() => {
        if (clearedAt === 0) return; // the initial value, not a reset
        if (runningRef.current) return;

        netRef.current = 0;
        statsRef.current = { netProfit: 0, trades: 0, wins: 0, losses: 0 };
        setStats({ netProfit: 0, trades: 0, wins: 0, losses: 0 });
        setJournal([]);
        setSessionResult(null);
    }, [clearedAt]);

    // (Re)subscribe to the tick feed whenever the symbol changes.
    useEffect(() => {
        let active = true;
        let sub: Subscription | null = null;
        setTicksReady(false);
        setBehaviour(EMPTY_BEHAVIOUR);
        setSignal(null);
        quotesRef.current = [];

        (async () => {
            try {
                const syms = await loadSymbols();
                if (!active) return;
                const found = syms.find(x => x.symbol === config.symbol);
                decimalsRef.current = found ? decimalsFromPip(found.pip) : 2;
            } catch {
                decimalsRef.current = 2;
            }
            try {
                sub = await subscribeTicks({ symbol: config.symbol, style: 'ticks', count: 500, onData: handleTick });
                if (!active) sub.forget();
            } catch {
                if (active) setStatus({ kind: 'error', text: 'Could not load market ticks.' });
            }
        })();

        return () => {
            active = false;
            sub?.forget();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [config.symbol]);

    /**
     * A self-scanning strategy ranks five markets against each other, so it
     * needs all five streaming, not just the selected one.
     *
     * Smart AI and Differs trade the same 1-second family, so one feed serves
     * both; the union is taken rather than either list so adding a strategy on
     * a different set of markets cannot silently leave it unfed.
     *
     * The selected symbol is deliberately skipped — the feed above already
     * covers it and mirrors it into the same window store. Asking for it twice
     * would be a second identical subscription on one connection, which Deriv
     * refuses outright (`AlreadySubscribed`).
     */
    const scansMarkets = isSelfScanning(config.strategy);
    useEffect(() => {
        if (!scansMarkets) return;
        let active = true;
        const subs: Subscription[] = [];

        (async () => {
            for (const symbol of new Set([...SMART_AI_MARKETS, ...DIFFERS_MARKETS])) {
                if (symbol === config.symbol) continue;
                try {
                    const sub = await subscribeTicks({
                        symbol,
                        style: 'ticks',
                        count: 500,
                        onData: (msg: any) => {
                            if (msg?.history?.prices) {
                                windowsRef.current[symbol] = msg.history.prices.map(Number).slice(-500);
                            } else if (msg?.tick?.quote != null) {
                                const window = (windowsRef.current[symbol] ??= []);
                                window.push(Number(msg.tick.quote));
                                if (window.length > 600) window.shift();
                                /* A self-scanning strategy trades THESE markets,
                                   so these are the ticks it should decide on.
                                   It used to decide only when the selected
                                   symbol ticked — a market it never buys on,
                                   left in a selector it cannot even use — which
                                   paced it at that market's tick rate and ran it
                                   at half speed behind a 2-second index. The
                                   in-flight guard inside makes the extra calls
                                   no-ops while a round is live. */
                                maybeTradeRef.current();
                            }
                        },
                    });
                    if (!active) sub.forget();
                    else subs.push(sub);
                } catch {
                    // One market failing to open is survivable: the scan only
                    // considers markets that are actually streaming.
                }
            }
        })();

        return () => {
            active = false;
            subs.forEach(sub => sub.forget());
            windowsRef.current = {};
        };
    }, [scansMarkets, config.symbol]);

    // Tear down on unmount.
    useEffect(
        () => () => {
            runningRef.current = false;
            for (const sub of pocSubRef.current) sub?.forget();
        },
        []
    );

    const start = useCallback(() => {
        netRef.current = 0;
        stepRef.current = 0;
        mixTurnRef.current = 0;
        mixWaitRef.current = 0;
        smartRef.current = freshSmartAiState();
        differsRef.current = freshDiffersState();
        statsRef.current = { netProfit: 0, trades: 0, wins: 0, losses: 0 };
        setStats({ ...statsRef.current });
        setJournal([]);
        setSessionResult(null);
        runningRef.current = true;
        setIsRunning(true);
        setStatus({ kind: 'running', text: 'Scanning market for the next signal…' });
    }, []);

    const stop = useCallback(() => stopInternal('user'), [stopInternal]);

    return {
        ticksReady,
        behaviour,
        signal,
        stats,
        journal,
        isRunning,
        status,
        sessionResult,
        clearSessionResult,
        start,
        stop,
    };
};
