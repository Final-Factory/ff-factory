// w11869: inline image comparison grouping (shared/imageGroups.ts) and publish_attachment -> publish_review guidance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { publishedAttachmentText } from '../shared/attachments.ts';
import type { IdHastNode } from '../shared/idLinks.ts';
import { groupImagesInTree } from '../shared/imageGroups.ts';

const img = (src: string, alt: string): IdHastNode => ({ type: 'element', tagName: 'img', properties: { src, alt }, children: [] });
const text = (value: string): IdHastNode => ({ type: 'text', value });
const p = (...children: IdHastNode[]): IdHastNode => ({ type: 'element', tagName: 'p', properties: {}, children });

test('w11869: groupImagesInTree merges consecutive image-only paragraphs into one data-img-group', () => {
  const tree: IdHastNode = {
    type: 'root',
    children: [
      p(text('Before and after:')),
      text('\n'),
      p(img('/srv/fff/review/t/before.png', 'Before')),
      text('\n'),
      p(img('/srv/fff/review/t/after.png', 'After')),
      text('\n'),
      p(text('Looks clean.')),
    ],
  };
  groupImagesInTree(tree);
  const els = (tree.children ?? []).filter((c) => c.type === 'element');
  assert.equal(els.length, 3);
  assert.equal(els[0].tagName, 'p');
  assert.equal(els[1].tagName, 'div');
  assert.equal(els[1].properties?.dataImgGroup, '1');
  assert.equal(els[1].children?.length, 2);
  assert.equal(els[2].tagName, 'p');
});

test('w11869: groupImagesInTree splits a mixed paragraph with 2+ consecutive images', () => {
  const tree: IdHastNode = {
    type: 'root',
    children: [
      p(
        text('Compare: '),
        img('/srv/fff/review/t/a.png', 'Option A'),
        text(' '),
        img('/srv/fff/review/t/b.png', 'Option B'),
        text(' done.'),
      ),
    ],
  };
  groupImagesInTree(tree);
  const els = (tree.children ?? []).filter((c) => c.type === 'element');
  assert.equal(els.length, 3);
  assert.equal(els[0].tagName, 'p');
  assert.equal(els[0].children?.[0].value, 'Compare: ');
  assert.equal(els[1].tagName, 'div');
  assert.equal(els[1].properties?.dataImgGroup, '1');
  assert.equal(els[1].children?.length, 2);
  assert.equal(els[2].tagName, 'p');
  assert.equal(els[2].children?.[0].value, ' done.');
});

test('w11869: groupImagesInTree leaves a single image and videos untouched', () => {
  const tree: IdHastNode = {
    type: 'root',
    children: [
      p(img('/srv/fff/review/t/only.png', 'Only')),
      text('\n'),
      p(img('/srv/fff/review/t/clip1.mp4', 'Clip 1')),
      text('\n'),
      p(img('/srv/fff/review/t/clip2.webm', 'Clip 2')),
    ],
  };
  groupImagesInTree(tree);
  const groups = (tree.children ?? []).filter((c) => c.type === 'element' && c.properties?.dataImgGroup === '1');
  assert.equal(groups.length, 0);
});

test('w11869: publishedAttachmentText adds a gentle publish_review note for image files only', () => {
  const base = { id: 'att_abc123def456', size: 12345, sha256: '0'.repeat(64), mediaType: 'image/png', kind: 'image', uploadedAt: 0 };
  for (const name of ['before.png', 'shot.JPG', 'diff.jpeg', 'preview.webp', 'anim.gif']) {
    const out = publishedAttachmentText({ ...base, name }, 'worker');
    assert.match(out, /publish_review \(\/srv\/fff\/review\/\.\.\.\)/, name);
    assert.match(out, /inline with comparison scrolling/, name);
  }
  for (const name of ['save.zip', 'Player.log', 'report.txt', 'data.json']) {
    const out = publishedAttachmentText({ ...base, name }, 'worker');
    assert.doesNotMatch(out, /is an image/, name);
  }
});

test('w11869: publish_attachment tool description and orchestrator prompt steer preview images to publish_review', () => {
  const agentsSrc = fs.readFileSync(new URL('./agents.ts', import.meta.url), 'utf8');
  const launchSrc = fs.readFileSync(new URL('./launch.ts', import.meta.url), 'utf8');
  assert.match(agentsSrc, /NEVER use publish_attachment for preview\/comparison images/);
  assert.match(agentsSrc, /publish preview\/comparison images and clips with \\`publish_review\\` \(never \\`publish_attachment\\`\)/);
  assert.match(launchSrc, /never a preview or comparison image, which belongs in publish_review so it renders inline/);
});
