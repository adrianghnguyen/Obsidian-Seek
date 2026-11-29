import { describe, it, expect } from 'vitest';
import {
    MINOR_CATCHUP_FRACTION,
    classifyCatchUpPresentation,
    honestIndexingRemaining,
    isCatchUpHeldByEnergySaver,
    isCompleteOrMinorCoverageGap,
    isSmallCatchUpPass,
    shouldPreferPassCountsOverCoverage,
} from './catch-up-presentation';

describe('isSmallCatchUpPass', () => {
    it(`uses ${MINOR_CATCHUP_FRACTION} of inventory as the boundary`, () => {
        expect(isSmallCatchUpPass(1, 244)).toBe(true);
        expect(isSmallCatchUpPass(59, 3000)).toBe(true);
        expect(isSmallCatchUpPass(60, 3000)).toBe(false);
        expect(isSmallCatchUpPass(0, 100)).toBe(false);
    });
});

describe('isCompleteOrMinorCoverageGap', () => {
    it('treats complete coverage and sub-2% gaps as quiet, keeping >=2% gaps visible', () => {
        expect(isCompleteOrMinorCoverageGap(4003, 4005)).toBe(true);
        expect(isCompleteOrMinorCoverageGap(3854, 3854)).toBe(true);
        expect(isCompleteOrMinorCoverageGap(3024, 3854)).toBe(false);
        // 80 / 4005 = 1.9975% (< 2%); 81 / 4005 = 2.022% (>= 2%)
        expect(isCompleteOrMinorCoverageGap(3925, 4005)).toBe(true);
        expect(isCompleteOrMinorCoverageGap(3924, 4005)).toBe(false);
        expect(isCompleteOrMinorCoverageGap(0, 0)).toBe(false);
        expect(isCompleteOrMinorCoverageGap(0, -5)).toBe(false);
    });
});

describe('classifyCatchUpPresentation', () => {
    it('classifies 1-file catch-up on a populated vault as quiet', () => {
        const presentation = classifyCatchUpPresentation({
            goodEnough: true,
            inventoryFiles: 244,
            indexingActive: true,
            job: { done: 0, total: 1, kind: 'catchup' },
        });
        expect(presentation).toBe('quiet');
    });

    it('classifies pre-job catchUpPending with a sub-2% pendingCount as quiet', () => {
        expect(classifyCatchUpPresentation({
            goodEnough: true,
            inventoryFiles: 4003,
            indexingActive: false,
            job: null,
            catchUpPending: true,
            pendingCount: 2,
        })).toBe('quiet');

        expect(classifyCatchUpPresentation({
            goodEnough: true,
            inventoryFiles: 4003,
            indexingActive: false,
            job: null,
            catchUpPending: true,
            pendingCount: 100,
        })).toBeNull();

        expect(classifyCatchUpPresentation({
            goodEnough: true,
            inventoryFiles: 4003,
            indexingActive: false,
            job: null,
            catchUpPending: true,
            pendingCount: 0,
        })).toBeNull();
    });
});

describe('shouldPreferPassCountsOverCoverage', () => {
    it('prefers pass counts for catchup kind and for tiny passes without kind', () => {
        expect(shouldPreferPassCountsOverCoverage({ jobKind: 'catchup' })).toBe(true);
        expect(shouldPreferPassCountsOverCoverage({ jobKind: 'full' })).toBe(false);
        expect(shouldPreferPassCountsOverCoverage({
            jobKind: null,
            passTotal: 2,
            inventoryFiles: 244,
        })).toBe(true);
        expect(shouldPreferPassCountsOverCoverage({
            jobKind: null,
            passTotal: 500,
            inventoryFiles: 244,
        })).toBe(false);
    });
});

describe('isCatchUpHeldByEnergySaver', () => {
    it('holds pending catch-up when saver is on and the drain is not running', () => {
        expect(isCatchUpHeldByEnergySaver({
            energySaver: true,
            catchUpPending: true,
            catchUpRunning: false,
        })).toBe(true);
    });

    it('does not hold a live catch-up embed', () => {
        expect(isCatchUpHeldByEnergySaver({
            energySaver: true,
            catchUpPending: true,
            catchUpRunning: true,
            jobKind: 'catchup',
        })).toBe(false);
    });

    it('ignores saver when nothing is queued', () => {
        expect(isCatchUpHeldByEnergySaver({
            energySaver: true,
            catchUpPending: false,
        })).toBe(false);
    });
});

describe('honestIndexingRemaining', () => {
    it('replaces inventory remaining 0 with dirty-queue size', () => {
        expect(honestIndexingRemaining({
            remaining: 0,
            mode: 'indexing',
            job: null,
            dirtyQueueSize: 3,
            flushing: true,
        })).toBe(3);
    });

    it('uses ellipsis when flushing without a job or dirty queue', () => {
        expect(honestIndexingRemaining({
            remaining: 0,
            mode: 'indexing',
            job: null,
            flushing: true,
        })).toBeNull();
    });
});
