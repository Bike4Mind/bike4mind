import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/chat';
import { needsWebImport } from './WebSessionSync';
import { carryWebParts, mapQuests, readNotebook, webLiveReplyMessage, webReplyMessage } from './webSessionMapper';
import { stripCitationMarkers } from '@shared/webCitations';
import { presentWebReply, webMediaOf } from './webReplyParts';

const AT = '2026-01-01T00:00:00.000Z';

const HTML_ARTIFACT =
  '<artifact identifier="chart" type="text/html" title="Per-seat price comparison"><p>chart</p></artifact>';

function reply(quest: Record<string, unknown>): ChatMessage {
  const message = mapQuests([{ id: 'q1', type: 'message', prompt: 'Go', ...quest }], AT).messages.find(
    entry => entry.role === 'assistant'
  );
  if (!message) throw new Error('no reply');
  return message;
}

describe('mapQuests web parts', () => {
  it('pulls artifacts out of the reply into cards with ids stable across reads', () => {
    const message = reply({ reply: `Here it is:\n${HTML_ARTIFACT}\nDone.` });
    expect(message.content).toBe('Here it is:\n\nDone.');
    expect(message.artifacts).toEqual([
      expect.objectContaining({
        id: 'q1-a0',
        type: 'html',
        title: 'Per-seat price comparison',
        content: '<p>chart</p>',
      }),
    ]);
    expect(reply({ reply: HTML_ARTIFACT }).artifacts?.[0].id).toBe('q1-a0');
  });

  it('maps server tool steps to finished rows ahead of the reply text', () => {
    const message = reply({
      reply: 'Answer',
      promptMeta: {
        functionCalls: [
          { name: 'web_search', parameters: { query: 'pricing' }, returnValue: '5 results', success: true },
          { name: 'deep_research', parameters: {}, success: false, error: 'Timed out' },
          { name: 'image_generation', parameters: { prompt: 'sunset' }, error: 'No credits' },
        ],
      },
    });
    expect(message.toolCalls).toEqual([
      { id: 'bw-q1-t0', name: 'web_search', input: { query: 'pricing' }, status: 'done', preview: '5 results' },
      { id: 'bw-q1-t1', name: 'deep_research', input: {}, status: 'error', error: 'Timed out' },
      { id: 'bw-q1-t2', name: 'image_generation', input: { prompt: 'sunset' }, status: 'error', error: 'No credits' },
    ]);
    expect(message.rounds).toEqual([
      { text: '', toolCallIds: ['bw-q1-t0', 'bw-q1-t1', 'bw-q1-t2'] },
      { text: 'Answer', toolCallIds: [] },
    ]);
  });

  it('maps a live step the server marks as running to a running row', () => {
    const message = reply({
      reply: 'Answer',
      promptMeta: {
        functionCalls: [
          { id: 't1', name: 'web_search', parameters: { query: 'lakes' }, success: true, status: 'done' },
          { id: 't2', name: 'image_generation', parameters: {}, status: 'running' },
        ],
      },
    });
    expect(message.toolCalls?.map(call => call.status)).toEqual(['done', 'running']);
  });

  it('keeps attached file ids on the prompt and media keys on the reply', () => {
    const { messages } = mapQuests(
      [
        {
          id: 'q1',
          prompt: 'Compare',
          fabFileIds: ['f1', 'f1', '../x', 7],
          reply: 'Done',
          images: ['a1.png', 'nested/path.png', 'a1.png'],
          videos: ['clip.mp4'],
        },
      ],
      AT
    );
    expect(messages[0].web).toEqual({ questId: 'q1', files: [{ id: 'f1' }] });
    expect(messages[1].web).toEqual({
      questId: 'q1',
      media: [
        { key: 'a1.png', kind: 'image', mimeType: 'image/png' },
        { key: 'clip.mp4', kind: 'file', mimeType: 'video/mp4' },
      ],
    });
  });

  it('keeps a reply that is only generated media, and a prompt that is only files', () => {
    const { messages } = mapQuests([{ id: 'q1', prompt: '', fabFileIds: ['f1'], images: ['a.webp'] }], AT);
    expect(messages.map(message => message.id)).toEqual(['bw-q1-p', 'bw-q1-r']);
    expect(messages[1].content).toBe('');
  });

  it('ignores malformed and unknown parts', () => {
    const message = reply({
      reply: 'Text',
      promptMeta: { functionCalls: [null, 'x', { parameters: {} }, { name: '  ' }, { name: 'calc', parameters: [1] }] },
      images: [null, 42, '', 'a/b.png'],
      fabFileIds: 'f1',
    });
    expect(message.toolCalls).toEqual([{ id: 'bw-q1-t4', name: 'calc', input: {}, status: 'done' }]);
    expect(message.web).toEqual({ questId: 'q1' });
    expect(reply({ reply: 'x', promptMeta: 'nope' }).toolCalls).toBeUndefined();
  });

  it('removes closed reasoning blocks, and an open one only while the reply streams', () => {
    expect(reply({ reply: '<think>plan</think>Answer' }).content).toBe('Answer');
    expect(reply({ reply: 'Answer<think>still thinking', status: 'running' }).content).toBe('Answer');
    expect(reply({ reply: 'Write <think> to open one.' }).content).toBe('Write <think> to open one.');
  });

  it('never cuts a settled reply at an unclosed artifact tag', () => {
    const text = 'Wrap it in an <artifact type="text/html" title="x"> tag and close it.';
    const message = reply({ reply: text });
    expect(message.content).toBe(text);
    expect(message.artifacts).toBeUndefined();
  });

  it('keeps the stored text whole: citation markers are stripped only when drawn', () => {
    expect(reply({ reply: 'Cheaper than both [1].' }).content).toBe('Cheaper than both [1].');
  });

  it('leaves unparseable artifact markup as text', () => {
    expect(reply({ reply: 'a <artifact>no attributes</artifact> b' }).content).toContain('<artifact>');
  });
});

