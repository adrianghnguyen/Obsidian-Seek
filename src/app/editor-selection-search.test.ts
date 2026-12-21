import { describe, expect, it, vi } from 'vitest';
import {
    addSearchSelectionMenuItem,
    captureActiveEditorSelection,
    captureEditorSelection,
    normalizeSelectionQuery,
    type EditorSelectionSearch,
} from './editor-selection-search';

function mockEditor(text: string, from = { line: 2, ch: 4 }, to = { line: 2, ch: 18 }) {
    return {
        getSelection: vi.fn(() => text),
        getCursor: vi.fn((which?: 'from' | 'to' | 'head' | 'anchor') => (which === 'to' ? to : from)),
    };
}

function mockMenu() {
    let title = '';
    let icon = '';
    let clickFn: (() => void) | undefined;
    const item = {
        setTitle(t: string) { title = t; return item; },
        setIcon(i: string) { icon = i; return item; },
        onClick(fn: () => void) { clickFn = fn; return item; },
    };
    const addItem = vi.fn((cb: (i: typeof item) => void) => {
        cb(item);
        return menu;
    });
    const menu = { addItem };
    return {
        menu,
        addItem,
        getTitle: () => title,
        getIcon: () => icon,
        triggerClick: () => clickFn?.(),
    };
}

describe('normalizeSelectionQuery', () => {
    it('returns empty string for empty or whitespace-only input', () => {
        expect(normalizeSelectionQuery('')).toBe('');
        expect(normalizeSelectionQuery('   \n\t  ')).toBe('');
    });

    it('keeps plain single-word and multi-word phrases', () => {
        expect(normalizeSelectionQuery('consensus')).toBe('consensus');
        expect(normalizeSelectionQuery('distributed consensus')).toBe('distributed consensus');
    });

    it('collapses newlines, tabs, and repeated spaces into single spaces', () => {
        expect(normalizeSelectionQuery('  distributed\n\tconsensus   algorithm  '))
            .toBe('distributed consensus algorithm');
    });

    it('strips bold, italic, code, highlight, and strikethrough wrappers', () => {
        expect(normalizeSelectionQuery('**distributed consensus**')).toBe('distributed consensus');
        expect(normalizeSelectionQuery('__bold text__')).toBe('bold text');
        expect(normalizeSelectionQuery('*italic phrase*')).toBe('italic phrase');
        expect(normalizeSelectionQuery('_underlined italic_')).toBe('underlined italic');
        expect(normalizeSelectionQuery('`query-field`')).toBe('query-field');
        expect(normalizeSelectionQuery('==key point==')).toBe('key point');
        expect(normalizeSelectionQuery('~~old idea~~')).toBe('old idea');
    });

    it('strips stray edge delimiters caught by Live Preview drag selection', () => {
        expect(normalizeSelectionQuery('**distributed consensus')).toBe('distributed consensus');
        expect(normalizeSelectionQuery('distributed consensus**')).toBe('distributed consensus');
        expect(normalizeSelectionQuery('`query-field')).toBe('query-field');
        expect(normalizeSelectionQuery('query-field`')).toBe('query-field');
        expect(normalizeSelectionQuery('==highlight')).toBe('highlight');
        expect(normalizeSelectionQuery('strike~~')).toBe('strike');
        expect(normalizeSelectionQuery('*emphasis')).toBe('emphasis');
    });

    it('unwraps wikilinks and embeds (including escaped table pipes)', () => {
        expect(normalizeSelectionQuery('[[Distributed Consensus|consensus]]')).toBe('consensus');
        expect(normalizeSelectionQuery('[[Distributed Consensus\\|consensus]]')).toBe('consensus');
        expect(normalizeSelectionQuery('[[Distributed Consensus]]')).toBe('Distributed Consensus');
        expect(normalizeSelectionQuery('![[Diagram|architecture diagram]]')).toBe('architecture diagram');
    });

    it('unwraps Markdown links and images', () => {
        expect(normalizeSelectionQuery('[Obsidian docs](https://help.obsidian.md)')).toBe('Obsidian docs');
        expect(normalizeSelectionQuery('[ref](https://example.com/a_(b))')).toBe('ref');
        expect(normalizeSelectionQuery('![alt text](https://example.com/img.png)')).toBe('alt text');
    });

    it('preserves Seek inline filters and negation untouched', () => {
        expect(normalizeSelectionQuery('#spreedly')).toBe('#spreedly');
        expect(normalizeSelectionQuery('#parent/child')).toBe('#parent/child');
        expect(normalizeSelectionQuery('path:Notes/foo')).toBe('path:Notes/foo');
        expect(normalizeSelectionQuery('[status:doing]')).toBe('[status:doing]');
        expect(normalizeSelectionQuery('[price:>50]')).toBe('[price:>50]');
        expect(normalizeSelectionQuery('-draft consensus')).toBe('-draft consensus');
    });

    it('does not corrupt snake_case identifiers', () => {
        expect(normalizeSelectionQuery('foo_bar_baz')).toBe('foo_bar_baz');
    });
});

