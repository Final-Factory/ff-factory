import { questionParts, type FollowUp } from '../../../shared/waitSummary';
import { at, projectApi } from '../base';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { splitMedia, type Ask } from '../../../shared/ask';
import { cardMedia } from '../../../shared/questionCard';
import { isVideoPath } from '../../../shared/imagePaths';
import { holdReload } from '../freshness';
import { reportStill, watchStill } from '../mediaTrouble';
import { useKeptState } from '../keep';
import { noteAnswered, openLightbox, toast } from '../store';
import { clearPending } from '../upload';
import { fmtBytes } from '../util';
import { useTextareaDictation } from '../voice/useTextareaDictation';
import { DictationBar, MicButton } from './Mic';
import { ImageCompare } from './ImageCompare';
import { PreviewVideo } from './Images';
import { PendingFileChips, useAnswerFiles } from './PendingFiles';
import { Icon } from './ui';

/** A still or a clip a card previews: an absolute path (the review folder's, or the asking worker's own). */
export interface CardMedia {
  url: string;
  alt: string;
}

/** /api/image for a path: the review folder needs no session; a worker's own file is read through its session. */
/** Read from the page's own project, or from the project whose base is given (a card drawn outside its project's page). */
const mediaSrc = (path: string, session?: string, base?: string) => {
  const q = new URLSearchParams({ ...(session ? { session } : {}), path });
  return base === undefined ? at(`/api/image?${q}`) : projectApi(base, `/image?${q}`);
};

/**
 * The stills as thumbnails (a click opens them full size) and the clips as players that play in the card (w1868, Ben on a
 * w1762 card: "You don't put the clip in this little intake waiting for input box, so I can't see it").
 */
export function Previews({ media, session, base }: { media: CardMedia[]; session?: string; base?: string }) {
  const [broken, setBroken] = useState<Set<string>>(new Set());
  const shown = media.filter((m) => !broken.has(m.url));
  if (!shown.length) return null;
  const items = shown.map((m) => ({ src: mediaSrc(m.url, session, base), name: m.alt || m.url.split(/[\\/]/).pop() || 'still', video: isVideoPath(m.url) }));
  const lost = (url: string) => setBroken((b) => new Set([...b, url]));
  const clips = shown.map((m, i) => ({ m, it: items[i] })).filter((x) => x.it.video);
  const stills = shown.map((m, i) => ({ m, it: items[i] })).filter((x) => !x.it.video);
  return (
    <div className="qc-media" data-testid="qc-media">
      {clips.map(({ m, it }) => (
        <figure key={m.url} className="qc-clip" data-testid="qc-clip">
          <PreviewVideo src={it.src} onBroken={() => lost(m.url)} />
          <figcaption className="small dim">{it.name}</figcaption>
        </figure>
      ))}
      {stills.length >= 2 ? (
        <ImageCompare
          items={stills.map(({ it }) => ({ src: it.src, name: it.name, alt: it.name }))}
          stillKind="card"
          className="img-compare-card"
          buttonClassName="qc-thumb"
          buttonTestId="qc-still"
          onOpen={(idx) => openLightbox(stills.map((x) => x.it), idx)}
          onBroken={(src) => {
            const hit = stills.find((x) => x.it.src === src);
            if (hit) lost(hit.m.url);
          }}
        />
      ) : (
        stills.map(({ m, it }, i) => (
          // w6825 + w9238: show the still's caption (what to look at and which side is which), falling back to its filename.
          <figure key={m.url} className="qc-still-fig">
            <button type="button" className="qc-thumb" data-testid="qc-still" title={`${it.name}: open full size`} aria-label={`Open ${it.name} full size`} onClick={() => openLightbox(stills.map((x) => x.it), i)}>
              <img ref={watchStill('card')} src={it.src} alt={it.name} loading="eager" onError={(e) => (reportStill(e.currentTarget, 'card', 'error'), lost(m.url))} />
            </button>
            <figcaption className="small dim qc-cap">{it.name}</figcaption>
          </figure>
        ))
      )}
    </div>
  );
}

