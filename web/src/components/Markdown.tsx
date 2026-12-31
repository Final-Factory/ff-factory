import { createContext, lazy, memo, Suspense, useContext, useMemo, useRef, useState, type ComponentProps } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { attachmentDownloadId, linkAttachmentsInTree } from '../../../shared/attachments';
import type { IdHastNode } from '../../../shared/idLinks';
import { groupImagesInTree } from '../../../shared/imageGroups';
import { DATA_IMAGE_URI, isVideoPath, localPath, MAX_DATA_URI } from '../../../shared/imagePaths';
import { sanitizeSvg } from '../../../shared/svg';
import { reportStill, watchStill } from '../mediaTrouble';
import { openLightbox, type LightboxItem } from '../store';
import { AttachmentBase, AttachmentChip, attachmentUrl } from './Attachments';
import { ImageCompare, type CompareItem } from './ImageCompare';
import { baseName, FullQualityLink, PreviewVideo } from './Images';
import { IdRef, useIdLinkPlugin } from './IdLink';
import { CopyButton, Icon } from './ui';

const Mermaid = lazy(() => import('./Mermaid'));

/**
 * The URL that shows a local image path in a message (through the authenticated /api/image, or the copy kept with
 * the transcript). Without one, local images are left out: nothing says whose folders they are in.
 */
export const LocalImages = createContext<((path: string) => string) | null>(null);

type HastNode = { type: string; value?: string; children?: HastNode[] };
const textOf = (n: HastNode | undefined): string => (n ? (n.value ?? '') + (n.children ?? []).map(textOf).join('') : '');

