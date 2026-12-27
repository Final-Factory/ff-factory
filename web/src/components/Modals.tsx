import { useRef, useState } from 'react';
import { modelName, pickerModels } from '../../../shared/models';
import { EFFORT_LEVELS, type AppState, type EffortLevel, type PermissionMode } from '../../../shared/types';
import { api } from '../api';
import { sessionRoute } from '../attention';
import { attempt, upsertSession } from '../store';
import { FREE_TEXT, navigate, PERMISSION_MODES } from '../util';
import { useTextareaDictation } from '../voice/useTextareaDictation';
import { DictationBar, MicButton } from './Mic';
import { Modal } from './ui';

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** `machine`: the computer whose page asked (w8985), else this host's own daemon. */
export function NewSandboxModal({ app, machine, onClose }: { app: AppState; machine?: { id: string; name: string }; onClose: () => void }) {
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [base, setBase] = useState('');
  const [seedLibrary, setSeedLibrary] = useState(true);
  const [startUnity, setStartUnity] = useState(false);
  const [busy, setBusy] = useState(false);

  const slug = slugify(name);
  const valid = slug.length > 0;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const sb = await attempt(
      api.createSandbox({
        name: slug,
        branch: branch.trim() || undefined,
        base: base.trim() || undefined,
        seedLibrary,
        startUnity,
        machine: machine?.id,
      }),
    );
    setBusy(false);
    if (sb) {
      // Made by this host's own daemon (the portal holds none itself, w510): its page fills in from the daemon's next report.
      navigate({ view: 'msandbox', machineId: sb.machine, sandboxId: sb.id });
      onClose();
    }
  };

  return (
    <Modal
      title={machine ? `New sandbox on ${machine.name}` : 'New sandbox'}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!valid || busy} onClick={submit}>
            {busy ? 'Creating…' : 'Create sandbox'}
          </button>
        </>
      }
    >
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span>Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="shader-work" autoFocus />
          {name && slug !== name && <small className="mono dim">will be “{slug}”</small>}
        </label>
        <div className="field-row">
          <label className="field">
            <span>Branch</span>
            <input className="input mono" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder={`sandbox/${slug || '<name>'}`} />
          </label>
          <label className="field">
            <span>Base</span>
            <input className="input mono" value={base} onChange={(e) => setBase(e.target.value)} placeholder={app.config.defaultBase} />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={seedLibrary} onChange={(e) => setSeedLibrary(e.target.checked)} />
          <span>
            Seed Library <small className="dim">copy the warm Library so Unity opens fast</small>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={startUnity} onChange={(e) => setStartUnity(e.target.checked)} />
          <span>Start Unity when ready</span>
        </label>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Where a new worker runs: a machine's sandbox ("m5/sb1"; never a main clone, w536, docs/machines.md). */
export type AgentTarget = { sandboxId: string; name: string };

/**
 * The model a new worker or standing agent starts on for the signed-in person (w8628): their Default model (Settings,
 * "Claude pool") when they picked one, else the portal's default.
 */
export function myDefaultModel(app: AppState): string {
  const me = app.me?.userId?.toLowerCase();
  const own = Object.entries(app.settings?.model ?? {}).find(([k]) => k.toLowerCase() === me)?.[1];
  return own && own !== 'auto' ? own : app.config.defaultModel;
}

export function NewAgentModal({ app, target, onClose }: { app: AppState; target: AgentTarget; onClose: () => void }) {
  const [prompt, setPrompt] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const voice = useTextareaDictation({ value: prompt, setValue: setPrompt, ref: promptRef });
  const [title, setTitle] = useState('');
  const def = myDefaultModel(app);
  const [model, setModel] = useState(def);
  const [mode, setMode] = useState<PermissionMode | ''>('');
  const [effort, setEffort] = useState<EffortLevel | ''>('');
  const [busy, setBusy] = useState(false);
  const valid = prompt.trim().length > 0;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const s = await attempt(
      api.startSession({
        sandboxId: target.sandboxId,
        prompt: prompt.trim(),
        title: title.trim() || undefined,
        model: model || undefined,
        permissionMode: mode || undefined,
        effort: effort || undefined,
      }),
    );
    setBusy(false);
    if (s) {
      upsertSession(s);
      navigate(sessionRoute(s, app));
      onClose();
    }
  };

  const models = pickerModels(app.config.models, def);

  return (
    <Modal
      title={
        <>
          New agent in <span className="accent">{target.name}</span>
        </>
      }
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!valid || busy} onClick={submit}>
            {busy ? 'Starting…' : 'Start agent'}
          </button>
        </>
      }
    >
      <div className="form">
        <label className="field">
          <span>Prompt</span>
          <span className="dictate-wrap">
            <textarea
              ref={promptRef}
              {...FREE_TEXT}
              className="input"
              rows={6}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              {...voice.textareaProps}
              onKeyDown={(e) => {
                if (voice.keyDown(e)) return;
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
              }}
              placeholder="What should this agent do? (Ctrl/Cmd+Enter to start)"
              autoFocus
            />
            <MicButton d={voice.d} className="dictate-mic" />
          </span>
          <DictationBar d={voice.d} />
        </label>
        <label className="field">
          <span>Title</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Derived from the prompt if blank" />
        </label>
        <div className="field-row">
          <label className="field">
            <span>Model</span>
            <select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m} value={m}>
                  {modelName(m)}
                  {m === def ? ' (default)' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Permission mode</span>
            <select className="input" value={mode} onChange={(e) => setMode(e.target.value as PermissionMode | '')}>
              <option value="">Server default</option>
              {PERMISSION_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label} — {m.hint}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          <span>Effort</span>
          <select className="input" value={effort} onChange={(e) => setEffort(e.target.value as EffortLevel | '')}>
            <option value="">Server default</option>
            {EFFORT_LEVELS.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
          <small className="dim">How hard the model thinks (the Agent SDK's effort). xhigh and max cost more and take longer.</small>
        </label>
      </div>
    </Modal>
  );
}