/** The six parts a waiting card says besides its question and answers (w1868, shared/waitSummary.ts). */
export interface CardSummary {
  /** w9022: the request it is about (its number, a link, and its title whole), the card's first line. Absent: the title. */
  head?: ReactNode;
  /** 1. What it is, in one plain line. */
  what: string;
  /** w9022: a hand-up's follow-ups, each listed whole with what it does (its full brief one click away). */
  followUps?: FollowUp[];
  /** 2. Who must act and how long it has waited. */
  meta: ReactNode;
  /** 4. For an input with no answers to pick: the one step. */
  step?: string;
  /** 6. What happens after the answer. */
  after?: string;
  /** What changed since it was asked. */
  stale?: string;
  /** A visual question with no still or clip. */
  noMedia?: boolean;
}

export interface QuestionCardProps {
  /** Its own key for what is kept across a reload (the answers so far, a typed answer). */
  id: string;
  testId: string;
  title: string;
  /** Structured questions, shown one at a time (a wait of several gives each its own card, w6925: WaitingTab WaitCard). Empty: `question` is asked in words alone. */
  asks: Ask[];
  /** The question when there are no structured ones (a free-text question, cleaned). */
  question: string;
  /** The review stills and clips the wait names; each question's own media come first. */
  previews: string[];
  /** The worker whose files the media are, when they are not in the review folder. */
  mediaSession?: string;
  /**
   * The project the media are read from, as its base path ('' for the hub's own, "/p/<id>" for a cell), on a card drawn
   * outside its project's page (the All projects view, w8938). Absent: the page's own project.
   */
  mediaBase?: string;
  /** Whether the viewer answers it; otherwise the card says who does and its buttons are off. */
  mine: boolean;
  /** Who answers it, when it is not the viewer. */
  answeredBy?: string;
  /**
   * w4238: the owner(s) the viewer answers it for, another owner: the card says so above its answers, and with several
   * questions offers to send those answered and leave the rest to them.
   */
  onBehalfOf?: string;
  /** With several questions, whom the unanswered ones are left to when the viewer sends only some (w4238). */
  leaveRest?: string;
  /**
   * Answer it: the label picked or the words typed (several questions: each one's answer, in order), and the ids of the files
   * attached to it (w1912; none unless `attachable`). False when it failed.
   */
  onAnswer?: (text: string, answers: string[], attachments: string[]) => Promise<boolean>;
  /** The answer box takes files: a paperclip, paste and drop, uploaded as the chat box's are (w1912). The answer names them. */
  attachable?: boolean;
  /** What the free box says (default "Or type your own answer"). */
  freeLabel?: string;
  /** Shown instead of the answer controls once answered (sent to the orchestrator, recorded). */
  done?: ReactNode;
  /** A quiet line under the question (an intake report's possible repeat). */
  note?: string;
  /** Something to look at before answering, under the question (the Live view's button). */
  look?: ReactNode;
  /** Controls that answer it besides the buttons (a worker's permission cards). */
  extra?: ReactNode;
  /** Everything else, behind one Details link. */
  details: ReactNode;
  busy?: boolean;
  /** What it is, who acts and since when, and what follows the answer (w1868): shown under the answers, in place of the title. */
  summary?: CardSummary;
  /** Answering it lets a worker go on (w2856): said beside who acts. */
  holds?: boolean;
  /**
   * What it is about, read before the question (w3602, lothsahn: "What am I approving?"): an intake request's summary
   * in plain words, at the top of the card.
   */
  lead?: ReactNode;
  /** w6925: this card is one of a wait's several questions, each a card of its own: which one, said above it. */
  part?: { index: number; of: number };
}

/**
 * A card on the Waiting on input and Intake tabs (w1597, Ben: "just ask the question clearly, give me the option selections
 * and thats it"): the request's title, one question at a time, its answers as buttons (the recommended one first, marked)
 * with a box for a free answer, its stills and clips as previews, and one collapsed Details link for the rest. A click sends
 * the answer the way a typed one goes (the caller's onAnswer); with several questions the answers are sent together after
 * the last, and Back goes to the one before.
 */
