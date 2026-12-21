// Editor context-menu helper for launching Seek pre-filled with the active
// selection and remembering its editor range so inserting a link replaces it.

import { MarkdownView } from 'obsidian';
import type { App, Editor, Menu } from 'obsidian';
import type { InsertLinkInEditorOpts } from './insert-link';

export interface EditorSelectionSearch {
    query: string;
    range: InsertLinkInEditorOpts;
}

/**
 * Normalizes raw editor selection text into a clean Seek query:
 * - Unwraps wikilinks ([[Target|alias]] → alias, [[Target]] → Target) and embeds
 * - Unwraps Markdown links / images ([label](url) → label) without touching [key:value]
 * - Strips inline formatting wrappers (**, __, ==, ~~, *, _, `) and stray edge delimiters
 * - Collapses whitespace runs (newlines, tabs, spaces) into single spaces
 *
 * Preserves Seek inline filters (#tag, path:, after:, before:, [key:value], -term)
 * and snake_case identifiers.
 */
export function normalizeSelectionQuery(raw: string): string {
    if (!raw) return '';

    let text = raw;

    // 1. Unwrap wikilinks and embeds (supports table-escaped `\|`).
    text = text.replace(/!?\[\[([^\]|]+?)\\?\|([^\]]+?)\]\]/g, '$2');
    text = text.replace(/!?\[\[([^\]]+?)\]\]/g, '$1');

    // 2. Unwrap Markdown links and images; requires `(…)` so `[key:value]` stays intact.
    text = text.replace(/!?\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))*\)/g, '$1');

    // 3. Strip inline formatting delimiters.
    text = text.replace(/`([^`]+)`/g, '$1');
    text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
    text = text.replace(/__([^_]+)__/g, '$1');
    text = text.replace(/==([^=]+)==/g, '$1');
    text = text.replace(/~~([^~]+)~~/g, '$1');
    text = text.replace(/(?<!\w)\*([^*]+)\*(?!\w)/g, '$1');
    text = text.replace(/(?<!\w)_([^_]+)_(?!\w)/g, '$1');

    // Collapse whitespace before trimming stray edge delimiters.
    text = text.replace(/\s+/g, ' ').trim();

    // Strip stray unpaired leading/trailing inline formatting delimiters without
    // touching #, [, ], :, or - (preserving Seek inline filters and negation).
    text = text.replace(/^(?:\*\*|__|==|~~|`|\*)+/, '');
    text = text.replace(/(?:\*\*|__|==|~~|`|\*)+$/, '');

    return text.replace(/\s+/g, ' ').trim();
}

export function captureEditorSelection(
    editor: Pick<Editor, 'getSelection' | 'getCursor'>,
): EditorSelectionSearch | null {
    const query = normalizeSelectionQuery(editor.getSelection());
    if (!query) return null;
    const from = editor.getCursor('from');
    const to = editor.getCursor('to');
    return { query, range: { from, to } };
}

export function addSearchSelectionMenuItem(
    menu: Pick<Menu, 'addItem'>,
    editor: Pick<Editor, 'getSelection' | 'getCursor'>,
    onSearch: (selection: EditorSelectionSearch) => void,
): boolean {
    const selection = captureEditorSelection(editor);
    if (!selection) return false;

    menu.addItem((item) => {
        item.setTitle('Search in Seek')
            .setIcon('search')
            .onClick(() => onSearch(selection));
    });
    return true;
}

export function captureActiveEditorSelection(
    app: Pick<App, 'workspace'>,
): EditorSelectionSearch | null {
    const view = app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode?.() !== 'source' || !view.editor) return null;
    return captureEditorSelection(view.editor);
}
