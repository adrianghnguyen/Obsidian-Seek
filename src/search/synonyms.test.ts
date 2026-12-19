import { describe, it, expect } from 'vitest';
import {
    buildClasses,
    buildSynonymMap,
    buildPhraseMap,
    matchPhrases,
    isNameShaped,
    phraseKey,
    chunkDeclaresAlias,
    SYNONYM_DF_CEILING,
    SYNONYM_WEIGHT,
    T2_MIN_COUNT,
} from './synonyms';
import { MultiFieldBM25 } from './bm25';
import type { Chunk } from '../types/types';

function makeChunk(id: string, title: string, content: string, aliases: string[] = []): Chunk {
    return {
        chunk_id: id,
        title,
        content,
        note_path: `${id}.md`,
        heading_path: [],
        metadata: { tags: [], aliases, created: null, modified: null, properties: {} },
        start_line: 0,
        end_line: 0,
    };
}

describe('buildClasses', () => {
    it('builds one class per note from single-token name + aliases', () => {
        const classes = buildClasses([
            makeChunk('a', 'Lr Home', 'body', ['Lr', 'Lightroom']),
        ]);
        // "Lr Home" is two tokens → not a member; the class is the aliases.
        expect(classes).toEqual([new Set(['lr', 'lightroom'])]);
    });

    it('dedupes chunks of the same note and skips junk members', () => {
        const classes = buildClasses([
            // multi-token alias, 1-char token, and numeric token all drop;
            // class falls below 2 members → no class at all.
            makeChunk('a', 'Alpha Beta', 'x', ['lightroom home', 'q', '2026']),
            { ...makeChunk('a2', 'Alpha Beta', 'second chunk', ['lightroom home']), note_path: 'a.md' },
        ]);
        expect(classes).toEqual([]);
    });

    it('runs members through the query term pipeline (lowercase + depluralize)', () => {
        const classes = buildClasses([
            makeChunk('a', 'Recs', 'body', ['Recommendations']),
        ]);
        expect(classes).toEqual([new Set(['rec', 'recommendation'])]);
    });

    it('keeps single-word camelCase members as ONE token (audit 2026-06-29 #3: derived:false)', () => {
        // singleToken now tokenizes with seekTokenize(derived:false): "MemGraph" /
        // "GraphDB" each stay one canonical token (the additive camelCase split is
        // OFF), so both survive the single-token gate and form a class. Under
        // derived:true they would split to 3 tokens and be rejected — the dropped-
        // alias regression this convergence deliberately avoids while still
        // retiring the last MiniSearch.getDefault('tokenize') caller.
        const classes = buildClasses([
            makeChunk('a', 'MemGraph', 'body', ['GraphDB']),
        ]);
        expect(classes).toEqual([new Set(['memgraph', 'graphdb'])]);
    });
});

describe('chunkDeclaresAlias (incremental rebuild gate)', () => {
    it('is true for any chunk whose note declares ≥1 alias', () => {
        expect(chunkDeclaresAlias(makeChunk('a', 'Lr Home', 'body', ['Lr', 'Lightroom']))).toBe(true);
    });

    it('is false for a no-alias note (a body-only edit cannot change the dictionary)', () => {
        expect(chunkDeclaresAlias(makeChunk('a', 'Plain Note', 'body', []))).toBe(false);
    });

    it('CONSERVATIVE: true even when the alias tokenizes to nothing usable (safe no-op rebuild)', () => {
        // "q" (1 char) and "2026" (numeric) both drop out of buildClasses, so this
        // note forms no class — yet the gate still fires. Over-triggering a no-op
        // rebuild is acceptable; UNDER-triggering would leave mates stale.
        const c = makeChunk('a', 'Alpha Beta', 'body', ['q', '2026']);
        expect(chunkDeclaresAlias(c)).toBe(true);
        expect(buildClasses([c])).toEqual([]); // ...the rebuild it triggers does nothing
    });

    it('agrees with buildClasses on which notes can contribute (no false negatives)', () => {
        // Every note that buildClasses turns into a class MUST be flagged by the
        // gate, or an alias edit could silently skip the rebuild.
        const contributing = makeChunk('a', 'Lr Home', 'body', ['Lr', 'Lightroom']);
        expect(buildClasses([contributing])).not.toEqual([]);
        expect(chunkDeclaresAlias(contributing)).toBe(true);
    });
});