export function QuestionCard(p: QuestionCardProps) {
  const n = p.asks.length;
  // The answers given so far, kept across a reload for a new version (web/src/keep.ts).
  const [kept, setKept] = useKeptState(`qc.answers.${p.id}`, '[]');
  const answers = (() => {
    try {
      const a = JSON.parse(kept) as unknown;
      return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string').slice(0, n) : [];
    } catch {
      return [];
    }
  })();
  const [typed, setTyped] = useKeptState(`qc.typed.${p.id}`, '');
  const [sending, setSending] = useState(false);
  // Files attached to this card's answer (w1912): the chat box's uploader, kept per card.
  const filesKey = `card:${p.id}`;
  const attach = useAnswerFiles(filesKey);
  const pickerRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  // The same dictation as the chat box (w1817): the transcript lands in the box for the answer to be edited before Send.
  const freeBox = useRef<HTMLTextAreaElement>(null);
  const voice = useTextareaDictation({ value: typed, setValue: setTyped, ref: freeBox });
  // A dictated answer is a sentence or more: the box grows to show it all for review (up to a few lines), instead of cutting it off in its one-line box.
  useLayoutEffect(() => {
    const el = freeBox.current;
    if (!el) return;
    const fit = () => {
      // w9493: in a hidden pane (the All projects Waiting pane on a phone is `display: none` until shown) every size
      // reads 0, and fitting then pinned the box at 0 px: shown, all the boxes grew back a frame later and WebKit
      // dropped the scroll to the card a notice's Answer had just started. Unlaid out, the box keeps its own height
      // (its rows) and is fitted once it has a width (the observer below).
      if (!el.clientWidth) {
        el.style.height = '';
        return;
      }
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, 160)}px`;
    };
    fit();
    // The buttons beside the box (paperclip, mic) can settle after this runs and narrow it: the text wraps again, so fit again.
    let width = el.clientWidth;
    const watch = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    watch?.observe(el);
    return () => watch?.disconnect();
  }, [typed, kept]);
  useEffect(() => {
    holdReload(`qc:${p.id}`, sending);
    return () => holdReload(`qc:${p.id}`, false);
  }, [p.id, sending]);
  const step = Math.min(answers.length, Math.max(n - 1, 0));
  const ask: Ask | undefined = p.asks[step];
  const live = p.mine && !!p.onAnswer && !p.done && !sending && !p.busy;
  const attachments = p.attachable ? attach.files : [];
  const waitingForFiles = attachments.some((f) => !f.ref && !f.error);
  const give = async (answer: string) => {
    // Files alone are an answer: the words then point at them.
    const text = answer.trim() || (attachments.length ? `See the attached ${attachments.length > 1 ? 'files' : 'file'}.` : '');
    if (!text || !live) return;
    if (waitingForFiles) return;
    if (attachments.some((f) => f.error)) return toast('An attachment did not upload: retry it or remove it', 'error');
    const sentFiles = attachments;
    const next = n > 1 ? [...answers.slice(0, step), text] : [text];
    if (n > 1 && next.length < n) {
      setKept(JSON.stringify(next));
      setTyped('');
      return;
    }
    setSending(true);
    const ok = await p.onAnswer!(text, next, sentFiles.flatMap((f) => (f.ref ? [f.ref.id] : [])));
    setSending(false);
    if (ok) {
      noteAnswered(p.id, p.asks[0]?.question || p.question || p.title, n > 1 ? next.join('; ') : text);
      clearPending(filesKey, sentFiles);
      setKept('[]');
      setTyped('');
    } else if (n > 1) setKept(JSON.stringify(next.slice(0, -1)));
  };
  const back = () => setKept(JSON.stringify(answers.slice(0, Math.max(step - 1, 0))));
  // w4238: an owner answering for another sends the questions answered so far and leaves the rest to that owner.
  const sendPart = async () => {
    if (!live || step === 0 || waitingForFiles) return;
    const given = answers.slice(0, step);
    setSending(true);
    const ok = await p.onAnswer!(given[given.length - 1] ?? '', given, attachments.flatMap((f) => (f.ref ? [f.ref.id] : [])));
    setSending(false);
    if (ok) {
      noteAnswered(p.id, p.asks[0]?.question || p.question || p.title, given.join('; '));
      clearPending(filesKey, attachments);
      setKept('[]');
      setTyped('');
    }
  };
  const q = ask ? splitMedia(ask.question).text : p.question;
  // The recommended answer first, whatever order it came in (shared/ask.ts checkAsk puts it there too).
  const options = [...(ask?.options ?? [])].sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended));
  const pickedHere = answers[step];
  const progress = n > 1 ? (
    <div className="qc-progress" data-testid="qc-progress">
      <span className="small dim">
        Question {step + 1} of {n}
      </span>
      <span className="qc-dots" aria-hidden>
        {p.asks.map((_, i) => (
          <span key={i} className={`qc-dot${i < answers.length ? ' done' : ''}${i === step ? ' now' : ''}`} />
        ))}
      </span>
      {step > 0 && !p.done && (
        <button type="button" className="link-btn small" onClick={back} data-testid="qc-back">
          Back
        </button>
      )}
      {step > 0 && p.leaveRest && live && (
        <button type="button" className="link-btn small" onClick={() => void sendPart()} data-testid="qc-send-part">
          Send {step === 1 ? 'this answer' : `these ${step} answers`}, leave the rest to {p.leaveRest}
        </button>
      )}
    </div>
  ) : (
    p.part && (
      <div className="qc-progress" data-testid="qc-part">
        <span className="small dim">
          Question {p.part.index + 1} of {p.part.of} on this request
        </span>
      </div>
    )
  );
  const optionButtons = options.length > 0 && (
    <div className="qc-options" role="group" aria-label={`Answers to: ${q}`}>
      {options.map((o) => {
        const d = splitMedia(o.description ?? '');
        return (
          <button
            key={o.label}
            type="button"
            className={`qc-opt${o.recommended ? ' qc-rec' : ''}${pickedHere === o.label ? ' qc-picked' : ''}`}
            data-testid="qc-option"
            disabled={!live || waitingForFiles}
            title={waitingForFiles ? 'Waiting for the attachments to upload' : undefined}
            onClick={() => void give(o.label)}
          >
            <span className="qc-opt-head">
              <span className="qc-opt-label">{o.label}</span>
            </span>
            {d.text && <span className="qc-opt-desc">{d.text}</span>}
            {/* Recommended sits in one place: above the answer (CSS order; the label stays first for a screen reader). */}
            {o.recommended && (
              <span className="chip chip-amber qc-tag" data-testid="qc-recommended">
                Recommended
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
  const freePrompt = p.freeLabel ?? (options.length ? 'Or type your own answer' : 'Your answer');
  // Files pasted or dropped on the answer box (w1912): a screenshot from the clipboard, files copied in Finder or Explorer.
  const takeFiles = (e: { dataTransfer?: DataTransfer | null; clipboardData?: DataTransfer | null; preventDefault: () => void }, from: 'drop' | 'paste') => {
    const list = [...((from === 'drop' ? e.dataTransfer : e.clipboardData)?.files ?? [])];
    if (!p.attachable || !list.length) return false;
    e.preventDefault();
    if (live) attach.add(list);
    return true;
  };
  const attachButton = p.attachable && (
    <>
      <button type="button" className="btn btn-ghost btn-icon qc-attach" onClick={() => pickerRef.current?.click()} disabled={!live} title={`Attach images or files (up to ${fmtBytes(attach.limits.maxBytes)}; or paste / drop them)`} aria-label="Attach files" data-testid="qc-attach">
        <Icon name="paperclip" size={16} />
      </button>
      <input
        ref={pickerRef}
        type="file"
        multiple
        hidden
        data-picker="files"
        onChange={(e) => {
          if (e.target.files) attach.add(e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );
  const sendLabel = n > 1 && step < n - 1 ? 'Next' : 'Send';
  const free = p.mine && p.onAnswer && !p.done && (
    <>
      {p.attachable && <PendingFileChips ownerId={filesKey} files={attach.files} thumbs />}
      <div
        className={`composer-box qc-free${dragging ? ' dragging' : ''}`}
        onDragOver={(e) => {
          if (!p.attachable || !e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false);
          takeFiles(e, 'drop');
        }}
      >
        <textarea
          ref={freeBox}
          data-kept
          className="composer-input qc-free-text"
          rows={options.length ? 1 : 2}
          placeholder={freePrompt}
          aria-label={freePrompt}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          {...voice.textareaProps}
          onPaste={(e) => {
            // Text pastes as usual; files (a screenshot) are attachments.
            takeFiles(e, 'paste');
          }}
          onKeyDown={(e) => void voice.keyDown(e)}
        />
        {/* w8930: the chat box's own parts at a compact size: the field, then the paperclip, the mic and a round send inside it. */}
        <div className="composer-actions qc-free-actions">
          {attachButton}
          <MicButton d={voice.d} className="qc-mic" />
          <button
            type="button"
            className="btn btn-primary btn-icon btn-send"
            disabled={!live || waitingForFiles || (!typed.trim() && !attachments.length)}
            title={waitingForFiles ? 'Waiting for the attachments to upload' : sendLabel}
            aria-label={sendLabel}
            onClick={() => void give(typed)}
            data-testid="qc-send"
          >
            <Icon name="send" size={16} />
          </button>
        </div>
      </div>
      <DictationBar d={voice.d} />
    </>
  );
  const details = (
    <details className="qc-details" data-testid="qc-details">
      <summary className="small dim">Details</summary>
      <div className="qc-details-body">{p.details}</div>
    </details>
  );
  // w8983: who answers it, where the answer box would be (its buttons are off), not under Details where it looked like a note.
  const others = !p.mine && (
    <p className="small dim qc-others" data-testid="qc-others">
      {p.answeredBy ? `${p.answeredBy} answers this.` : 'Someone else answers this.'}
    </p>
  );
  // The question's own stills and clips first, then the review files the wait names (w1868: a clip that sat only in Details
  // was never seen), then each answer's own under the answers.
  const media = cardMedia(ask, p.previews);
  const optionMedia = options.map((o) => ({ label: o.label, media: cardMedia(undefined, splitMedia(o.description ?? '').media.map((m) => m.url)) })).filter((x) => x.media.length);
  const sum = p.summary;
  const holdsChip = p.holds && (
    <span className="chip chip-amber qc-holds" data-testid="qc-holds">
      A worker waits on this
    </span>
  );
  // w2856 (lothsahn: "have it have the question at the top so it's easy to answer"): the question is the card's big line;
  // one with no words of its own leads with its one step, else with what it is.
  const top = q || sum?.step || sum?.what || p.title;
  const stepOnTop = !q && !!sum?.step;
  // w9022 (lothsahn: "I don't understand enough context to answer"): one small line above it names the request (its number
  // and whole title) and one says what it is in plain words, so the question is read knowing what it decides. w8983's one
  // order holds: every card, here and in the All projects view, is head, what, question, answers, then who acts and Details.
  const what = sum && sum.what !== top && sum.what !== p.title ? sum.what : undefined;
  return (
    <article className={`qc${p.mine ? ' mine' : ''}${p.holds ? ' qc-holding' : ''}`} data-testid={p.testId}>
      {progress}
      <header className="qc-head" data-testid="qc-head">
        {sum?.head ?? <span className="qc-title">{p.title}</span>}
        {holdsChip}
      </header>
      {what && (
        <p className="qc-what" data-testid="qc-what">
          {what}
        </p>
      )}
      {p.lead}
      <QuestionText q={top} legacy={!ask && !stepOnTop && !!q} />
      {!!sum?.followUps?.length && <FollowUps items={sum.followUps} />}
      {sum?.stale && (
        <p className="small dim qc-stale" data-testid="qc-stale">
          <span className="tone-amber">May be out of date:</span> {sum.stale}
        </p>
      )}
      {p.note && (
        <p className="small dim qc-note" data-testid="qc-note">
          {p.note}
        </p>
      )}
      <Previews media={media} session={p.mediaSession} base={p.mediaBase} />
      {sum?.noMedia && (
        <p className="small tone-amber" data-testid="qc-no-media">
          It asks about something you have to see, but no still or clip came with it: ask for one before you answer.
        </p>
      )}
      {sum?.step && !stepOnTop && (
        <p className="small qc-step" data-testid="qc-step">
          {sum.step}
        </p>
      )}
      {p.look}
      {p.done ?? (
        <>
          {p.onBehalfOf && p.mine && (
            <p className="small qc-behalf" data-testid="qc-behalf">
              <span className="chip chip-blue">For {p.onBehalfOf}</span> You may answer it as {p.onBehalfOf} would (you are both owners). {p.onBehalfOf} is told who answered and what.
            </p>
          )}
          {optionButtons}
          {optionMedia.map((x) => (
            <div key={x.label} className="qc-opt-media" data-testid="qc-opt-media">
              <span className="small dim">{x.label}:</span>
              <Previews media={x.media} session={p.mediaSession} base={p.mediaBase} />
            </div>
          ))}
          {p.extra}
          {free}
          {others}
        </>
      )}
      {p.done && p.extra}
      {sum?.after && (
        <p className="small qc-after" data-testid="qc-after">
          <span className="dim">After you answer:</span> {sum.after}
        </p>
      )}
      {/* Who acts and since when (w1868), under the answers: the request and what it is lead the card (w9022). */}
      {sum?.meta && (
        <footer className="qc-context" data-testid="qc-context">
          <span className="small dim qc-meta" data-testid="qc-meta">
            {sum.meta}
          </span>
        </footer>
      )}
      {details}
    </article>
  );
}

/**
 * w9022: a hand-up's follow-ups, numbered, each its whole title and the sentence that says what it does; the rest of its
 * brief opens under it (no title cut at 70 characters, no "and more").
 */
export function FollowUps({ items }: { items: FollowUp[] }) {
  return (
    <ol className="qc-followups" data-testid="qc-followups">
      {items.map((f, i) => (
        <li key={i} className="qc-followup" data-testid="qc-followup">
          <span className="qc-followup-title">{f.title}</span>
          {f.gist && <span className="small qc-followup-gist">{f.gist}</span>}
          {f.brief && (
            <details className="qc-followup-brief">
              <summary className="small dim">Its whole brief</summary>
              <p className="small">{f.brief}</p>
            </details>
          )}
        </li>
      ))}
    </ol>
  );
}

/** The question's words; a free-text one from before w1597 (no answers given) a size smaller. */
function QuestionText({ q, legacy }: { q: string; legacy: boolean }) {
  // w9022: a long question's reasons in plain text, its ask in bold under them (critic: eight lines of bold read as a wall).
  // A free-text question (no answers to pick) too: its ask set off from the report before it (critic: it read as a status).
  const { lead, ask } = questionParts(q);
  return (
    <p className={`qc-q${legacy && !lead ? ' qc-q-legacy' : ''}${lead ? ' qc-q-split' : ''}`} data-testid="qc-question">
      {lead && (
        <>
          <span className="qc-q-lead">{lead}</span>{' '}
        </>
      )}
      {lead ? <span className="qc-q-ask">{ask}</span> : ask}
    </p>
  );
}

/** A quiet line for Details: the label, then what. */
export function DetailLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="small qc-detail">
      <span className="dim">{label}:</span> {children}
    </p>
  );
}

