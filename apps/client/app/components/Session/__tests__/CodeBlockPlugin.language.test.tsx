import React, { useEffect } from 'react';
import { describe, it, expect } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { CodeNode, CodeHighlightNode, $isCodeNode } from '@lexical/code-core';
import { $createParagraphNode, $createTextNode, $getRoot, KEY_ENTER_COMMAND, type LexicalEditor } from 'lexical';
import { CodeBlockPlugin } from '../CodeBlockPlugin';
import { CodeHighlightPlugin } from '../CodeHighlightPlugin';

let editorRef: LexicalEditor | null = null;

function EditorCapture() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    editorRef = editor;
  }, [editor]);
  return null;
}

function renderEditor() {
  render(
    <LexicalComposer
      initialConfig={{
        namespace: 'Test',
        nodes: [CodeNode, CodeHighlightNode],
        onError: (error: Error) => console.error(error),
      }}
    >
      <RichTextPlugin
        contentEditable={<ContentEditable data-testid="editor" role="textbox" aria-label="Test editor" />}
        placeholder={null}
        ErrorBoundary={LexicalErrorBoundary}
      />
      <CodeBlockPlugin />
      <CodeHighlightPlugin />
      <EditorCapture />
    </LexicalComposer>
  );
}

// Seeds a paragraph holding `text` with the caret at its end, then fires Enter through Lexical's command bus.
async function typeFenceAndEnter(text: string): Promise<(string | null | undefined)[]> {
  await waitFor(() => expect(editorRef).not.toBeNull());
  const editor = editorRef as LexicalEditor;

  editor.update(
    () => {
      const paragraph = $createParagraphNode();
      const textNode = $createTextNode(text);
      paragraph.append(textNode);
      $getRoot().clear().append(paragraph);
      textNode.select(text.length, text.length);
    },
    { discrete: true }
  );

  editor.update(
    () => {
      editor.dispatchCommand(KEY_ENTER_COMMAND, new KeyboardEvent('keydown', { key: 'Enter' }));
    },
    { discrete: true }
  );

  return editor.getEditorState().read(() =>
    $getRoot()
      .getChildren()
      .filter($isCodeNode)
      .map(node => node.getLanguage())
  );
}

describe('CodeBlockPlugin fence language', () => {
  it('leaves the language unset for a bare ``` fence', async () => {
    renderEditor();
    const languages = await typeFenceAndEnter('```');
    expect(languages).toEqual([undefined]);
  });

  it('keeps the language the user typed after ```', async () => {
    renderEditor();
    const languages = await typeFenceAndEnter('```python');
    expect(languages).toEqual(['python']);
  });
});
