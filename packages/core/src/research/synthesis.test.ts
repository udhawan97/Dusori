import { describe, expect, it } from 'vitest';

import type { SourceRecord } from '../schemas/workspace.js';
import { buildTopicSynthesis, renderSynthesisMarkdown } from './synthesis.js';

const now = new Date('2026-08-02T10:00:00.000Z');
const at = now.toISOString();

function source(overrides: Partial<SourceRecord>): SourceRecord {
  return {
    fetchedAt: at,
    method: 'url',
    origin: { capturedAt: at, capturedVia: 'api-extract', provider: 'wikipedia' },
    path: 'Topics/t/Sources/items/abc123456789-spaced-repetition.md',
    sha256: 'a'.repeat(64),
    title: 'Spaced repetition',
    url: 'https://en.wikipedia.org/wiki/Spaced_repetition',
    readState: 'read',
    ...overrides,
  };
}

const wiki = source({
  claims: [
    {
      at,
      heading: 'Forgetting curve',
      text: 'Reviews at increasing intervals counter forgetting.',
    },
  ],
  publishedAt: '2024-03-01',
});
const paper = source({
  claims: [
    { at, heading: 'The forgetting curve', text: 'Distributed practice beats massed practice.' },
  ],
  origin: { capturedAt: at, capturedVia: 'api-extract', provider: 'openalex' },
  path: 'Topics/t/Sources/items/def123456789-distributed-practice.md',
  publishedAt: '2006-05-01',
  sha256: 'b'.repeat(64),
  title: 'Distributed practice review',
  url: 'https://api.openalex.org/works/W1',
});
const solo = source({
  claims: [
    { at, heading: 'Tooling', text: 'Anki schedules cards with a modified SM-2 algorithm.' },
  ],
  path: 'Topics/t/Sources/items/ghi123456789-anki.md',
  publishedAt: '2023-01-01',
  sha256: 'c'.repeat(64),
  title: 'Anki manual',
  url: 'https://docs.ankiweb.net/',
});

