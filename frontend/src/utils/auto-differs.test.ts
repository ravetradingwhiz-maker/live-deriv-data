import { describe, expect, it } from 'vitest';
import {
    chooseDiffersRound,
    freshDiffersState,
    markDiffersPlaced,
    nextDiffersStake,
    settleDiffersRound,
    wouldBreachMaxLoss,
    type DiffersRound,
    type DiffersState,
} from './auto-differs';

/**
 * The strategy reads last digits off prices, so a market is built from the
 * digits it should show. Two decimals, which `pipSizeOf` recovers from the
 * sample as long as one price in the series ends in a non-zero digit.
 */
const marketOf = (digits: number[]): number[] => digits.map(d => Number(`100.0${d}`));

/** A market long enough to be usable, ending on the digits given. */
const streaming = (tail: number[] = [], filler = 0, length = 500): number[] => {
    const body = new Array(Math.max(0, length - tail.length)).fill(filler);
    return marketOf([...body, ...tail]);
};

/** Alternating evens and odds, so the even share is exactly 0.5 — not dominant. */
const balanced = (length = 500): number[] =>
    marketOf(Array.from({ length }, (_, i) => (i % 2 === 0 ? 2 : 3)));

/** A plain majority of evens, which is what the dominance read asks for. */
const evenLeaning = (tail: number[] = []): number[] => streaming(tail, 2);

const WINDOWS = {
    '1HZ10V': evenLeaning(),
    '1HZ25V': evenLeaning(),
    '1HZ50V': evenLeaning(),
    '1HZ75V': evenLeaning(),
    '1HZ100V': evenLeaning(),
};

const place = (state: DiffersState, round: DiffersRound, profit: number): void => {
    markDiffersPlaced(state, round);
    settleDiffersRound(state, profit);
};

describe('the base round', () => {
    it('buys Differs on the rarest digit of the rarest market', () => {
        /* Every market is 500 twos except 1HZ50V, where a single 7 among the
           twos makes 7 the rarest digit anywhere — 0 appears nowhere, so the
           tie is broken by the lowest digit on the other markets, whose rarest
           digit has share 0. 1HZ50V must therefore NOT be the pick: its rarest
           digit is less rare than theirs. */
        const windows = { ...WINDOWS, '1HZ50V': evenLeaning([7]) };
        const round = chooseDiffersRound(windows, freshDiffersState(), 1, 6);

        expect(round?.contract_type).toBe('DIGITDIFF');
        expect(round?.isRecovery).toBe(false);
        expect(round?.symbol).not.toBe('1HZ50V');
        // A digit that never appears is the rarest there is.
        expect(round?.barrier).toBe(0);
    });

    it('stakes the configured base stake', () => {
        expect(chooseDiffersRound(WINDOWS, freshDiffersState(), 2.5, 6)?.stake).toBe(2.5);
    });

    it('never reuses the market it just traded', () => {
        const state = freshDiffersState();
        const first = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        markDiffersPlaced(state, first);

        expect(chooseDiffersRound(WINDOWS, state, 1, 6)?.symbol).not.toBe(first.symbol);
    });

    it('reuses the market it just traded rather than stalling when it is the only one', () => {
        const only = { '1HZ100V': evenLeaning() };
        const state = freshDiffersState();
        const first = chooseDiffersRound(only, state, 1, 6)!;
        expect(first.symbol).toBe('1HZ100V');
        markDiffersPlaced(state, first);

        /* The exclusion would leave nothing to trade, so it is dropped. Waiting
           on a second feed that is not coming is worse than repeating a market. */
        expect(chooseDiffersRound(only, state, 1, 6)?.symbol).toBe('1HZ100V');
    });

    it('holds when nothing is streaming enough history', () => {
        expect(chooseDiffersRound({ '1HZ10V': marketOf([1, 2, 3]) }, freshDiffersState(), 1, 6)).toBeNull();
    });
});