describe('buildSynonymMap', () => {
    it('maps each unambiguous token to its classmates', () => {
        const { mates, stats } = buildSynonymMap([
            makeChunk('a', 'Lr Home', 'body', ['Lr', 'Lightroom']),
        ]);
        expect(mates.get('lr')).toEqual(['lightroom']);
        expect(mates.get('lightroom')).toEqual(['lr']);
        expect(stats.classes).toBe(1);
        expect(stats.triggers).toBe(2);
    });

    it('strict guard: an ambiguous token never triggers', () => {
        // "rohit" is in both people's classes → querying it must not expand.
        const { mates, stats } = buildSynonymMap([
            makeChunk('a', 'Rohit Sharma', 'body', ['Rohit', 'rsharma']),
            makeChunk('b', 'Rohit Kumar', 'body', ['Rohit', 'rkumar']),
        ]);
        expect(mates.has('rohit')).toBe(false);
        expect(stats.droppedAmbiguous).toBe(1);
    });

    it('symmetric guard: an ambiguous token is never INJECTED as a mate either', () => {
        // The trigger guard alone leaves the reverse direction open: querying
        // the unique nickname would inject "rohit", whose postings hit every
        // Rohit in the vault. The mate set must come back empty.
        const { mates } = buildSynonymMap([
            makeChunk('a', 'Rohit Sharma', 'body', ['Rohit', 'rsharma']),
            makeChunk('b', 'Rohit Kumar', 'body', ['Rohit', 'rkumar']),
        ]);
        expect(mates.has('rsharma')).toBe(false);   // only mate was ambiguous → no entry
        expect(mates.has('rkumar')).toBe(false);
    });

    it('df ceiling refuses common-word triggers and mates', () => {
        const chunks = [makeChunk('a', 'Hub', 'body', ['hub', 'zzindex'])];
        const common = new Set(['zzindex']);
        const df = (t: string) => (common.has(t) ? SYNONYM_DF_CEILING + 0.01 : 0.001);
        const { mates, stats } = buildSynonymMap(chunks, df);
        expect(mates.has('zzindex')).toBe(false);   // trigger side refused
        expect(mates.has('hub')).toBe(false);       // its only mate was refused → no entry
        expect(stats.droppedDf).toBeGreaterThan(0);
    });

    it('droppedDf counts unique terms, not checks (trigger + mate side = 1)', () => {
        // "zzindex" is checked twice: once as a trigger, once as hub's mate
        // candidate. The telemetry must report one dropped term, not two.
        const chunks = [makeChunk('a', 'Hub', 'body', ['hub', 'zzindex'])];
        const common = new Set(['zzindex']);
        const df = (t: string) => (common.has(t) ? SYNONYM_DF_CEILING + 0.01 : 0.001);
        const { stats } = buildSynonymMap(chunks, df);
        expect(stats.droppedDf).toBe(1);
    });

    it('version-pair guard refuses numeric-suffix version mates (ckg / ckg4)', () => {
        const chunks = [makeChunk('a', 'CKG', 'body', ['ckg', 'ckg4'])];
        const { mates, stats } = buildSynonymMap(chunks);
        expect(mates.get('ckg')).toBeUndefined();
        expect(mates.get('ckg4')).toBeUndefined();
        expect(stats.droppedVersionPair).toBeGreaterThan(0);
    });
});

describe('Synonyms v2 — isNameShaped & phraseKey', () => {
    it('accepts acronyms, mixed-case acronyms, and Title-Cased single words; rejects prose/digits', () => {
        expect(isNameShaped('QU')).toBe(true);
        expect(isNameShaped('PsW')).toBe(true);
        expect(isNameShaped('Lightroom')).toBe(true);
        expect(isNameShaped('eames')).toBe(false);
        expect(isNameShaped('200')).toBe(false);
        expect(isNameShaped('two words')).toBe(false);
    });

    it('phraseKey accepts 2..4 canonical tokens and rejects stopwords/CJK/singletons', () => {
        expect(phraseKey('Query Understanding')).toEqual(['query', 'understanding']);
        expect(phraseKey('The Query')).toBeNull();
        expect(phraseKey('Single')).toBeNull();
        expect(phraseKey('one two three four five')).toBeNull();
    });
});

describe('Synonyms v2 — buildPhraseMap & matchPhrases', () => {
    it('requires T2_MIN_COUNT unless T1-confirmed, filters noise/collisions, and matches longest phrase', () => {
        const t1 = buildSynonymMap([makeChunk('lc', 'Lightroom Classic', 'body', ['LrC', 'Lightroom'])]);
        const pm = buildPhraseMap([
            { target: 'Query Understanding', display: 'QU', count: T2_MIN_COUNT },
            { target: 'Single Occurrence', display: 'SO', count: 1 },
            { target: 'Lightroom Classic', display: 'LrC', count: 1 }, // T1-confirmed!
            { target: 'Acrobat Reader', display: 'DC', count: 5 },
            { target: 'DC Home', display: 'DC', count: 5 },        // DC collides across targets
            { target: 'Meeting Notes', display: 'MN', count: 5 },  // 2-token all-generic dropped by df
        ], t => (t === 'meeting' || t === 'note' ? SYNONYM_DF_CEILING + 0.02 : 0.001), t1);

        expect(matchPhrases('query understanding roadmap', pm)).toEqual([
            { mate: 'qu', sources: ['query', 'understanding'] },
        ]);
        expect(matchPhrases('single occurrence', pm)).toEqual([]);
        expect(matchPhrases('lightroom classic export', pm)).toEqual([
            { mate: 'lrc', sources: ['lightroom', 'classic'] },
        ]);
        expect(matchPhrases('acrobat reader', pm)).toEqual([]);
        expect(matchPhrases('meeting notes', pm)).toEqual([]);
    });

    it('injects phraseMates into MultiFieldBM25 without breaking coverage or matchedTermMask', () => {
        const chunks = [
            makeChunk('doc-qu', 'QU Architecture', 'QU pipeline notes'),
            makeChunk('doc-other', 'Query Guide', 'Query guide only'),
        ];
        const bm25 = new MultiFieldBM25();
        bm25.fit(chunks, new Map(chunks.map(c => [c.chunk_id, c.content])));

        const pm = buildPhraseMap([{ target: 'Query Understanding', display: 'QU', count: 3 }]);
        const phraseMates = matchPhrases('query understanding', pm);
        const res = bm25.getScoresWithCoverage('query understanding', {
            synonyms: { map: new Map(), weight: SYNONYM_WEIGHT, phraseMates },
        });
        expect(res.scores[0]).toBeGreaterThan(0);
        expect(res.coverage[0]).toBe(1); // mate credits both 'query' and 'understand'
        expect(res.matchedTermMask[0]).toBeGreaterThan(0);
    });
});
