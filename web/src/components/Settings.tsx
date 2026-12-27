import { useEffect, useRef, useState } from 'react';
import { keptPools, poolChoice, poolChoices, poolValueOf, sourceText, type ProjectPool } from '../../../shared/poolChoices';
import { NOTIFY_KINDS, type AppVersion } from '../../../shared/types';
import { disablePush, enableInTab, enablePush, pushMode, setPref, testNotification, usePush } from '../notify';
import { api } from '../api';
import { attempt, logout, toast, toastError, useStore } from '../store';
import { SHORTCUT_LABEL, VOICE_PREF_DEFAULTS, refreshVoiceStatus, setVoicePrefs, useVoicePrefs, useVoiceStatus, type TtsEnginePref } from '../voice/dictation';
import { browserSpeechSupported } from '../voice/browserSpeech';
import type { VoiceEnginePref } from '../../../shared/voice';
import { Icon, Modal } from './ui';
import { versionLabel } from '../util';
import { VaultSettings } from './Vault';
import { DeviceSettings } from './Devices';
import { PeopleSettings } from './Projects';
import { OwnerComputers } from './OwnerMachines';
import { ModelLists } from './ModelLists';
import { useProduct } from '../brand';
import { PROJECT } from '../base';
import { setPortalSettingsOpen } from '../master';