describe('citation markers', () => {
  it('strips markers and the space before them, not a link or a code span', () => {
    expect(stripCitationMarkers('Tiers sit between [1] competitors [2, 3].')).toBe('Tiers sit between competitors.');
    expect(stripCitationMarkers('See [3](https://x.test) and `arr[3]`.')).toBe('See [3](https://x.test) and `arr[3]`.');
    expect(stripCitationMarkers('```\nconst a = b[2];\n```\nDone [2].')).toBe('```\nconst a = b[2];\n```\nDone.');
  });

  it('leaves a bracketed year alone', () => {
    expect(stripCitationMarkers('Since [2016] it has grown.')).toBe('Since [2016] it has grown.');
  });

  it('strips a marker even when a web search step could name it, since nothing here resolves one yet', () => {
    expect(stripCitationMarkers('Cheaper than both [1].')).toBe('Cheaper than both.');
  });
});

describe('live replies', () => {
  it('shows an artifact still being written as a writing card, never its partial markup', () => {
    const message = webReplyMessage(
      'q1',
      'Intro <artifact identifier="c" type="text/html" title="Chart"><div>half',
      AT
    );
    expect(message.content).toBe('Intro');
    expect(message.artifacts).toEqual([
      expect.objectContaining({ id: 'q1-a0', type: 'html', title: 'Chart', content: '', writing: true }),
    ]);
  });

  it('cuts an artifact tag that has not finished its attributes', () => {
    const presented = presentWebReply(
      'q1',
      `Done ${HTML_ARTIFACT} next <artifact type="image/svg+xml" title="Logo">`,
      true
    );
    expect(presented.artifacts.map(artifact => [artifact.type, !!artifact.writing])).toEqual([
      ['html', false],
      ['svg', true],
    ]);
    expect(presented.content).toBe('Done  next');
  });
});

describe('streaming artifacts in code', () => {
  it('does not cut at a tag quoted in a code span while streaming', () => {
    const text = 'Use `<artifact type="text/html">` to start one.';
    expect(presentWebReply('q1', text, true)).toEqual({ content: text, artifacts: [] });
  });
});

describe('webMediaOf', () => {
  it('classifies keys by extension and refuses paths', () => {
    expect(webMediaOf('a.MP3')).toEqual({ key: 'a.MP3', kind: 'audio', mimeType: 'audio/mpeg' });
    expect(webMediaOf('report-1a.xlsx')?.kind).toBe('file');
    expect(webMediaOf('noext')).toEqual({ key: 'noext', kind: 'file', mimeType: 'application/octet-stream' });
    expect(webMediaOf('a\\b.png')).toBeNull();
    expect(webMediaOf('..')).toBeNull();
    expect(webMediaOf('voice.m4a')?.kind).toBe('file');
  });
});