describe('captureEditorSelection', () => {
    it('returns null when selection is empty, whitespace-only, or delimiter-only', () => {
        expect(captureEditorSelection(mockEditor('') as never)).toBeNull();
        expect(captureEditorSelection(mockEditor('  \n\t ') as never)).toBeNull();
        expect(captureEditorSelection(mockEditor('**') as never)).toBeNull();
    });

    it('returns normalized query and editor range when non-empty', () => {
        const from = { line: 5, ch: 2 };
        const to = { line: 5, ch: 27 };
        const result = captureEditorSelection(mockEditor('**distributed consensus**', from, to) as never);
        expect(result).toEqual({
            query: 'distributed consensus',
            range: { from, to },
        });
    });
});

describe('addSearchSelectionMenuItem', () => {
    it('does not add a menu item when selection is empty or whitespace-only', () => {
        const m = mockMenu();
        const onSearch = vi.fn();
        expect(addSearchSelectionMenuItem(m.menu as never, mockEditor('') as never, onSearch)).toBe(false);
        expect(addSearchSelectionMenuItem(m.menu as never, mockEditor('   \n') as never, onSearch)).toBe(false);
        expect(m.addItem).not.toHaveBeenCalled();
        expect(onSearch).not.toHaveBeenCalled();
    });

    it('adds Search in Seek item with search icon and dispatches normalized selection on click', () => {
        const m = mockMenu();
        const from = { line: 1, ch: 0 };
        const to = { line: 1, ch: 23 };
        let captured: EditorSelectionSearch | null = null;
        const onSearch = vi.fn((sel: EditorSelectionSearch) => { captured = sel; });

        const added = addSearchSelectionMenuItem(
            m.menu as never,
            mockEditor('[[Note|my phrase]]', from, to) as never,
            onSearch,
        );

        expect(added).toBe(true);
        expect(m.addItem).toHaveBeenCalledTimes(1);
        expect(m.getTitle()).toBe('Search in Seek');
        expect(m.getIcon()).toBe('search');

        m.triggerClick();
        expect(onSearch).toHaveBeenCalledTimes(1);
        expect(captured).toEqual({
            query: 'my phrase',
            range: { from, to },
        });
    });
});

describe('captureActiveEditorSelection', () => {
    function mockApp(view: unknown) {
        return {
            workspace: {
                getActiveViewOfType: vi.fn(() => view),
            },
        };
    }

    it('returns null when there is no active MarkdownView', () => {
        expect(captureActiveEditorSelection(mockApp(null) as never)).toBeNull();
    });

    it('returns null when the active MarkdownView is in Reading View (preview mode)', () => {
        const view = {
            getMode: () => 'preview',
            editor: mockEditor('stale selection'),
        };
        expect(captureActiveEditorSelection(mockApp(view) as never)).toBeNull();
    });

    it('returns null when the active source editor has no usable selection', () => {
        const view = {
            getMode: () => 'source',
            editor: mockEditor('   \n'),
        };
        expect(captureActiveEditorSelection(mockApp(view) as never)).toBeNull();
    });

    it('returns normalized query and editor range when text is selected in source/Live Preview mode', () => {
        const from = { line: 3, ch: 1 };
        const to = { line: 3, ch: 22 };
        const view = {
            getMode: () => 'source',
            editor: mockEditor('[[Note|my phrase]]', from, to),
        };
        expect(captureActiveEditorSelection(mockApp(view) as never)).toEqual({
            query: 'my phrase',
            range: { from, to },
        });
    });
});