/** This device's settings: notifications and voice input. */
export function SettingsModal({ app, onClose }: { app?: AppVersion; onClose: () => void }) {
  const p = usePush();
  const product = useProduct();
  const [testing, setTesting] = useState(false);
  const mode = pushMode(p);
  const on = mode === 'push';
  const inTab = mode === 'tab';
  const blocked = p.permission === 'denied' && !p.needsHomeScreen;
  const inTabCapable = !p.supported && !p.needsHomeScreen && p.permission !== 'unsupported' && p.permission !== 'denied';

  const status = p.needsHomeScreen
    ? `On iPhone and iPad, add ${product} to the Home Screen first (Share → Add to Home Screen), open it from there, then turn notifications on here.`
    : p.permission === 'denied'
      ? 'Notifications are blocked for this site, so nothing below reaches you. To allow them, open the site’s settings (the icon at the left of the address bar), set Notifications to Allow, then reload this page.'
      : on
        ? `On: this device gets notifications even when ${product} is closed.`
        : inTab
          ? 'On in this tab only: this browser cannot receive push notifications, so this tab shows them while it is in the background, and you get none once it is closed.'
          : !p.supported
            ? 'This browser cannot receive push notifications. Allowing them lets this tab show them while it is in the background.'
            : 'Off on this device: no notifications, from the browser or from this page.';

  return (
    <Modal
      title="This device"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-ghost danger-hover settings-signout" onClick={() => void logout()} title="Sign this browser out">
            Sign out
          </button>
          <span className="spacer" />
          {mode !== 'off' && (
            <button
              className="btn btn-ghost"
              disabled={testing}
              onClick={async () => {
                setTesting(true);
                try {
                  toast(await testNotification());
                } catch (e) {
                  toastError(e);
                } finally {
                  setTesting(false);
                }
              }}
            >
              Send a test
            </button>
          )}
          {p.supported && p.permission !== 'denied' && (
            <button className={`btn ${on ? 'btn-outline' : 'btn-primary'}`} disabled={p.busy} onClick={() => (on ? disablePush() : enablePush()).catch(toastError)}>
              {p.busy ? 'Working…' : on ? 'Turn off' : 'Turn on'}
            </button>
          )}
          {inTabCapable && (
            <button className={`btn ${inTab ? 'btn-outline' : 'btn-primary'}`} disabled={p.busy} onClick={() => (inTab ? disablePush() : enableInTab()).catch(toastError)}>
              {inTab ? 'Turn off' : p.permission === 'default' ? 'Allow in-tab notifications' : 'Turn on'}
            </button>
          )}
        </>
      }
    >
      <div className="form">
        {/* w8984: blocked is a warning with the way out, and the choices below are dimmed: none of them can reach you. */}
        <p className={`small ${blocked ? 'notify-blocked' : on ? 'tone-green' : 'dim'}`} role={blocked ? 'alert' : undefined} data-testid="notify-status">
          {blocked && <Icon name="alert" size={14} />}
          {status}
        </p>
        <div className={`field${blocked ? ' notify-off' : ''}`}>
          <span>Tell me when</span>
          {NOTIFY_KINDS.map((k) => (
            <label key={k.value} className="check">
              <input type="checkbox" checked={p.prefs[k.value]} disabled={blocked} onChange={(e) => void setPref(k.value, e.target.checked).catch(toastError)} />
              <span>
                {k.label} <small className="dim">{k.hint}</small>
              </span>
            </label>
          ))}
        </div>
        <p className="dim small">These choices belong to this device; your phone and your desktop can differ. While the app is in front, nothing pops up.</p>
        <VoiceSettings />
        <PoolSettings />
        <ModelLists />
        {/* w8937: a cell's own vault is its project's; the hub's is the portal's, in the portal's settings. */}
        {PROJECT ? <VaultSettings /> : null}
        <OwnerComputers />
        <PortalSettingsLink onOpen={onClose} />
        {app && (
          <div className="field about" data-testid="about-version">
            <span>About</span>
            <p className="small dim">
              {product} <span className="mono">{versionLabel(app)}</span> ·{' '}
              <a href="https://github.com/Final-Factory/ff-factory/blob/main/CHANGELOG.md" target="_blank" rel="noreferrer">
                changelog
              </a>
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

const PORTAL_SECTIONS = [
  { id: 'vault', name: 'Token vault' },
  { id: 'people-admin', name: 'Projects & People' },
  { id: 'devices', name: 'Devices' },
];

/**
 * w8937 (docs/multi-project.md §8): the portal's own settings, the master settings, for who manages the portal (the admin
 * and, w8944, who holds the portal grant). They open from the All projects view: the portal's vault with its lending and
 * sign-ins, Projects & People (the admin's), and device approval. Each section shows only what its route answers the
 * caller, so an owner of one project sees no other project's people (multi-project.md §3.2, F4).
 */
export function PortalSettingsModal({ onClose }: { onClose: () => void }) {
  // w8986: the sheet is long; a row of its sections at the top jumps to each. A section the caller is not answered never
  // draws, so the row lists only the ones that did (watched as they load).
  const sheet = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const read = () => {
      const next = PORTAL_SECTIONS.filter((x) => el.querySelector(`[data-testid="${x.id}"]`));
      setShown((old) => (old.length === next.length && old.every((x, i) => x.id === next[i].id) ? old : next));
    };
    read();
    const watch = new MutationObserver(read);
    watch.observe(el, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, []);
  return (
    <Modal title="Portal settings" onClose={onClose} wide>
      <div className="form portal-settings" data-testid="portal-settings" ref={sheet}>
        <p className="dim small">Settings for the whole portal, every project. Each project’s own settings are in its tab.</p>
        {shown.length > 1 ? (
          <nav className="settings-nav" aria-label="Sections" data-testid="portal-settings-nav">
            {shown.map((x) => (
              <button key={x.id} type="button" className="btn btn-sm btn-ghost" onClick={() => sheet.current?.querySelector(`[data-testid="${x.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
                {x.name}
              </button>
            ))}
          </nav>
        ) : null}
        <VaultSettings where="hub" />
        <PeopleSettings />
        <DeviceSettings />
      </div>
    </Modal>
  );
}

/** w8937: in a project's Settings, the way to the portal's own (for who may open them; nobody else sees the line). */
function PortalSettingsLink({ onOpen }: { onOpen: () => void }) {
  const portal = useStore((s) => !!s.tabsPortal);
  if (!portal) return null;
  return (
    <div className="field" data-testid="portal-settings-link">
      <span>Portal</span>
      <p className="small dim">The vault, people and devices belong to the whole portal: their settings are in Portal settings, at the end of the project tab bar.</p>
      <div>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          data-testid="portal-settings-link-open"
          onClick={() => {
            onOpen();
            setPortalSettingsOpen(true);
          }}
        >
          Open portal settings
        </button>
      </div>
    </div>
  );
}

/**
 * Whose account pool the signed-in person's work runs on (w1717, w10804, docs/vault.md section 4):
 * - Default ("pool"): unified portal pool (own accounts + any shared portal pool accounts; works out of the box for invited members).
 * - "own-first": prefer the person's own accounts first, falling back to the portal pool.
 * - "<otherUserId>": bill to another operator's pool (w1717).
 * - "vault:<name>": pin a specific subscription account.
 */
function PoolSettings() {
  const me = useStore((s) => s.app?.me?.userId);
  const people = useStore((s) => s.app?.poolPeople);
  const accounts = useStore((s) => s.app?.poolAccounts);
  const settings = useStore((s) => s.app?.settings);
  if (!me) return null;
  const value = poolValueOf(settings?.pool, me);
  const choices = poolChoices(me, { people, accounts, now: value });
  // The menu's value is spelled as its option is, whatever the case it was stored in.
  const shown = choices.find((c) => c.value.toLowerCase() === value.toLowerCase())?.value ?? value;
  // No toast: the menu shows what the server kept (the settings event), and a refusal shows as an error. In a project the
  // main portal takes the change first (w11736), so the menu waits for it and never shows a value that is not saved.
  const [saving, setSaving] = useState(false);
  const pick = async (to: string) => {
    setSaving(true);
    await attempt(api.setPool(to));
    setSaving(false);
  };
  const change = settings?.prefChanges?.[`pool:${me.toLowerCase()}`];
  return (
    <div className="field" data-testid="pool-settings">
      <span>Account pool</span>
      {choices.length > 1 && (
        <label className="voice-engine pool-pick">
          <span>Account preference</span>
          <select className="input" value={shown} disabled={saving} onChange={(e) => void pick(e.target.value)}>
            {choices.map((c) => (
              <option key={c.value} value={c.value} title={c.meaning}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {/* Not under a main portal of a release before w11736, where a project's setting is still its own. */}
      {(!settings?.hubPrefs || settings.hubPrefs.poolSet) && (
        <p className="dim small" data-testid="pool-all-projects">
          This is one setting for all projects: changing it here changes it in every project.
        </p>
      )}
      {saving && (
        <p className="dim small" role="status">
          Saving…
        </p>
      )}
      {change && (
        <p className="dim small" data-testid="pool-source">
          Set by {sourceText(change)}, {new Date(change.at).toLocaleString()}.
        </p>
      )}
      {choices.length > 1 && (
        <p className="dim small" data-testid="pool-rule">
          This decides which accounts your work may use; your model lists then choose among those. With “Use my own accounts
          first”, every account of yours is used until none has room for a model in the list. Only then does work go to shared
          accounts.
        </p>
      )}
      <PoolDifferences me={me} value={value} saving={saving} pick={pick} />
    </div>
  );
}

/**
 * w11685: where a project's Account pool setting is another than the main portal's, in plain words, with one click that makes
 * the project follow. On a project's page the main portal's value is the one it last sent (settings.hubPrefs); on the main
 * portal's page each project is asked. The server sets nothing when either value changed since it was shown.
 */
function PoolDifferences({ me, value, saving, pick }: { me: string; value: string; saving: boolean; pick: (to: string) => Promise<void> }) {
  const people = useStore((s) => s.app?.poolPeople);
  const accounts = useStore((s) => s.app?.poolAccounts);
  const settings = useStore((s) => s.app?.settings);
  const main = settings?.hubPrefs?.pool;
  const [projects, setProjects] = useState<ProjectPool[]>([]);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (main) return;
    let gone = false;
    api.poolProjects().then(
      (r) => !gone && setProjects(r.projects),
      () => !gone && setProjects([]),
    );
    return () => {
      gone = true;
    };
  }, [main, value, asked]);
  const label = (v: string) => poolChoice(v, people, accounts).label;
  const follow = async (ask: { project?: string; here: string; main: string }) => {
    setBusy(true);
    await attempt(api.followPool(ask));
    setBusy(false);
    setAsked((n) => n + 1);
  };
  const button = (ask: { project?: string; here: string; main: string }) => (
    <button type="button" className="btn small" disabled={busy} onClick={() => void follow(ask)}>
      Use “{label(ask.main)}” there too
    </button>
  );
  if (main) {
    const mine = keptPools(settings?.pool, main).find((k) => k.person.toLowerCase() === me.toLowerCase());
    if (!mine) return null;
    const one = !!settings?.hubPrefs?.poolSet;
    return (
      <div className="pool-differs" data-testid="pool-differs">
        <p className="dim">
          {one
            ? `This project still uses the setting you had here before, “${label(mine.here)}”. Your setting for all projects is “${label(mine.main)}”. Choose which one to use; until you do, this project keeps its own.`
            : `This project keeps its own setting, “${label(mine.here)}”. Your setting on the main portal is “${label(mine.main)}”.`}
        </p>
        {one && (
          <button type="button" className="btn small" disabled={saving || busy} onClick={() => void pick(mine.here)}>
            Use “{label(mine.here)}” in all projects
          </button>
        )}{' '}
        <button type="button" className="btn small" disabled={saving || busy} onClick={() => void follow({ here: mine.here, main: mine.main })}>
          Use “{label(mine.main)}” here too
        </button>
      </div>
    );
  }
  return projects.map((p) => (
    <div key={p.id} className="pool-differs" data-testid={`pool-differs-${p.id}`}>
      {p.error !== undefined ? (
        <p className="dim">
          {p.name}: its setting is not known now ({p.error}).
        </p>
      ) : (
        <>
          <p className="dim">
            {p.name} still uses the setting you had there before, “{label(p.here)}”. It takes this one when you choose it below, or at your next change.
          </p>
          {button({ project: p.id, here: p.here, main: p.main })}
        </>
      )}
    </div>
  ));
}

/** English Kokoro voices worth offering (the model has more). */
const KOKORO_VOICES: [string, string][] = [
  ['af_heart', 'Heart (US, female)'],
  ['af_bella', 'Bella (US, female)'],
  ['af_nicole', 'Nicole (US, female, soft)'],
  ['am_michael', 'Michael (US, male)'],
  ['am_fenrir', 'Fenrir (US, male)'],
  ['am_puck', 'Puck (US, male)'],
  ['bf_emma', 'Emma (UK, female)'],
  ['bm_george', 'George (UK, male)'],
  ['bm_fable', 'Fable (UK, male)'],
];

function VoiceSettings() {
  const prefs = useVoicePrefs();
  const s = useVoiceStatus();
  const [installing, setInstalling] = useState(false);
  const own = s?.local ?? s;
  const ownLine = !own
    ? 'Local Whisper: status unknown (the server did not answer).'
    : own.state === 'ready'
      ? `Local Whisper (${own.model}): loaded on the ${own.device === 'cuda' ? 'GPU' : 'CPU'}.`
      : own.state === 'idle'
        ? `Local Whisper (${own.model}): installed; the model loads when you start talking and unloads when idle.`
        : own.state === 'loading'
          ? `Local Whisper (${own.model}): loading the model.`
          : own.state === 'installing'
            ? 'Local Whisper: first-time setup is downloading (a few minutes). Until then the browser’s speech recognition is used.'
            : `Local Whisper: unavailable${own.detail ? ` (${own.detail})` : ''}.`;
  // A worker machine's GPU Whisper (w615, docs/voice.md): first choice when it is up; the portal's own is the fallback.
  const r = s?.remote;
  const remoteLine = !r
    ? undefined
    : s?.local
      ? `Whisper on ${r.machine}’s GPU (${r.model}): ${r.state === 'ready' ? `loaded${r.vramMiB ? `, ${(r.vramMiB / 1024).toFixed(1)} GB of VRAM` : ''}` : r.state === 'loading' ? 'loading the model' : 'loads when you start talking'}. It takes your clips first.`
      : `Whisper on ${r.machine}: ${r.vramShort ? 'waiting for free VRAM' : r.state}${r.detail ? ` (${r.detail})` : ''}. The portal’s own Whisper takes your clips meanwhile.`;
  const last = s?.last;
  const lastLine = last
    ? `Last clip (${new Date(last.at).toLocaleTimeString()}): ${last.engine === 'remote' ? `${last.machine}’s ${last.device === 'cuda' ? 'GPU' : 'CPU'}` : `the portal’s own ${last.device === 'cuda' ? 'GPU' : 'CPU'}`} (${last.model}), ${last.totalSeconds.toFixed(1)} s for ${last.audioSeconds.toFixed(1)} s of audio${last.fallback ? `. Fell back because ${last.fallback}` : ''}.`
    : undefined;
  const whisper = [remoteLine, s?.local ? `Fallback: ${ownLine}` : ownLine, lastLine].filter(Boolean).join(' ');
  return (
    <div className="field">
      <span>Voice input</span>
      <p className="small dim">
        The mic in every message box: click it, or hold it to talk and let go to send it to the box; {SHORTCUT_LABEL} does the same while typing (Esc
        discards). On a phone, tap to start and tap to stop. The text lands in the box for you to check; audio is not kept.
      </p>
      <label className="voice-engine">
        <span>Engine</span>
        <select className="input" value={prefs.engine} onChange={(e) => setVoicePrefs({ engine: e.target.value as VoiceEnginePref })}>
          <option value="auto">Automatic: local Whisper, else the browser</option>
          <option value="whisper">Local Whisper only (private, knows FF words)</option>
          <option value="browser" disabled={!browserSpeechSupported()}>
            Browser speech recognition{browserSpeechSupported() ? '' : ' (not in this browser)'}
          </option>
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.autoSend} onChange={(e) => setVoicePrefs({ autoSend: e.target.checked })} />
        <span>
          Send automatically after dictation <small className="dim">off: the text waits in the box until you press Send</small>
        </span>
      </label>
      <p className={`small ${s?.state === 'ready' || s?.state === 'idle' ? 'tone-green' : 'dim'}`} data-testid="voice-engines">
        {whisper}
      </p>
      <label className="check">
        <input type="checkbox" checked={prefs.dictationAutoStop} onChange={(e) => setVoicePrefs({ dictationAutoStop: e.target.checked })} />
        <span>
          Stop dictation by itself when I stop talking <small className="dim">after the pause below; holding the mic always waits for the release</small>
        </span>
      </label>
      <label className="voice-engine">
        <span>Pause that ends speech</span>
        <select className="input" value={prefs.silenceMs} onChange={(e) => setVoicePrefs({ silenceMs: Number(e.target.value) })}>
          {[1000, 1500, 1800, 2500, 3500].map((ms) => (
            <option key={ms} value={ms}>
              {(ms / 1000).toFixed(1)} s{ms === VOICE_PREF_DEFAULTS.silenceMs ? ' (default)' : ms < 1500 ? ' (quick)' : ms > 2000 ? ' (for long pauses)' : ''}
            </option>
          ))}
        </select>
      </label>

      <span className="voice-sub">Voice mode (hands-free)</span>
      <p className="small dim">
        The Voice button (the wave icon) next to the mic: it listens, sends what you said when you pause, reads the reply aloud and listens again. Say “stop” or tap
        the screen to end it. It keeps the screen on while it runs.
      </p>
      <label className="voice-engine">
        <span>Read replies with</span>
        <select className="input" value={prefs.ttsEngine} onChange={(e) => setVoicePrefs({ ttsEngine: e.target.value as TtsEnginePref })}>
          <option value="auto">Automatic: local Kokoro, else the browser’s voice</option>
          <option value="local">Local Kokoro only</option>
          <option value="browser">The browser’s voice</option>
        </select>
      </label>
      <div className="field-row">
        <label className="voice-engine">
          <span>Voice</span>
          <select className="input" value={prefs.ttsVoice} onChange={(e) => setVoicePrefs({ ttsVoice: e.target.value })}>
            <option value="">Default{s?.tts ? ` (${KOKORO_VOICES.find(([v]) => v === s.tts.voice)?.[1] ?? s.tts.voice})` : ''}</option>
            {KOKORO_VOICES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="voice-engine">
          <span>Speed</span>
          <select className="input" value={prefs.ttsSpeed} onChange={(e) => setVoicePrefs({ ttsSpeed: Number(e.target.value) })}>
            {[0.9, 1, 1.15, 1.3, 1.5].map((x) => (
              <option key={x} value={x}>
                {x === 1 ? 'Normal' : `${x}×`}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={prefs.bargeIn} onChange={(e) => setVoicePrefs({ bargeIn: e.target.checked })} />
        <span>
          Talking over a reply interrupts it <small className="dim">turn off if the phone’s speaker keeps cutting itself off</small>
        </span>
      </label>
      <p className={`small ${s?.tts.state === 'ready' || s?.tts.state === 'idle' ? 'tone-green' : 'dim'}`}>
        {!s
          ? ''
          : s.tts.state === 'ready'
            ? `Local Kokoro: loaded on the ${s.tts.device === 'cuda' ? 'GPU' : 'CPU'}.`
            : s.tts.state === 'idle'
              ? 'Local Kokoro: installed; loads when voice mode starts.'
              : s.tts.state === 'loading'
                ? 'Local Kokoro: loading.'
                : s.tts.state === 'installing'
                  ? 'Local Kokoro: installing. Until then the browser’s voice reads replies.'
                  : `Local Kokoro: unavailable${s.tts.detail ? ` (${s.tts.detail})` : ''}; the browser’s voice reads replies.`}
      </p>
      {s?.state === 'unavailable' && /setup failed|voice-setup/.test(s.detail ?? '') && (
        <button
          type="button"
          className="btn btn-outline btn-xs"
          disabled={installing}
          onClick={async () => {
            setInstalling(true);
            try {
              await api.voiceInstall();
              toast('Installing local Whisper in the background');
            } catch (e) {
              toastError(e);
            } finally {
              setInstalling(false);
              refreshVoiceStatus(0);
            }
          }}
        >
          Install local Whisper
        </button>
      )}
    </div>
  );
}