describe('carryWebParts', () => {
  it('keeps what viewing resolved across a re-read, matched by id and key', () => {
    const fresh = mapQuests(
      [{ id: 'q1', prompt: 'p', fabFileIds: ['f1', 'f2'], reply: 'r', images: ['a.png', 'b.png'] }],
      AT
    ).messages;
    const previous: ChatMessage[] = [
      { ...fresh[0], web: { questId: 'q1', files: [{ id: 'f1', name: 'doc.pdf', byteSize: 10 }] } },
      {
        ...fresh[1],
        web: {
          questId: 'q1',
          media: [
            { key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://m/x.png', byteLength: 5 },
          ],
        },
      },
    ];
    const carried = carryWebParts(fresh, previous);
    expect(carried[0].web?.files).toEqual([{ id: 'f1', name: 'doc.pdf', byteSize: 10 }, { id: 'f2' }]);
    expect(carried[1].web?.media).toEqual([
      { key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://m/x.png', byteLength: 5 },
      { key: 'b.png', kind: 'image', mimeType: 'image/png' },
    ]);
    expect(carryWebParts(fresh, undefined)).toBe(fresh);
    const gone: ChatMessage[] = [
      { ...fresh[0], web: { questId: 'q1', files: [{ id: 'f1', name: 'a.pdf', missing: true }] } },
    ];
    expect(carryWebParts(fresh, gone)[0].web?.files?.[0]).toEqual({ id: 'f1', name: 'a.pdf' });
  });
});

describe('re-mirroring after the parts were added', () => {
  it('re-reads a notebook mirrored before, once', () => {
    const notebook = readNotebook({ id: 'nb1', name: 'Pricing', lastUpdated: AT });
    if (!notebook) throw new Error('unreadable');
    const tag = notebook.version.slice(notebook.version.lastIndexOf('|'));
    expect(needsWebImport(notebook, { sessionId: 's1', version: `v2|${AT}${tag}`, status: 'imported' })).toBe(true);
    expect(needsWebImport(notebook, { sessionId: 's1', version: notebook.version, status: 'imported' })).toBe(false);
  });
});

describe('webLiveReplyMessage', () => {
  /** A quest as both a streaming frame and the chat route would carry it. */
  const quest = {
    id: 'q1',
    type: 'message',
    prompt: 'Draw a cat',
    status: 'running',
    updatedAt: AT,
    reply: `Here it is.\n${HTML_ARTIFACT}`,
    images: ['cat.png'],
    videos: ['cat.mp4'],
    promptMeta: { functionCalls: [{ name: 'image_generation', parameters: { prompt: 'cat' }, returnValue: 'ok' }] },
  };

  it('maps a frame exactly as the sync maps the same quest', () => {
    expect(webLiveReplyMessage('q1', quest, AT, undefined)).toEqual(reply(quest));
  });

  it('shows the same parts live as the settled reply, only the streaming presentation aside', () => {
    const live = webLiveReplyMessage('q1', quest, AT, undefined)!;
    const settled = reply({ ...quest, status: 'done' });
    expect(live.toolCalls).toEqual(settled.toolCalls);
    expect(live.web).toEqual(settled.web);
    expect(live.artifacts).toEqual(settled.artifacts);
    expect(live.rounds).toEqual(settled.rounds);
  });

  it('keeps tool rows and media a re-read stored when the frame leaves them out', () => {
    const stored = reply(quest);
    const frame = { id: 'q1', sessionId: 'nb1', status: 'running', reply: 'Here it is, with more.' };
    const live = webLiveReplyMessage('q1', frame, '2026-02-01T00:00:00.000Z', stored)!;
    expect(live.content).toBe('Here it is, with more.');
    expect(live.toolCalls).toEqual(stored.toolCalls);
    expect(live.rounds?.[0]).toEqual(stored.rounds?.[0]);
    expect(live.web).toEqual(stored.web);
    expect(live.createdAt).toBe(stored.createdAt);
  });

  it('keeps a local copy viewing already downloaded', () => {
    const stored = reply(quest);
    stored.web!.media![0] = { ...stored.web!.media![0], mediaUrl: 'b4m-media://media/s/cat.png', byteLength: 3 };
    const live = webLiveReplyMessage('q1', { ...quest, reply: 'Here it is. More.' }, AT, stored)!;
    expect(live.web?.media?.[0]).toMatchObject({ key: 'cat.png', mediaUrl: 'b4m-media://media/s/cat.png' });
  });

  it('keeps the model the stored reply ran on', () => {
    const stored: ChatMessage = { ...reply(quest), model: 'gpt-5' };
    expect(webLiveReplyMessage('q1', quest, AT, stored)?.model).toBe('gpt-5');
  });

  it('takes the model the frame records over the stored one, and adds none to a reply without', () => {
    const retried = { ...quest, promptMeta: { ...quest.promptMeta, model: { name: 'claude-opus' } } };
    const stored: ChatMessage = { ...reply(quest), model: 'gpt-5' };
    expect(webLiveReplyMessage('q1', retried, AT, stored)?.model).toBe('claude-opus');
    expect(webLiveReplyMessage('q1', retried, AT, reply(quest))).not.toHaveProperty('model');
    expect(webLiveReplyMessage('q1', retried, AT, undefined)).not.toHaveProperty('model');
  });

  it('shows generated media before any text, and nothing for an empty frame', () => {
    expect(webLiveReplyMessage('q1', { status: 'running', images: ['cat.png'] }, AT, undefined)?.web?.media).toEqual([
      webMediaOf('cat.png'),
    ]);
    expect(webLiveReplyMessage('q1', { status: 'running', reply: '' }, AT, undefined)).toBeNull();
  });
});
