import { describe, it, expect } from 'vitest';
import { OpenGate, DUPLICATE_OPEN_MS } from './search-modal';

describe('OpenGate', () => {
    it('blocks all subsequent opens after a plain open (keepOpen=false)', () => {
        const gate = new OpenGate();
        expect(gate.admit('chunk-1', false, 1000)).toBe(true);
        expect(gate.admit('chunk-1', false, 1010)).toBe(false);
        expect(gate.admit('chunk-2', false, 5000)).toBe(false);
        expect(gate.admit('chunk-2', true, 5000)).toBe(false);
    });

    it('when keepOpen=true, drops duplicate chunk within DUPLICATE_OPEN_MS but admits other chunks or later opens', () => {
        const gate = new OpenGate();
        expect(gate.admit('chunk-1', true, 1000)).toBe(true);
        expect(gate.admit('chunk-1', true, 1000 + DUPLICATE_OPEN_MS - 1)).toBe(false);
        expect(gate.admit('chunk-2', true, 1100)).toBe(true);
        expect(gate.admit('chunk-2', true, 1100 + DUPLICATE_OPEN_MS)).toBe(true);
    });

    it('release() re-arms the gate after a failed or missing-file open', () => {
        const gate = new OpenGate();
        expect(gate.admit('chunk-1', false, 1000)).toBe(true);
        expect(gate.admit('chunk-2', false, 1100)).toBe(false);
        gate.release();
        expect(gate.admit('chunk-1', false, 1150)).toBe(true);
    });
});