describe('entering recovery', () => {
    it('a losing base round opens the ladder at the configured rung, not the lost stake', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 20, 6)!;
        place(state, base, -20);

        expect(state.deficit).toBe(20);
        // 6, because the opening rung is its own setting — not 20, and not 40.
        expect(nextDiffersStake(state, 20, 6)).toBe(6);
    });

    it('pins the ladder to the market that lost', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        /* The wait is read on the pinned market, so it has to be the one made
           ready — that is the next test. Here it is made ready so the pin
           itself can be seen. */
        const ready = { ...WINDOWS, [base.symbol]: evenLeaning([3, 5]) };
        const rung = chooseDiffersRound(ready, state, 1, 6);
        expect(rung?.contract_type).toBe('DIGITEVEN');
        expect(rung?.symbol).toBe(base.symbol);
    });

    it('holds the first rung until the pinned market ends on two odd digits', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        // Even-leaning everywhere, but no market ends on two odds.
        expect(chooseDiffersRound(WINDOWS, state, 1, 6)).toBeNull();

        const ready = { ...WINDOWS, [base.symbol]: evenLeaning([3, 5]) };
        expect(chooseDiffersRound(ready, state, 1, 6)?.symbol).toBe(base.symbol);
    });

    it('holds the first rung while the pinned market is not even-leaning', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        /* Two odd digits at the end, but the wider window is exactly half even,
           which is not a majority. Both halves of the wait must hold on the
           same pass. */
        const oddTail = [...balanced(498), ...marketOf([3, 5])];
        expect(chooseDiffersRound({ ...WINDOWS, [base.symbol]: oddTail }, state, 1, 6)).toBeNull();
    });

    it('skips the wait entirely at high risk', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        /* Nothing is ready: no market ends on two odd digits. The wait is what
           held this round, and at high risk there is no wait. */
        expect(chooseDiffersRound(WINDOWS, state, 1, 6, true)).toBeNull();

        const rung = chooseDiffersRound(WINDOWS, state, 1, 6, false);
        expect(rung?.contract_type).toBe('DIGITEVEN');
        expect(rung?.symbol).toBe(base.symbol);
        expect(rung?.stake).toBe(6);
    });

    it('waits on the pinned market alone, not on whichever market is ready', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        const other = Object.keys(WINDOWS).find(s => s !== base.symbol)!;
        // Another market satisfies the wait; the pinned one does not.
        expect(chooseDiffersRound({ ...WINDOWS, [other]: evenLeaning([3, 5]) }, state, 1, 6)).toBeNull();
    });
});

describe('climbing the ladder', () => {
    /** A state sitting on an open ladder, one rung already placed at `stake`. */
    const laddered = (stake: number, won: boolean): DiffersState => ({
        ...freshDiffersState(),
        deficit: 20,
        lastRecoveryStake: stake,
        lastRecoveryWon: won,
        waitArmed: false,
        pinnedSymbol: '1HZ10V',
    });

    it('doubles after a losing rung', () => {
        expect(nextDiffersStake(laddered(6, false), 1, 6)).toBe(12);
    });

    it('holds its stake after a winning rung that did not clear the deficit', () => {
        expect(nextDiffersStake(laddered(24, true), 1, 6)).toBe(24);
    });

    it('does not re-arm the wait for rungs after the first', () => {
        const state = laddered(6, false);
        const rung = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        expect(rung.stake).toBe(12);
        place(state, rung, -12);

        /* No market ends on two odd digits, which would hold a first rung.
           This one is not a first rung, so it goes straight in. */
        const next = chooseDiffersRound(WINDOWS, state, 1, 6);
        expect(next).not.toBeNull();
        expect(next?.stake).toBe(24);
    });

    it('keeps climbing past a fourth rung — the max loss is the only brake', () => {
        const state = laddered(6, false);
        for (const expected of [12, 24, 48, 96]) {
            const rung = chooseDiffersRound(WINDOWS, state, 1, 6)!;
            expect(rung.stake).toBe(expected);
            place(state, rung, -expected);
        }
    });

    it('never stakes below the Deriv floor', () => {
        expect(nextDiffersStake({ ...freshDiffersState(), deficit: 5 }, 1, 0.01)).toBe(0.35);
    });
});

describe('leaving recovery', () => {
    it('clears the deficit on a winning rung and hands back to Differs', () => {
        const state = freshDiffersState();
        const base = chooseDiffersRound(WINDOWS, state, 1, 6)!;
        place(state, base, -1);

        const ready = { ...WINDOWS, [base.symbol]: evenLeaning([3, 5]) };
        const rung = chooseDiffersRound(ready, state, 1, 6)!;
        // An Even pays 1.94x, so 6 returns 5.64 — more than the 1 that was owed.
        place(state, rung, 5.64);

        expect(state.deficit).toBe(0);
        expect(state.lastRecoveryStake).toBe(0);
        expect(state.pinnedSymbol).toBe('');
        expect(chooseDiffersRound(ready, state, 1, 6)?.contract_type).toBe('DIGITDIFF');
    });

    it('stays on the ladder when a win does not cover what is owed', () => {
        const state = { ...freshDiffersState(), deficit: 20, pinnedSymbol: '1HZ10V' };
        const rung: DiffersRound = {
            symbol: '1HZ10V',
            contract_type: 'DIGITEVEN',
            stake: 6,
            label: 'Even',
            isRecovery: true,
        };
        place(state, rung, 5.64);

        expect(state.deficit).toBe(14.36);
        expect(chooseDiffersRound(WINDOWS, state, 1, 6)?.contract_type).toBe('DIGITEVEN');
    });
});

describe('the max-loss guard', () => {
    const rung = (stake: number): DiffersRound => ({
        symbol: '1HZ10V',
        contract_type: 'DIGITEVEN',
        stake,
        label: 'Even',
        isRecovery: true,
    });

    it('stops a rung that would carry the session past the limit', () => {
        expect(wouldBreachMaxLoss(-30, 50, rung(48))).toBe(true);
    });

    it('lets a rung through while its worst case stays inside the limit', () => {
        expect(wouldBreachMaxLoss(-30, 50, rung(12))).toBe(false);
    });

    it('is off when no max loss is set', () => {
        expect(wouldBreachMaxLoss(-999, 0, rung(96))).toBe(false);
    });
});
