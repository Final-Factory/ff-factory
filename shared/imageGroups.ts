/**
 * Group consecutive inline images in a rendered Markdown HAST tree into `<div data-img-group="1">` containers
 * so the web UI renders them in an inline scrollable/flip-able comparison viewer (w11869).
 *
 * Groups:
 * 1. Consecutive image-only paragraphs (`![a](u1)\n\n![b](u2)`) whose combined image count is >= 2.
 * 2. Runs of 2+ consecutive images inside a paragraph that also has text (`Compare: ![a](u1) ![b](u2)` or
 *    `Option A:\n![a](u1)\n![b](u2)`), splitting the paragraph so `<div data-img-group="1">` sits at block level.
 *
 * Single images and videos (`isVideoPath`) are left untouched.
 */
import type { IdHastNode } from './idLinks.ts';
import { isVideoPath, localPath } from './imagePaths.ts';

const BLOCK_PARENTS = new Set(['root', 'blockquote', 'li', 'div', 'section', 'article']);

function isWhitespace(node: IdHastNode): boolean {
  return node.type === 'text' && /^\s*$/.test(node.value ?? '');
}

function isBreak(node: IdHastNode): boolean {
  return node.type === 'element' && node.tagName === 'br';
}

function isSeparator(node: IdHastNode): boolean {
  return isWhitespace(node) || isBreak(node);
}

/** Whether `node` is a non-video `<img>` element with a non-empty `src`. */
export function isGroupableImage(node: IdHastNode): boolean {
  if (node.type !== 'element' || node.tagName !== 'img') return false;
  const src = typeof node.properties?.src === 'string' ? node.properties.src.trim() : '';
  if (!src) return false;
  const target = localPath(src) ?? src;
  return !isVideoPath(target);
}

/** If `node` is a `<p>` containing only groupable `<img>` elements (and whitespace/`<br>`), return those `<img>` nodes. */
function imagesOnlyParagraph(node: IdHastNode): IdHastNode[] | null {
  if (node.type !== 'element' || node.tagName !== 'p' || !node.children?.length) return null;
  const imgs: IdHastNode[] = [];
  for (const child of node.children) {
    if (isGroupableImage(child)) imgs.push(child);
    else if (!isSeparator(child)) return null;
  }
  return imgs.length > 0 ? imgs : null;
}

function makeGroupDiv(imgs: IdHastNode[]): IdHastNode {
  return {
    type: 'element',
    tagName: 'div',
    properties: { dataImgGroup: '1' },
    children: imgs,
  };
}

function trimEdgeSeparators(nodes: IdHastNode[]): IdHastNode[] {
  let start = 0;
  let end = nodes.length;
  while (start < end && isSeparator(nodes[start])) start++;
  while (end > start && isSeparator(nodes[end - 1])) end--;
  return nodes.slice(start, end);
}

/**
 * Split a `<p>` that contains one or more runs of >= 2 consecutive groupable images into block-level
 * `<p>` and `<div data-img-group="1">` nodes. Returns `null` if the paragraph has no run of >= 2 images.
 */
function splitMixedParagraph(p: IdHastNode): IdHastNode[] | null {
  if (p.type !== 'element' || p.tagName !== 'p' || !p.children?.length) return null;
  const children = p.children;
  const out: IdHastNode[] = [];
  let buf: IdHastNode[] = [];
  let foundGroup = false;
  let i = 0;

  while (i < children.length) {
    if (isGroupableImage(children[i])) {
      const runImgs: IdHastNode[] = [children[i]];
      let j = i + 1;
      let lastImgEnd = j;
      while (j < children.length) {
        if (isSeparator(children[j])) {
          j++;
        } else if (isGroupableImage(children[j])) {
          runImgs.push(children[j]);
          j++;
          lastImgEnd = j;
        } else {
          break;
        }
      }
      if (runImgs.length >= 2) {
        foundGroup = true;
        const before = trimEdgeSeparators(buf);
        if (before.length) out.push({ type: 'element', tagName: 'p', properties: p.properties ? { ...p.properties } : {}, children: before });
        buf = [];
        out.push(makeGroupDiv(runImgs));
        i = lastImgEnd;
        continue;
      }
    }
    buf.push(children[i]);
    i++;
  }

  if (!foundGroup) return null;
  const tail = trimEdgeSeparators(buf);
  if (tail.length) out.push({ type: 'element', tagName: 'p', properties: p.properties ? { ...p.properties } : {}, children: tail });
  return out;
}

/** Walk `node` in place, grouping consecutive inline images into `<div data-img-group="1">` blocks. */
export function groupImagesInTree(node: IdHastNode): void {
  if (!node.children?.length) return;

  const isBlockParent = node.type === 'root' || (node.type === 'element' && BLOCK_PARENTS.has(node.tagName ?? ''));
  if (isBlockParent) {
    const next: IdHastNode[] = [];
    const children = node.children;
    let i = 0;

    while (i < children.length) {
      const firstImgs = imagesOnlyParagraph(children[i]);
      if (firstImgs) {
        // Collect consecutive image-only paragraphs separated only by whitespace text nodes.
        const allImgs = [...firstImgs];
        let j = i + 1;
        let lastRunEnd = j;
        while (j < children.length) {
          if (isWhitespace(children[j])) {
            j++;
          } else {
            const more = imagesOnlyParagraph(children[j]);
            if (more) {
              allImgs.push(...more);
              j++;
              lastRunEnd = j;
            } else {
              break;
            }
          }
        }
        if (allImgs.length >= 2) {
          next.push(makeGroupDiv(allImgs));
          i = lastRunEnd;
          continue;
        }
        // Single image in a single paragraph: leave untouched.
        next.push(children[i]);
        i++;
        continue;
      }

      const split = splitMixedParagraph(children[i]);
      if (split) {
        next.push(...split);
        i++;
        continue;
      }

      next.push(children[i]);
      i++;
    }

    node.children = next;
  }

  for (const child of node.children) {
    if (child.type === 'element' && child.properties?.dataImgGroup === '1') continue;
    groupImagesInTree(child);
  }
}
