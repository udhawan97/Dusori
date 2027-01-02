import { describe, expect, it, vi } from 'vitest';

import { resolveWikilink } from '../graph/workspace-graph.js';
import { addSource } from '../sources/import.js';
import { MemoryStorageAdapter } from '../testing/memory-storage.js';
import { createTopic, createWorkspace } from '../workspace/create.js';
import { writeLearnPage, writeTopicSynthesis } from './artifacts.js';
import { readSourcesIntoClaims } from './claims.js';
import { setResearchOutputStyle } from './research-file.js';

const now = new Date('2026-08-02T10:00:00.000Z');
const slug = 'spaced-repetition-learning';
const title = 'Spaced repetition learning';

const article = `# Spaced repetition

## Forgetting curve

Spaced repetition is a learning technique that schedules reviews at increasing intervals to
counter the forgetting curve.
`;

async function readTopic(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter();
  await createWorkspace(storage, 'Dusori', now);
  await createTopic(storage, title, now);
  await addSource(storage, {
    content: article,
    method: 'url',
    origin: { capturedAt: now.toISOString(), capturedVia: 'api-extract', provider: 'wikipedia' },
    title: 'Spaced repetition',
    topicSlug: slug,
    url: 'https://en.wikipedia.org/wiki/Spaced_repetition',
  });
  await readSourcesIntoClaims(storage, slug, now);
  return storage;
}