/** A fenced code block under a slim bar with its language and a Copy button; a mermaid block is drawn. */
function CodeBlock({ node, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const ref = useRef<HTMLPreElement>(null);
  const code = node?.children?.[0];
  const cls = code && 'properties' in code ? String(code.properties?.className ?? '') : '';
  const lang = /language-([\w#+.-]+)/.exec(cls)?.[1];
  if (lang === 'mermaid') {
    const source = textOf(code as HastNode).replace(/\n$/, '');
    return (
      <Suspense fallback={<div className="md-code md-mermaid-loading dim small">Drawing diagram…</div>}>
        <Mermaid source={source} />
      </Suspense>
    );
  }
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span className="md-code-lang">{lang ?? 'code'}</span>
        <CopyButton getText={() => ref.current?.innerText.replace(/\n$/, '') ?? ''} label="Copy code" />
      </div>
      <pre ref={ref} {...props} />
    </div>
  );
}

/** A `data:image/…;base64` URI safe to show, or undefined: an SVG one is rebuilt by the sanitiser (shared/svg.ts). */
export function safeDataImage(uri: string): string | undefined {
  if (uri.length > MAX_DATA_URI || !DATA_IMAGE_URI.test(uri)) return undefined;
  if (!uri.startsWith('data:image/svg+xml')) return uri;
  try {
    const bytes = Uint8Array.from(atob(uri.slice(uri.indexOf(',') + 1).replace(/\s/g, '')), (c) => c.charCodeAt(0));
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizeSvg(new TextDecoder().decode(bytes)))}`;
  } catch {
    return undefined;
  }
}

/**
 * The pictures of one message (w5151): every still and clip in the same rendered markdown, in reading order, and the
 * index of the one clicked, so the lightbox pages through them with its arrows and the arrow keys. Read from the page at
 * the click, so a picture that failed to load (shown as its name) is left out and the order is the one on screen.
 */
export function messageMedia(from: Element, self: LightboxItem): [LightboxItem[], number] {
  const root = from.closest('.md');
  const marks = root ? Array.from(root.querySelectorAll<HTMLElement>('[data-lb-src]')) : [];
  const items = marks.map((m) => ({ src: m.dataset.lbSrc ?? '', name: m.dataset.lbName ?? '', ...(m.dataset.lbVideo ? { video: true } : {}) }));
  const at = marks.findIndex((m) => m === from || m.contains(from));
  return at < 0 ? [[self], 0] : [items, at];
}

/** An image in the text, at its own size up to the column's width; a click opens it full size. */
function InlineImage({ src, name, alt }: { src: string; name: string; alt?: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <code title="This image is not available">{alt || name}</code>;
  return (
    <button type="button" className="md-img" title={alt || name} data-lb-src={src} data-lb-name={name} onClick={(e) => openLightbox(...messageMedia(e.currentTarget, { src, name }))}>
      <img ref={watchStill('text')} src={src} alt={alt || name} loading="lazy" onError={(e) => (reportStill(e.currentTarget, 'text', 'error'), setBroken(true))} />
    </button>
  );
}

/**
 * A video written as a markdown image, `![clip](</srv/fff/review/w1/clip.mp4>)`: an inline player on its web preview
 * (w1248) that loads only its metadata until played (seeking uses HTTP ranges), and a link to the full-quality original. Spans, not a figure: the text sits in a paragraph.
 */
function InlineVideo({ src, name, alt }: { src: string; name: string; alt?: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <code title="This video is not available">{alt || name}</code>;
  return (
    <span className="md-video" data-lb-src={src} data-lb-name={name} data-lb-video="1">
      <PreviewVideo src={src} onBroken={() => setBroken(true)} />
      <span className="md-video-cap dim small">
        <span className="ellipsis mono">{alt || name}</span>
        <FullQualityLink src={src} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={(e) => openLightbox(...messageMedia(e.currentTarget, { src, name, video: true }))} title="Open large">
          <Icon name="expand" size={12} />
        </button>
      </span>
    </span>
  );
}

type ResolvedMedia = { src: string; name: string; video?: boolean } | { refused: true } | undefined;

function resolveMdImage(url: string, alt: string | undefined, resolve: ((path: string) => string) | null): ResolvedMedia {
  const path = localPath(url);
  if (path) {
    if (!resolve) return undefined;
    const r = resolve(path);
    return r ? { src: r, name: baseName(path), video: isVideoPath(path) } : { refused: true };
  }
  if (url.startsWith('data:')) {
    const safe = safeDataImage(url);
    return safe ? { src: safe, name: alt || 'image' } : { refused: true };
  }
  return url ? { src: url, name: alt || baseName(url) } : undefined;
}

function MdImage({ src, alt }: ComponentProps<'img'> & ExtraProps) {
  const resolve = useContext(LocalImages);
  const url = typeof src === 'string' ? src : '';
  const shown = useMemo(() => resolveMdImage(url, alt, resolve), [url, resolve, alt]);
  if (!shown) return null;
  if ('refused' in shown) return <code title="Only PNG, JPEG, GIF, WebP and SVG images under 1.5 MB are shown">{alt || 'image'} (not shown)</code>;
  if ('video' in shown && shown.video) return <InlineVideo src={shown.src} name={shown.name} alt={alt} />;
  return <InlineImage src={shown.src} name={shown.name} alt={alt} />;
}

/** A group of 2+ consecutive inline images rendered as an inline scrollable/flip-able comparison viewer (w11869). */
function ImageGroup({ node }: { node?: ExtraProps['node'] }) {
  const resolve = useContext(LocalImages);
  const [broken, setBroken] = useState<Set<string>>(new Set());
  const rawImgs = useMemo(() => {
    const list: Array<{ url: string; alt?: string }> = [];
    for (const child of (node?.children ?? []) as Array<{ type?: string; tagName?: string; properties?: Record<string, unknown> }>) {
      if (child.type !== 'element' || child.tagName !== 'img') continue;
      const url = typeof child.properties?.src === 'string' ? child.properties.src : '';
      const alt = typeof child.properties?.alt === 'string' ? child.properties.alt : undefined;
      if (url) list.push({ url, alt });
    }
    return list;
  }, [node]);

  const { valid, refused } = useMemo(() => {
    const v: CompareItem[] = [];
    const r: string[] = [];
    for (const item of rawImgs) {
      const res = resolveMdImage(item.url, item.alt, resolve);
      if (!res) continue;
      if ('refused' in res) r.push(item.alt || 'image');
      else if (!res.video) v.push({ src: res.src, name: res.name, alt: item.alt });
    }
    return { valid: v, refused: r };
  }, [rawImgs, resolve]);

  const shown = valid.filter((it) => !broken.has(it.src));
  const brokenItems = valid.filter((it) => broken.has(it.src));

  return (
    <div className="md-img-group">
      {shown.length >= 2 ? (
        <ImageCompare
          items={shown}
          stillKind="text"
          onOpen={(idx, from) => openLightbox(...messageMedia(from, { src: shown[idx].src, name: shown[idx].name }))}
          onBroken={(src) => setBroken((b) => new Set(b).add(src))}
        />
      ) : shown.length === 1 ? (
        <InlineImage src={shown[0].src} name={shown[0].name} alt={shown[0].alt} />
      ) : null}
      {brokenItems.map((it, i) => (
        <code key={`broken-${i}`} title="This image is not available">
          {it.alt || it.name}
        </code>
      ))}
      {refused.map((label, i) => (
        <code key={`refused-${i}`} title="Only PNG, JPEG, GIF, WebP and SVG images under 1.5 MB are shown">
          {label} (not shown)
        </code>
      ))}
    </div>
  );
}

/**
 * Keep local paths as they are (the default would blank "F:\\…" as an unknown "f:" scheme), and image data URIs
 * as a src (MdImage checks them); everything else goes through react-markdown's safe-protocol filter.
 */
const urlTransform = (url: string, key: string) => (localPath(url) || (key === 'src' && url.startsWith('data:image/')) ? url : defaultUrlTransform(url));

/**
 * A link in rendered Markdown: a portal attachment download path (`/api/attachments/<id>/download`) resolves through
 * the project's base-path helper and opens as a download instead of being caught as a local filesystem path (w9241).
 */
function MdLink({ node: _node, ...props }: ComponentProps<'a'> & ExtraProps) {
  const base = useContext(AttachmentBase);
  const attId = attachmentDownloadId(props.href);
  if (attId) {
    return (
      <a {...props} href={attachmentUrl(attId, base)} download data-attachment-id={attId}>
        {props.children}
      </a>
    );
  }
  return props.href && localPath(props.href) ? <code>{props.children}</code> : <a {...props} target="_blank" rel="noreferrer noopener" />;
}

const components: Components = {
  a: MdLink,
  img: ({ node: _node, ...props }) => <MdImage {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="md-table-wrap">
      <table {...props} />
    </div>
  ),
  pre: CodeBlock,
  div: ({ node, ...props }) => {
    if ((props as Record<string, unknown>)['data-img-group'] === '1') return <ImageGroup node={node} />;
    return <div {...props} />;
  },
  // A bare attachment id (w9241) becomes a download chip; an id in an orchestrator's chat (w6216, ./IdLink.tsx) links while known.
  span: ({ node: _node, ...props }) => {
    const attId = (props as Record<string, unknown>)['data-att-id'];
    if (typeof attId === 'string') return <AttachmentChip id={attId} />;
    const token = (props as Record<string, unknown>)['data-id-token'];
    return typeof token === 'string' ? <IdRef token={token} /> : <span {...props} />;
  },
};

const REMARK = [remarkGfm];
const ATT_REHYPE = () => (tree: IdHastNode) => linkAttachmentsInTree(tree);
const IMG_GROUP_REHYPE = () => (tree: IdHastNode) => groupImagesInTree(tree);

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const idLinks = useIdLinkPlugin();
  const hasAtt = text.includes('att_');
  const hasImg = text.includes('![');
  const rehype = useMemo(() => {
    const list: Array<() => (tree: IdHastNode) => void> = [];
    if (idLinks) list.push(idLinks);
    if (hasAtt) list.push(ATT_REHYPE);
    if (hasImg) list.push(IMG_GROUP_REHYPE);
    return list;
  }, [idLinks, hasAtt, hasImg]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={rehype} components={components} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
