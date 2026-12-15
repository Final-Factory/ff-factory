import { createContext, useContext, useEffect, useState } from 'react';
import { at, BASE, projectApi } from '../base';
import type { AttachmentRef, DeliveredAttachment } from '../../../shared/types';
import { fmtBytes } from '../util';
import { Icon } from './ui';

/**
 * Project base for attachments rendered inside a message (w9241): `undefined` uses this page's project (`at(...)`),
 * while All projects chat (`MasterView`) sets each line's own project base (`''` for Final Factory, `'/p/<id>'` for a cell).
 */
export const AttachmentBase = createContext<string | undefined>(undefined);

/** Where an attachment downloads from (always as a file, never shown in the page: docs/attachments.md). */
export const attachmentUrl = (id: string, base?: string) =>
  base === undefined ? at(`/api/attachments/${encodeURIComponent(id)}/download`) : projectApi(base, `/attachments/${encodeURIComponent(id)}/download`);

const attachmentMetaUrl = (id: string, base?: string) =>
  base === undefined ? at(`/api/attachments/${encodeURIComponent(id)}`) : projectApi(base, `/attachments/${encodeURIComponent(id)}`);

type MetaResult = AttachmentRef | 'missing';
const metaCache = new Map<string, MetaResult>();
const metaInflight = new Map<string, Promise<MetaResult | undefined>>();

function loadAttachmentMeta(id: string, base: string | undefined, key: string): Promise<MetaResult | undefined> {
  const cached = metaCache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = metaInflight.get(key);
  if (existing) return existing;
  const p = fetch(attachmentMetaUrl(id, base), { credentials: 'same-origin' })
    .then(async (res): Promise<MetaResult | undefined> => {
      if (res.status === 404 || res.status === 400) {
        metaCache.set(key, 'missing');
        return 'missing';
      }
      if (!res.ok) return undefined;
      const data = (await res.json()) as Partial<AttachmentRef>;
      if (typeof data.id !== 'string' || typeof data.name !== 'string' || typeof data.size !== 'number') return undefined;
      const ref: AttachmentRef = {
        id: data.id,
        name: data.name,
        size: data.size,
        sha256: typeof data.sha256 === 'string' ? data.sha256 : '',
        kind: typeof data.kind === 'string' ? data.kind : 'file',
        mediaType: typeof data.mediaType === 'string' ? data.mediaType : 'application/octet-stream',
      };
      metaCache.set(key, ref);
      return ref;
    })
    .catch(() => undefined)
    .finally(() => metaInflight.delete(key));
  metaInflight.set(key, p);
  return p;
}

/**
 * A bare `att_` id named in a chat message (w9241): resolves its name and size from the project's attachment store
 * and renders as a clickable download chip. An unknown or expired id stays plain text.
 */
export function AttachmentChip({ id }: { id: string }) {
  const base = useContext(AttachmentBase);
  const key = `${base ?? BASE}:${id}`;
  const [meta, setMeta] = useState<MetaResult | undefined>(() => metaCache.get(key));
  useEffect(() => {
    const cached = metaCache.get(key);
    if (cached) {
      setMeta(cached);
      return;
    }
    setMeta(undefined);
    let live = true;
    void loadAttachmentMeta(id, base, key).then((res) => {
      if (live && res !== undefined) setMeta(res);
    });
    return () => {
      live = false;
    };
  }, [id, base, key]);

  if (meta === 'missing') return <>{id}</>;
  const href = attachmentUrl(id, base);
  if (!meta) {
    return (
      <a className="attach-chip attach-chip-inline" href={href} download title={id} data-testid="attachment-chip" data-attachment-id={id}>
        <Icon name="file" size={14} />
        <span className="attach-name">{id}</span>
        <Icon name="download" size={13} />
      </a>
    );
  }
  return (
    <a
      className="attach-chip attach-chip-inline"
      href={href}
      download={meta.name}
      title={[meta.kind, meta.id, meta.sha256 ? `sha256 ${meta.sha256}` : ''].filter(Boolean).join('\n')}
      data-testid="attachment-chip"
      data-attachment-id={id}
    >
      <Icon name="file" size={14} />
      <span className="attach-name">{meta.name}</span>
      <span className="attach-size">{fmtBytes(meta.size)}</span>
      <Icon name="download" size={13} />
    </a>
  );
}

/**
 * The files that came with a message (docs/attachments.md), each a download link with its size; the tooltip has its
 * kind, id and SHA-256, and, when the agent did not get its copy, why.
 */
export function AttachmentList({ items }: { items: DeliveredAttachment[] }) {
  return (
    <div className="attach-list">
      {items.map((a) => (
        <a
          key={a.id}
          className={`attach-chip${a.error ? ' failed' : ''}`}
          href={attachmentUrl(a.id)}
          download={a.name}
          title={[a.kind, a.id, `sha256 ${a.sha256}`, a.error ? `Not delivered: ${a.error}` : ''].filter(Boolean).join('\n')}
          data-testid="attachment"
        >
          <Icon name="file" size={14} />
          <span className="attach-name">{a.name}</span>
          <span className="attach-size">{a.error ? 'not delivered' : fmtBytes(a.size)}</span>
          <Icon name="download" size={13} />
        </a>
      ))}
    </div>
  );
}