describe('topic synthesis artifact', () => {
  it('counts conflicting pasted notices separately and links each unchanged passage', async () => {
    const storage = new MemoryStorageAdapter();
    await createWorkspace(storage, 'Dusori', now);
    await createTopic(storage, title, now);
    await setResearchOutputStyle(storage, slug, 'comparison', now);
    const may = 'The application deadline is May 1 for applicants in this grant round.';
    const june = 'The application deadline is June 1 for applicants in this grant round.';
    const mayDetail = 'The application requires a signed budget with all supporting documents.';
    const addNotice = (name: string, body: string) =>
      addSource(storage, {
        content: `# Grant notice\n\n## Deadline\n\n${body}\n`,
        method: 'paste',
        title: name,
        topicSlug: slug,
      });
    const first = await addNotice('Grant notice', `${may} ${mayDetail}`);
    const duplicate = await addNotice('Another title', `${may} ${mayDetail}`);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.path).toBe(first.path);
    await addSource(storage, {
      method: 'url',
      title: 'Unread reference',
      topicSlug: slug,
      url: 'https://example.org/unread',
    });

    const synthesisPath = `Topics/${slug}/Synthesis.md`;
    await readSourcesIntoClaims(storage, slug, now);
    expect((await writeTopicSynthesis(storage, slug, title, now)).status).toBe('written');
    const single = (await storage.read(synthesisPath))!.content;
    expect(single).toContain('**Deadline** — 1 source · 2 passages');
    expect(single).toContain('Thin evidence — a single source each, treat as unconfirmed');
    expect(single).not.toContain('Unread reference');

    const second = await addNotice('Grant notice', june);
    const originals = await Promise.all([storage.read(first.path), storage.read(second.path)]);
    await readSourcesIntoClaims(storage, slug, now);
    expect((await writeTopicSynthesis(storage, slug, title, now)).status).toBe('written');
    const combined = (await storage.read(synthesisPath))!.content;
    expect(combined).toContain('**Deadline** — 2 sources · 3 passages');
    expect(combined).toContain('not agreement or independent confirmation');
    expect(combined).not.toContain('Thin evidence');
    expect(combined).not.toContain('Unread reference');
    const paths = new Set([first.path, second.path]);
    for (const [quote, path] of [
      [may, first.path],
      [mayDetail, first.path],
      [june, second.path],
    ]) {
      const line = combined.split('\n').find((entry) => entry.startsWith(`- “${quote}” — `));
      const target = line?.match(/\[\[([^|]+)\|Grant notice \(source [12]\)\]\]/u)?.[1];
      expect(target).toBe(path);
      expect(resolveWikilink(synthesisPath, target!, paths)).toBe(path);
    }
    expect(await Promise.all([storage.read(first.path), storage.read(second.path)])).toEqual(
      originals,
    );
  });

  it('reapplies tracking after a concurrent state change without duplicating the activity log', async () => {
    const storage = await readTopic();
    const path = `Topics/${slug}/state.json`;
    const write = storage.write.bind(storage);
    let inject = true;
    vi.spyOn(storage, 'write').mockImplementation(async (target, content, options) => {
      if (inject && target === path) {
        inject = false;
        const snapshot = (await storage.read(path))!;
        await write(
          path,
          JSON.stringify({
            ...JSON.parse(snapshot.content),
            status: 'paused',
            learnerExtension: 'keep',
          }),
          { expectedHash: snapshot.hash },
        );
      }
      return write(target, content, options);
    });
    const result = await writeTopicSynthesis(storage, slug, title, now);
    expect(result.status).toBe('written');
    const state = JSON.parse((await storage.read(path))!.content);
    expect(state.status).toBe('paused');
    expect(state.learnerExtension).toBe('keep');
    expect(state.fileIndex[`Topics/${slug}/Synthesis.md`].hash).toBe(
      (await storage.read(`Topics/${slug}/Synthesis.md`))!.hash,
    );
    const updates = await storage.list(`Topics/${slug}/Updates`, true);
    const logs = await Promise.all(
      updates
        .filter((entry) => entry.kind === 'file')
        .map(async (entry) => (await storage.read(entry.path))!.content),
    );
    expect(logs.join('\n').match(/Wrote \[\[/gu)).toHaveLength(1);
  });

  it('creates a tracked Synthesis.md citing the source', async () => {
    const storage = await readTopic();

    const result = await writeTopicSynthesis(storage, slug, title, now);

    expect(result.status).toBe('written');
    const file = await storage.read(`Topics/${slug}/Synthesis.md`);
    expect(file?.content).toContain('generated: synthesis');
    expect(file?.content).toContain('Spaced repetition is a learning technique');
    const state = JSON.parse((await storage.read(`Topics/${slug}/state.json`))!.content);
    expect(state.fileIndex[`Topics/${slug}/Synthesis.md`]).toBeDefined();
  });

  it('rebuilds in place when the learner has not edited it', async () => {
    const storage = await readTopic();
    await writeTopicSynthesis(storage, slug, title, now);

    const again = await writeTopicSynthesis(storage, slug, title, now);

    expect(again.status).toBe('written');
    expect(await storage.read(`Topics/${slug}/Synthesis.md`)).not.toBeNull();
  });

  it('uses the output structure stored for the topic', async () => {
    const storage = await readTopic();
    await setResearchOutputStyle(storage, slug, 'study-guide', now);

    await writeTopicSynthesis(storage, slug, title, now);

    const file = await storage.read(`Topics/${slug}/Synthesis.md`);
    expect(file?.content).toContain('structure: study-guide');
    expect(file?.content).toContain('## Key ideas');
  });

  it('never overwrites a synthesis the learner edited, proposing instead', async () => {
    const storage = await readTopic();
    await writeTopicSynthesis(storage, slug, title, now);
    await storage.externalWrite(`Topics/${slug}/Synthesis.md`, '# My own notes\n\nMine.\n');

    const result = await writeTopicSynthesis(storage, slug, title, now);

    expect(result.status).toBe('conflict');
    const kept = await storage.read(`Topics/${slug}/Synthesis.md`);
    expect(kept?.content).toBe('# My own notes\n\nMine.\n');
    if (result.status === 'conflict') {
      const proposed = await storage.read(result.conflict.proposalPath);
      expect(proposed?.content).toContain('generated: synthesis');
    }
  });
});

describe('learn page artifact', () => {
  it('writes a self-contained page into the topic Learning folder', async () => {
    const storage = await readTopic();

    const result = await writeLearnPage(storage, slug, title, now);

    expect(result.status).toBe('written');
    const file = await storage.read(`Topics/${slug}/Learning/learn.html`);
    expect(file?.content.startsWith('<!doctype html>')).toBe(true);
    expect(file?.content).toContain('Spaced repetition is a learning technique');
    const state = JSON.parse((await storage.read(`Topics/${slug}/state.json`))!.content);
    expect(state.fileIndex[`Topics/${slug}/Learning/learn.html`]).toBeDefined();
  });

  it('keeps an externally edited page and writes the rebuild beside it', async () => {
    const storage = await readTopic();
    await writeLearnPage(storage, slug, title, now);
    await storage.externalWrite(`Topics/${slug}/Learning/learn.html`, '<p>mine</p>');

    const result = await writeLearnPage(storage, slug, title, now);

    expect(result.status).toBe('proposed');
    expect((await storage.read(`Topics/${slug}/Learning/learn.html`))?.content).toBe('<p>mine</p>');
    if (result.status === 'proposed') {
      const proposed = await storage.read(result.proposalPath);
      expect(proposed?.content).toContain('<!doctype html>');
    }
  });
});