describe('topic synthesis', () => {
  it('clusters claims whose headings mean the same thing across sources', () => {
    const synthesis = buildTopicSynthesis({
      now,
      sources: [wiki, paper],
      topicTitle: 'Spaced repetition learning',
    });

    expect(synthesis.clusters).toHaveLength(1);
    expect(synthesis.clusters[0]?.sourceCount).toBe(2);
    expect(synthesis.claimCount).toBe(2);
    expect(synthesis.thinEvidence).toEqual([]);
  });

  it('marks a single-source cluster as thin evidence', () => {
    const synthesis = buildTopicSynthesis({
      now,
      sources: [wiki, paper, solo],
      topicTitle: 'Spaced repetition learning',
    });

    expect(synthesis.thinEvidence.map((cluster) => cluster.heading)).toEqual(['Tooling']);
  });

  it('counts record identities, not titles or files, and never infers agreement', () => {
    const first = source({
      method: 'paste',
      title: 'Grant notice',
      claims: [{ at, heading: 'Deadline', text: 'Applications are due May 1.' }],
    });
    const second = source({
      method: 'paste',
      title: 'Grant notice',
      sha256: 'd'.repeat(64),
      path: 'Topics/t/Sources/items/updated-grant.txt',
      claims: [{ at, heading: 'Deadline', text: 'Applications are due June 1.' }],
    });
    for (const title of ['Grant notice', 'Updated grant notice']) {
      const result = buildTopicSynthesis({
        now,
        sources: [first, { ...second, title }],
        topicTitle: 'Grant',
      });
      expect(result.clusters[0]?.sourceCount).toBe(2);
      const markdown = renderSynthesisMarkdown(result, { outputStyle: 'comparison' });
      expect(markdown).toContain('not agreement or independent confirmation');
      expect(markdown).not.toContain('Backed by');
      expect(markdown).toContain('“Applications are due May 1.”');
      expect(markdown).toContain('“Applications are due June 1.”');
    }
    const sameFileDifferentMethod = buildTopicSynthesis({
      now,
      sources: [first, { ...first, method: 'file' }],
      topicTitle: 'Grant',
    });
    expect(sameFileDifferentMethod.clusters[0]?.sourceCount).toBe(2);
  });

  it('names lenses with nothing saved instead of implying nothing exists', () => {
    const synthesis = buildTopicSynthesis({
      now,
      sources: [wiki],
      topicTitle: 'Spaced repetition learning',
    });

    expect(synthesis.missingLenses).toEqual(['Academic', 'Books', 'Community', 'Video', 'Web']);
    expect(synthesis.openQuestions.some((question) => question.includes('academic'))).toBe(true);
  });

  it('cites every quoted passage back to its source file', () => {
    const markdown = renderSynthesisMarkdown(
      buildTopicSynthesis({
        now,
        sources: [wiki, paper],
        topicTitle: 'Spaced repetition learning',
      }),
    );

    expect(markdown).toContain('generated: synthesis');
    expect(markdown).toContain(
      '“Reviews at increasing intervals counter forgetting.” — [[Topics/t/Sources/items/abc123456789-spaced-repetition.md|Spaced repetition]]',
    );
    expect(markdown).toContain('Quoted bullets are verbatim and cited');
    expect(markdown).toContain(
      'headings, grouping, counts, questions, and gap notices are generated',
    );
    expect(markdown).toContain('## Evidence digest');
    expect(markdown).toMatch(/\*\*.+\*\* — \d+ sources? · \d+ passages?/u);
    // Nothing may appear that is not traceable: each bullet under What matters carries a citation.
    for (const line of markdown.split('\n').filter((entry) => entry.startsWith('- “'))) {
      expect(line).toMatch(/—\s+(?:\[\[|\[)/u);
    }
  });

  it('builds a timeline only once three sources carry dates', () => {
    const two = renderSynthesisMarkdown(
      buildTopicSynthesis({ now, sources: [wiki, paper], topicTitle: 'T' }),
    );
    const three = renderSynthesisMarkdown(
      buildTopicSynthesis({ now, sources: [wiki, paper, solo], topicTitle: 'T' }),
    );

    expect(two).not.toContain('## Timeline');
    expect(three).toContain('## Timeline');
    expect(three.indexOf('**2006**')).toBeLessThan(three.indexOf('**2023**'));
  });

  it('names the model as passage selector, and keeps quotes regardless', () => {
    const markdown = renderSynthesisMarkdown(
      buildTopicSynthesis({ now, sources: [wiki, paper], topicTitle: 'T' }),
      { aiModel: 'llama3', aiOverview: 'Spacing works because retrieval strengthens memory.' },
    );

    expect(markdown).toContain('llama3 produced the overview from bounded saved passages');
    expect(markdown).toContain('Spacing works because retrieval strengthens memory.');
    expect(markdown).toContain('“Distributed practice beats massed practice.”');
    expect(markdown).toContain('A model overview, when present, is generated');
  });

  it('says plainly when nothing has been read yet', () => {
    const markdown = renderSynthesisMarkdown(
      buildTopicSynthesis({ now, sources: [source({ claims: undefined })], topicTitle: 'T' }),
    );

    expect(markdown).toContain('No source has been read into quotable passages yet.');
    expect(markdown).not.toContain('## What matters');
  });

  it('does not treat legacy claims on a reference-only source as read evidence', () => {
    const referenceWithClaims = source({
      claims: [{ at, heading: 'Unsafe legacy claim', text: 'This must not enter synthesis.' }],
      readState: 'reference',
    });
    const synthesis = buildTopicSynthesis({
      now,
      sources: [referenceWithClaims],
      topicTitle: 'T',
    });
    const markdown = renderSynthesisMarkdown(synthesis);

    expect(synthesis.claimCount).toBe(0);
    expect(synthesis.readCount).toBe(0);
    expect(synthesis.timeline).toEqual([]);
    expect(markdown).not.toContain('This must not enter synthesis.');
  });

  it.each([
    ['comparison', '## Cross-source coverage'],
    ['timeline', '## Timeline'],
    ['study-guide', '## Check your understanding'],
  ] as const)(
    'renders a durable %s structure without dropping citations',
    (outputStyle, heading) => {
      const markdown = renderSynthesisMarkdown(
        buildTopicSynthesis({ now, sources: [wiki, paper, solo], topicTitle: 'T' }),
        { outputStyle },
      );

      expect(markdown).toContain(`structure: ${outputStyle}`);
      expect(markdown).toContain(heading);
      expect(markdown).toContain('“Distributed practice beats massed practice.”');
      expect(markdown).toContain(
        '[[Topics/t/Sources/items/def123456789-distributed-practice.md|Distributed practice review]]',
      );
      if (outputStyle === 'study-guide') {
        expect(markdown).toContain('Without looking, explain');
        expect(markdown).toContain('Then check your answer against [[');
        expect(markdown).toContain('## Research gaps');
      }
    },
  );
});
