import { Fragment, useEffect, useId, useRef, useState, type ClipboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { useConfirmation } from '../components/ConfirmationDialog';
import { MonitoringSettings } from '../components/compute/MonitoringSettings';
import { ComputeProviderMark } from '../components/compute/ComputeProviderMark';
import { Page, PageBody, PageBreadcrumb, PageTopbar } from '../components/layout/page';
import { SettingsBlock, SettingsCard, SettingsGroup, SettingsRow, SettingsSection } from '../components/layout/settings';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Check, Copy, Pencil, Plus, TriangleAlert } from '../components/ui/icons';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Spinner } from '../components/ui/spinner';
import { StatusPill, type StatusTone } from '../components/ui/status-dot';
import { Switch } from '../components/ui/switch';
import { toast } from '../components/ui/toast';
import { useCopyToClipboard } from '../hooks/useCopyToClipboard';
import { useAgo, useNow } from '../hooks/useNow';
import { useI18n } from '../i18n';
import { formatDate } from '../lib/format';
import type { AppView } from '../navigation';
import type { ComputeProviderId, ComputeProviderSnapshot, ComputeSnapshot, ProxmoxChange, ProxmoxDatacenter } from '../native/types';
import { readCommandError } from '../services/commandError';
import {
  activeSandboxes,
  allSandboxes,
  connectComputeProvider,
  disconnectComputeProvider,
  loadCompute,
  refreshCompute,
  useCompute,
} from '../services/compute';
import { configureProxmox } from '../services/proxmox';
import { monitoringKey, validDisplayName, validPool } from '../services/proxmoxSettings';
import { COMPUTE_PROVIDER_IDS, COMPUTE_PROVIDERS } from '../services/computeHint';

/**
 * The command an agent runs right after it creates a sandbox, so Arbor knows what started it. Spelled as `arbor
 * commands` lists it, the way the CLI's skill and docs/internals/compute.md write it too.
 */
export const linkCommand = (provider: ComputeProviderId) =>
  `arbor call link-compute-sandbox provider=${provider} sandboxId=${provider === 'proxmox' ? 'pve:<dc-id>:<vmid>' : '<sandbox id>'} machine=<machine name> session=<session id>`;

/**
 * The command for a key that can also read CPU and memory, where the provider won't give those to a key that can only
 * read; null where the read-only key is enough. Here rather than in the provider record, which every launch loads.
 */
export const LOAD_KEY_COMMANDS: Readonly<Record<ComputeProviderId, string | null>> = {
  // Boat answers its process list, the only place a sandbox's load is, only to a key that may `exec`.
  boat: 'boat api-key create arbor --actions sandbox.read,account.read,exec --ttl 365d',
  // Proxmox's read-only audit token already reads CPU and memory usage from cluster resources.
  proxmox: null,
};

/** The command that drops a link made with `linkCommand`; labels at the provider are the provider's to change. */
export const unlinkCommand = (provider: ComputeProviderId) =>
  `arbor call unlink-compute-sandbox provider=${provider} sandboxId=${provider === 'proxmox' ? 'pve:<dc-id>:<vmid>' : '<sandbox id>'}`;

/** The labels that link a sandbox where its provider lets them be set as it's created. Any provider, so not one's own. */
export const LINK_LABELS = 'arbor.machine=<machine name>  arbor.session=<session id>';

/** Connected providers come first, then unconnected ones, keeping registry order within each group. */
export function orderedProviderIds(snapshot: ComputeSnapshot | null): ComputeProviderId[] {
  const connected = new Set(snapshot?.providers.map((provider) => provider.id) ?? []);
  return [
    ...COMPUTE_PROVIDER_IDS.filter((id) => connected.has(id)),
    ...COMPUTE_PROVIDER_IDS.filter((id) => !connected.has(id)),
  ];
}

/** How many of the user's sandboxes running now are linked to a machine; null before anything is read. */
export function linkedCount(snapshot: ComputeSnapshot | null): number | null {
  if (!snapshot?.providers.length) return null;
  return activeSandboxes(allSandboxes(snapshot.providers)).filter((sandbox) => sandbox.mine && sandbox.machine !== null).length;
}

type InvalidField = 'host' | 'tokenId' | 'secret' | 'pool' | 'name' | 'label' | 'paste';
export type KeyOutcome =
  | { ok: true }
  | { ok: false; kind: 'refused' | 'unreachable' | 'failed'; message: string }
  | { ok: false; kind: 'invalid'; field: InvalidField };

/**
 * Hands a pasted key to the app, which checks it with a live read and keeps it only if it works. The key is taken out
 * of the field before anything else happens and lives only in this call, so it's never in React state, the saved
 * store, a log or a later render, and a failed key has to be pasted again rather than sitting in the field.
 */
export async function submitComputeKey(provider: ComputeProviderId, field: { value: string }): Promise<KeyOutcome> {
  const key = field.value.trim();
  field.value = '';
  if (!key) return { ok: false, kind: 'refused', message: '' };
  return connectWithKey(provider, key);
}

export type ProxmoxConnectionFields = {
  host: { value: string };
  tokenId: { value: string };
  secret: { value: string };
  pool: { value: string };
};

/** Splits a pasted `https://<host>:8006|<tokenId>=<secret>[|<pool>]` string into its parts, or null if not pipe-delimited. */
export function parseProxmoxPipeString(raw: string): { host: string; tokenId: string; secret: string; pool: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.includes('|')) return null;
  const parts = trimmed.split('|').map((part) => part.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  const host = parts[0] ?? '';
  const rawToken = (parts[1] ?? '').replace(/^PVEAPIToken=/, '');
  const eq = rawToken.indexOf('=');
  if (!host || eq <= 0) return null;
  const tokenId = rawToken.slice(0, eq).trim();
  const secret = rawToken.slice(eq + 1).trim();
  const pool = parts[2] ?? '';
  if (!tokenId || !secret) return null;
  return { host, tokenId, secret, pool };
}

function validHost(host: string) {
  if (!/^https:\/\/[^\s/]/.test(host) || /[^\x21-\x7e]|[|\\@?#]/.test(host)) return false;
  try {
    const url = new URL(host);
    return !!url.hostname && url.port !== '0' && ['/', '/api2/json', '/api2/json/'].includes(url.pathname);
  } catch {
    return false;
  }
}

const invalid = (field: InvalidField) => ({ ok: false, kind: 'invalid', field } as const);

/** Only the uncontrolled inputs and this call hold new credentials. Even a rejected paste
 * is cleared before any async work, and reusing a token sends only the new host. */
export async function submitProxmoxConnection(fields: ProxmoxConnectionFields, change?: ProxmoxChange): Promise<KeyOutcome> {
  const raw = fields.host.value.trim();
  const pasted = parseProxmoxPipeString(raw);
  const host = pasted?.host ?? raw;
  const tokenId = pasted?.tokenId ?? fields.tokenId.value.trim().replace(/^PVEAPIToken=/, '');
  const secret = pasted?.secret ?? fields.secret.value.trim();
  const pool = pasted?.pool ?? fields.pool.value.trim();
  fields.secret.value = '';
  if (raw.includes('|')) fields.host.value = '';
  if (tokenId.includes('=') || tokenId.includes('|')) fields.tokenId.value = '';
  if (!validHost(host)) return invalid('host');
  if (change?.kind === 'add' && !validDisplayName(change.name)) return invalid('name');
  if (change?.kind === 'alternate' && change.label !== null && !validDisplayName(change.label)) return invalid('label');
  let key = host.replace(/\/+$/, '');
  if (change?.kind === 'alternate' && change.reuseToken) {
    if (pasted) return invalid('paste');
  } else {
    if (!/^[\x21-\x7e]+$/.test(tokenId) || !/^[^@!=|]+@[^@!=|]+![^@!=|]+$/.test(tokenId)) return invalid('tokenId');
    if (!/^[\x21-\x7e]+$/.test(secret) || secret.includes('|')) return invalid('secret');
    if (pool && !validPool(pool)) return invalid('pool');
    key += `|${tokenId}=${secret}`;
    if (pool && pool !== 'sandboxes') key += `|${pool}`;
  }
  if (key.length > 1024) return invalid('paste');
  const outcome = await connectWithKey('proxmox', key, change);
  if (outcome.ok) {
    fields.host.value = '';
    fields.tokenId.value = '';
    fields.pool.value = '';
  }
  return outcome;
}

async function connectWithKey(provider: ComputeProviderId, key: string, change?: ProxmoxChange): Promise<KeyOutcome> {
  try {
    if (change) await configureProxmox(change, key);
    else await connectComputeProvider(provider, key);
    return { ok: true };
  } catch (error) {
    const failure = readCommandError(error);
    return { ok: false, kind: failure.kind === 'refused' || failure.kind === 'unreachable' ? failure.kind : 'failed', message: failure.message };
  }
}

/**
 * Settings › Compute: connect providers in separate cards (connected first), see that each is read, check now or
 * disconnect, and how to link sandboxes to the machine and session that started them. The only part of Compute shown
 * before a provider is connected. Only providers Arbor has built are listed.
 */
export function ComputeSettingsPage(_props: { onNavigate: (view: AppView) => void }) {
  const { t } = useI18n();
  const { snapshot } = useCompute();
  // Asks Rust once, whatever the saved hint says: a hint that was lost while a key is still saved would otherwise
  // offer Connect for a connected provider and keep its alerts quiet. Opening this page isn't launch, so the rule that
  // an install with nothing connected makes no Compute call at launch or idle still holds.
  useEffect(() => {
    void loadCompute();
  }, []);
  const linked = linkedCount(snapshot);
  const connectedIds = COMPUTE_PROVIDER_IDS.filter((id) => snapshot?.providers.some((provider) => provider.id === id));
  const orderedIds = orderedProviderIds(snapshot);
  const summary = connectedIds.length === 0
    ? t('compute.settings.providers.summaryNone')
    : t('compute.settings.providers.summary', { connected: connectedIds.length, total: COMPUTE_PROVIDER_IDS.length });
  const multipleConnected = connectedIds.length > 1;
  return (
    <Page>
      <PageTopbar>
        <PageBreadcrumb segments={[t('settings.title'), t('settings.nav.compute')]} />
      </PageTopbar>
      <PageBody gap="gap-6">
        <SettingsGroup
          settingId="compute.providers"
          title={t('compute.settings.providers.title')}
          description={t('compute.settings.providers.description')}
          summary={summary}
        >
          {orderedIds.map((id) => {
            const connected = snapshot?.providers.find((provider) => provider.id === id);
            if (connected && id === 'proxmox') return <ProxmoxCard key={id} provider={connected} />;
            return connected ? (
              <ConnectedProvider key={id} provider={connected} connectedCount={connectedIds.length} />
            ) : (
              <ConnectProvider key={id} provider={id} collapsible={connectedIds.length > 0} />
            );
          })}
        </SettingsGroup>
        <SettingsSection settingId="compute.linking" title={t('compute.settings.linking.title')}>
          <SettingsRow title={t('compute.settings.linking.tell')} description={t('compute.settings.linking.description')} />
          {/* The commands are no use before there's a provider to list sandboxes: until then, only what linking is for. */}
          {connectedIds.length ? (
            <>
              {connectedIds.map((id) => {
                const name = COMPUTE_PROVIDERS[id].name;
                return (
                  <Fragment key={id}>
                    <CommandRow
                      caption={multipleConnected
                        ? t('compute.settings.linking.commandFor', { provider: name })
                        : t('compute.settings.linking.command')}
                      command={linkCommand(id)}
                    />
                    <CommandRow
                      caption={multipleConnected
                        ? t('compute.settings.linking.unlinkFor', { provider: name })
                        : t('compute.settings.linking.unlink')}
                      command={unlinkCommand(id)}
                    />
                  </Fragment>
                );
              })}
              <CommandRow caption={t('compute.settings.linking.labels')} command={LINK_LABELS} />
            </>
          ) : null}
          {linked === null ? null : (
            <SettingsRow
              title={t('compute.settings.linking.count.title')}
              description={linked === 0
                ? t('compute.settings.linking.count.none')
                : t(linked === 1 ? 'compute.settings.linking.count.one' : 'compute.settings.linking.count.other', { count: linked })}
            />
          )}
        </SettingsSection>
      </PageBody>
    </Page>
  );
}

/** A provider's name with its own mark and kind badge, as a card header's title. */
function ProviderTitle({ provider }: { provider: ComputeProviderId }) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  return (
    <span className="inline-flex items-center gap-2">
      <ComputeProviderMark provider={provider} />
      <span>{info.name}</span>
      <Badge variant="muted" size="sm">{t(`compute.settings.provider.kind.${info.kind}`)}</Badge>
    </span>
  );
}

/** A provider with no key yet, in its own card. Collapses behind Set up once another provider is connected. */
function ConnectProvider({ provider, collapsible }: { provider: ComputeProviderId; collapsible: boolean }) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  const loadKeyCommand = LOAD_KEY_COMMANDS[provider];
  const [expanded, setExpanded] = useState(false);
  const open = !collapsible || expanded;
  return (
    <SettingsCard data-provider={provider}>
      <SettingsRow
        title={<ProviderTitle provider={provider} />}
        description={t(`compute.settings.provider.about.${provider}`)}
        control={(
          <span className="flex items-center gap-2">
            <StatusPill tone="muted">{t('compute.settings.status.notConnected')}</StatusPill>
            {collapsible ? (
              <Button
                variant={expanded ? 'ghost' : 'outline'}
                size="sm"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? t('common.cancel') : t('compute.settings.setUp')}
              </Button>
            ) : null}
          </span>
        )}
      />
      {open ? (
        <>
          <CommandRow
            caption={t(loadKeyCommand === null ? 'compute.settings.key.makeReadOnlyAll' : 'compute.settings.key.makeReadOnly', { provider: info.name })}
            command={info.readOnlyKeyCommand}
          />
          {loadKeyCommand === null ? null : (
            <CommandRow caption={t('compute.settings.key.makeLoad', { provider: info.name })} command={loadKeyCommand} />
          )}
          {provider === 'proxmox' ? (
            <ProxmoxConnectionForm
              title={t('compute.settings.proxmox.title')}
              description={t('compute.settings.proxmox.hint')}
              done={t('compute.settings.connectedToast', { provider: info.name })}
              submit={t('compute.settings.connect')}
            />
          ) : (
            <KeyField
              provider={provider}
              title={t('compute.settings.key.title')}
              description={t('compute.settings.key.paste')}
              done={t('compute.settings.connectedToast', { provider: info.name })}
              submit={t('compute.settings.connect')}
            />
          )}
        </>
      ) : null}
    </SettingsCard>
  );
}

/** True when the provider won't give a running sandbox's load to the saved key, which only another key changes. */
export const loadHeldBack = (provider: ComputeProviderSnapshot): boolean =>
  provider.sandboxes.some((sandbox) => sandbox.state === 'running' && sandbox.load.kind === 'keyCantRead');

/**
 * The single-key field (Boat). Uncontrolled on purpose: what's typed stays in the input element until Connect, which
 * empties it, so React never holds the key; only whether there's anything in it.
 */
function KeyField({
  provider,
  title,
  description,
  done,
  submit,
  settingId,
  onCancel,
}: {
  provider: ComputeProviderId;
  title: string;
  description: string;
  done: string;
  /** What the button says: Connect for a first key, Replace for one that takes a saved key's place. */
  submit: string;
  settingId?: string;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS[provider];
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Exclude<KeyOutcome, { ok: true }> | null>(null);
  const connect = async () => {
    const field = input.current;
    if (!field || busy || !field.value.trim()) return;
    setBusy(true);
    setProblem(null);
    const outcome = await submitComputeKey(provider, field);
    setFilled(false);
    setBusy(false);
    if (outcome.ok) toast({ title: done, kind: 'success' });
    else setProblem(outcome);
  };
  const problemText = outcomeProblemText(problem, info.name, t);
  return (
    <SettingsRow
      settingId={settingId}
      title={title}
      description={description}
      status={problemText ? <span className="text-error-foreground">{problemText}</span> : null}
      control={(
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <Input
            ref={input}
            wrapperClassName="w-64"
            font="mono"
            className="text-sm"
            type="password"
            autoComplete="off"
            spellCheck={false}
            defaultValue=""
            placeholder={info.keyPlaceholder}
            aria-label={t('compute.settings.key.label', { provider: info.name })}
            aria-invalid={problem ? true : undefined}
            disabled={busy}
            onChange={(event) => setFilled(event.currentTarget.value.trim() !== '')}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && onCancel) onCancel();
            }}
          />
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>{t('common.cancel')}</Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            disabled={!filled}
            disabledReason={busy ? t('compute.settings.connecting') : undefined}
          >
            {busy ? <Spinner /> : null}
            {submit}
          </Button>
        </form>
      )}
    />
  );
}

type EndpointChange = Extract<ProxmoxChange, { kind: 'alternate' | 'replace' }>;

export function ProxmoxConnectionForm({
  change, title, description, done, submit, settingId, onCancel,
}: {
  change?: EndpointChange;
  title: string;
  description: string;
  done: string;
  submit: string;
  settingId?: string;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const info = COMPUTE_PROVIDERS.proxmox;
  const prefix = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const poolRef = useRef<HTMLInputElement>(null);
  const tokenIdRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const alternate = change?.kind === 'alternate';
  const [reuse, setReuse] = useState(alternate && change.reuseToken);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Exclude<KeyOutcome, { ok: true }> | null>(null);
  const problemText = outcomeProblemText(problem, info.name, t);

  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    setProblem(null);
    const text = event.clipboardData.getData('text');
    if (!text.includes('|')) return;
    event.preventDefault();
    const parsed = parseProxmoxPipeString(text);
    if (!parsed) {
      setProblem(invalid('paste'));
      return;
    }
    // Mount the masked input synchronously so the clipboard never needs a state update.
    if (reuse) flushSync(() => setReuse(false));
    if (hostRef.current) hostRef.current.value = parsed.host;
    if (tokenIdRef.current) tokenIdRef.current.value = parsed.tokenId;
    if (secretRef.current) secretRef.current.value = parsed.secret;
    if (poolRef.current) poolRef.current.value = parsed.pool;
  };

  const connect = async () => {
    const host = hostRef.current;
    if (!host || busy) return;
    const name = nameRef.current?.value.trim();
    const action: ProxmoxChange = alternate ? { ...change, label: name || null, reuseToken: reuse }
      : change ?? { kind: 'add', name: name || info.name };
    setBusy(true);
    setProblem(null);
    const outcome = await submitProxmoxConnection({
      host, tokenId: tokenIdRef.current ?? { value: '' }, secret: secretRef.current ?? { value: '' },
      pool: poolRef.current ?? { value: '' },
    }, action);
    setBusy(false);
    if (outcome.ok) {
      toast({ title: done, kind: 'success' });
      onCancel?.();
    } else setProblem(outcome);
  };

  const field = (name: InvalidField) => ({
    id: `${prefix}-${name}`, disabled: busy, autoComplete: 'off', spellCheck: false,
    'aria-invalid': problem?.kind === 'invalid' && problem.field === name ? true : undefined,
    'aria-describedby': problemText ? `${prefix}-problem` : undefined,
  });
  return (
    <SettingsBlock settingId={settingId} className="bg-muted/30">
      <form className="space-y-3" noValidate onSubmit={(event) => {
        event.preventDefault();
        void connect();
      }} onChange={() => setProblem(null)} onPasteCapture={() => setProblem(null)}
        onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onCancel?.(); }}>
        <div className="space-y-1">
          <h3 className="text-sm font-medium tracking-title">{title}</h3>
          <p className="max-w-2xl text-xs leading-[1.45] text-muted-foreground">{description}</p>
        </div>
        {alternate && (
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={reuse} disabled={busy} onCheckedChange={(checked) => {
              setProblem(null);
              setReuse(checked);
            }} />
            {t('compute.dc.reuse')}
          </label>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={field('host').id}>{t('compute.settings.proxmox.host')}</Label>
            <Input {...field('host')} ref={hostRef} font="mono" type="url" placeholder={t('compute.settings.proxmox.hostPlaceholder')} onPaste={paste} />
          </div>
          {(!change || alternate) && (
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor={field(alternate ? 'label' : 'name').id}>{t(alternate ? 'compute.dc.label' : 'compute.dc.displayName')}</Label>
              <Input {...field(alternate ? 'label' : 'name')} ref={nameRef} maxLength={64}
                placeholder={alternate ? t('compute.dc.labelExample') : info.name} />
            </div>
          )}
          {change?.kind === 'replace' && (
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor={field('pool').id}>{t('compute.settings.proxmox.pool')}</Label>
              <Input {...field('pool')} ref={poolRef} placeholder={t('compute.settings.proxmox.poolPlaceholder')} />
            </div>
          )}
        </div>
        {!reuse && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={field('tokenId').id}>{t('compute.settings.proxmox.tokenId')}</Label>
                <Input {...field('tokenId')} ref={tokenIdRef} font="mono" placeholder={t('compute.settings.proxmox.tokenIdPlaceholder')} onPaste={paste} />
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={field('secret').id}>{t('compute.settings.proxmox.tokenSecret')}</Label>
                <Input {...field('secret')} ref={secretRef} type="password" font="mono" onPaste={paste}
                  placeholder={t('compute.settings.proxmox.tokenSecretPlaceholder')} aria-label={t('compute.settings.proxmox.tokenSecretLabel')} />
              </div>
            </div>
            {change?.kind !== 'replace' && (
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={field('pool').id}>{t('compute.settings.proxmox.pool')}</Label>
                <Input {...field('pool')} ref={poolRef} wrapperClassName="w-44" size="sm" placeholder={t('compute.settings.proxmox.poolPlaceholder')} />
                <span className="text-xs text-muted-foreground">{t('compute.settings.proxmox.poolOptional')}</span>
              </div>
            )}
            {(change || onCancel) && (
              <CommandRow caption={t('compute.settings.proxmox.makeToken')} command={info.readOnlyKeyCommand} />
            )}
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {problemText && <span role="alert" id={`${prefix}-problem`} className="text-xs text-error-foreground">{problemText}</span>}
          <div className="ms-auto flex items-center gap-2">
            {onCancel && <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>{t('common.cancel')}</Button>}
            <Button type="submit" size="sm" disabledReason={busy ? t('compute.settings.connecting') : undefined}>
              {busy && <Spinner />}{submit}
            </Button>
          </div>
        </div>
      </form>
    </SettingsBlock>
  );
}

function outcomeProblemText(
  problem: Exclude<KeyOutcome, { ok: true }> | null,
  providerName: string,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (problem === null) return null;
  if (problem.kind === 'invalid') return t(`compute.settings.proxmox.invalid.${problem.field}`);
  if (problem.kind === 'refused') return t('compute.settings.connectRefused', { provider: providerName });
  if (problem.kind === 'unreachable') return t('compute.settings.connectUnreachable', { provider: providerName });
  return t('compute.settings.connectFailed', { provider: providerName, error: problem.message });
}

/** The provider card's status pill: Connected, Key refused, Not answering, or Slowed down. */
function ProviderStatusPill({ provider }: { provider: Pick<ComputeProviderSnapshot, 'status'> }) {
  const { t } = useI18n();
  const [tone, label]: [StatusTone, string] = provider.status === 'refused'
    ? ['error', t('compute.settings.status.refused')]
    : provider.status === 'unreachable'
      ? ['warning', t('compute.settings.status.notAnswering')]
      : provider.status === 'rateLimited'
        ? ['warning', t('compute.settings.status.rateLimited')]
        : ['success', t('compute.settings.status.connected')];
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

/** What the status line says underneath the provider name: when it was last read, or why it isn't. */
function StatusLine({ provider }: { provider: ComputeProviderSnapshot }) {
  const { t } = useI18n();
  const ago = useAgo(provider.checkedAtMs);
  if (provider.status === 'refused') {
    return <span className="text-error-foreground">{ago ? t('compute.settings.refusedAgo', { ago }) : t('compute.settings.notReadYet')}</span>;
  }
  if (provider.status === 'unreachable') {
    return <span className="text-warning-foreground">{ago ? t('compute.settings.refusedAgo', { ago }) : t('compute.settings.notReadYet')}</span>;
  }
  if (provider.status === 'rateLimited') {
    return <span className="text-warning-foreground">{t('compute.settings.connectedRateLimited')}</span>;
  }
  return <>{ago ? t('compute.settings.readAgo', { ago }) : t('compute.settings.notReadYet')}</>;
}

/** When the key expires, if the provider says; "Expired" once that's passed. */
function KeyExpiry({ atMs }: { atMs: number }) {
  const { t } = useI18n();
  const expired = useNow((nowMs) => nowMs >= atMs);
  const when = formatDate(atMs);
  return expired
    ? <span className="text-error-foreground">{t('compute.settings.key.expired', { when })}</span>
    : <span className="text-muted-foreground">{t('compute.settings.key.expires', { when })}</span>;
}

function ConnectedProvider({ provider, connectedCount }: { provider: ComputeProviderSnapshot; connectedCount: number }) {
  const { t } = useI18n();
  const { askConfirmation } = useConfirmation();
  const info = COMPUTE_PROVIDERS[provider.id];
  const loadKeyCommand = LOAD_KEY_COMMANDS[provider.id];
  const refused = provider.status === 'refused';
  const lastProvider = connectedCount <= 1;
  const [replacing, setReplacing] = useState(false);
  const [checking, setChecking] = useState(false);
  const disconnect = async () => {
    // The key is gone for good once this goes through, so it's asked first rather than offered as Undo.
    const confirmed = await askConfirmation({
      title: t('compute.settings.disconnect.confirmTitle', { provider: info.name }),
      message: t(lastProvider ? 'compute.settings.disconnect.confirmBody' : 'compute.settings.disconnect.confirmBodyOther', { provider: info.name }),
      confirmText: t('compute.settings.disconnect.button'),
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      await disconnectComputeProvider(provider.id);
      toast({ title: t('compute.settings.disconnected', { provider: info.name }), kind: 'success' });
    } catch (error) {
      toast({ title: readCommandError(error).message, kind: 'error' });
    }
  };
  const check = async () => {
    setChecking(true);
    try {
      await refreshCompute();
      toast({ title: t('compute.checked', { provider: info.name }), kind: 'success' });
    } catch (error) {
      toast({ title: readCommandError(error).message, kind: 'error' });
    } finally {
      setChecking(false);
    }
  };
  const credentialTitle = t('compute.settings.key.title');
  return (
    <SettingsCard data-provider={provider.id}>
      <SettingsRow
        title={<ProviderTitle provider={provider.id} />}
        description={<StatusLine provider={provider} />}
        status={provider.keyAccess === 'canWrite' ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <TriangleAlert className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
            {t('compute.canWriteKey', { provider: info.name })}
          </span>
        ) : null}
        control={(
          <span className="flex flex-wrap items-center justify-end gap-2">
            {provider.keyAccess === 'readOnly' ? (
              <Badge variant="success"><Check />{t('compute.readOnlyKey')}</Badge>
            ) : null}
            <ProviderStatusPill provider={provider} />
          </span>
        )}
      />
      {/* A refused key can only be fixed with a new one, so the field is open from the start. */}
      {replacing || refused ? (
          <KeyField
            provider={provider.id}
            title={credentialTitle}
            settingId="compute.key"
            description={refused ? t('compute.settings.key.refused', { provider: info.name }) : t('compute.settings.key.pasteNew', { provider: info.name })}
            done={t('compute.settings.key.replaced', { provider: info.name })}
            submit={t('compute.settings.key.replace')}
            onCancel={refused ? undefined : () => setReplacing(false)}
          />
      ) : (
        <SettingsRow
          settingId="compute.key"
          title={credentialTitle}
          description={t('compute.settings.key.saved')}
          status={provider.keyExpiresAtMs === null ? null : <KeyExpiry atMs={provider.keyExpiresAtMs} />}
          control={<Button variant="outline" size="sm" onClick={() => setReplacing(true)}>{t('compute.settings.key.replace')}</Button>}
        />
      )}
      {loadKeyCommand !== null && loadHeldBack(provider) ? (
        <CommandRow caption={t('compute.settings.key.loadHeldBack', { provider: info.name })} command={loadKeyCommand} />
      ) : null}
      <SettingsRow
        settingId="compute.check"
        title={t('compute.settings.check.title')}
        description={t(provider.capabilities.cost ? 'compute.settings.check.description' : 'compute.settings.check.descriptionNoCost')}
        control={(
          <Button
            variant="outline"
            size="sm"
            onClick={() => void check()}
            // A check with a key the provider turned down can only be turned down again.
            disabledReason={refused ? t('compute.settings.check.needsKey') : checking ? t('compute.settings.check.busy') : undefined}
          >
            {checking ? <Spinner /> : null}
            {t('compute.checkNow')}
          </Button>
        )}
      />
      <SettingsRow
        settingId="compute.disconnect"
        title={t('compute.settings.disconnect.title')}
        description={t(lastProvider ? 'compute.settings.disconnect.description' : 'compute.settings.disconnect.descriptionOther', { provider: info.name })}
        control={<Button variant="outline" size="sm" onClick={() => void disconnect()}>{t('compute.settings.disconnect.button')}</Button>}
      />
    </SettingsCard>
  );
}

/**
 * A command to copy, in the code block the rest of the app uses: it scrolls sideways rather than wrap, so a command is
 * never broken in the middle of a word or an `=`.
 */
function CommandRow({ caption, command }: { caption: string; command: string }) {
  const { t } = useI18n();
  const { copy } = useCopyToClipboard();
  return (
    <SettingsRow
      title={caption}
      control={<Button variant="outline" size="sm" onClick={() => void copy(command, { label: t('compute.settings.copied') })}><Copy />{t('compute.settings.copy')}</Button>}
    >
      <pre className="overflow-x-auto rounded-md border border-border/60 bg-muted/60 px-3 py-2 font-mono text-xs leading-5 text-foreground dark:bg-input/16">{command}</pre>
    </SettingsRow>
  );
}

function ProxmoxCard({ provider }: { provider: ComputeProviderSnapshot }) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  return (
    <SettingsCard data-provider="proxmox">
      <SettingsRow
        settingId="compute.datacenters"
        title={<ProviderTitle provider="proxmox" />}
        description={t('compute.settings.check.descriptionNoCost')}
        control={
          <Button size="sm" variant="outline" onClick={() => setAdding(!adding)}>
            {!adding && <Plus />}{t(adding ? 'common.cancel' : 'compute.dc.add')}
          </Button>
        }
      />
      {adding && (
        <ProxmoxConnectionForm
          title={t('compute.dc.add')}
          description={t('compute.settings.proxmox.hint')}
          submit={t('compute.settings.connect')}
          done={t('compute.dc.saved')}
          onCancel={() => setAdding(false)}
        />
      )}
      {provider.datacenters.map((dc) => (
        <DatacenterSettings key={dc.dcId} dc={dc} only={provider.datacenters.length === 1} />
      ))}
    </SettingsCard>
  );
}

function DatacenterSettings({ dc, only }: { dc: ProxmoxDatacenter; only: boolean }) {
  const { t } = useI18n();
  const { askConfirmation } = useConfirmation();
  const { dcId, endpointIds, activeEndpoint, monitoring, inventory } = dc;
  const { copy } = useCopyToClipboard();
  const name = dc.name === COMPUTE_PROVIDERS.proxmox.name && inventory?.name ? inventory.name : dc.name;
  const nodes = inventory?.nodes.length;
  const [form, setForm] = useState<EndpointChange>();
  const [renaming, setRenaming] = useState(false);
  const endpointTitle = (id: string) => {
    const index = endpointIds.indexOf(id);
    return dc.endpointLabels[id] ?? (index === 0 ? t('compute.dc.primary') : t('compute.dc.endpoint', { number: index + 1 }));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const update = async (change: Extract<ProxmoxChange, { kind: 'disconnect' | 'check' | 'rename' }>) => {
    if (
      change.kind === 'disconnect' &&
      !(await askConfirmation({
        title: change.endpointId ? t('compute.dc.removeTitle', { endpoint: endpointTitle(change.endpointId) })
          : t('compute.settings.disconnect.confirmTitle', { provider: name }),
        message: t(change.endpointId ? 'compute.dc.forgetEndpoint' : 'compute.dc.forget'),
        confirmText: t(change.endpointId ? 'compute.dc.remove' : 'compute.settings.disconnect.button'),
        variant: 'danger',
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      await configureProxmox(change);
      toast({ title: change.kind === 'check' ? t('compute.checked', { provider: name }) : t('compute.dc.saved'), kind: 'success' });
      if (change.kind === 'rename') setRenaming(false);
      else setForm(undefined);
    } catch (failure) {
      const problem = readCommandError(failure);
      setError(
        problem.kind === 'refused'
          ? t('compute.settings.proxmox.refused')
          : problem.kind === 'unreachable'
            ? t('compute.settings.connectUnreachable', { provider: name })
            : problem.message,
      );
    } finally {
      setBusy(false);
    }
  };
  const openForm = (next: EndpointChange) => {
    setError(undefined);
    setForm(next);
  };
  return (
    <section className="divide-y divide-border/50">
      <SettingsBlock className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-muted/50">
        {renaming ? (
          <form className="flex flex-wrap items-center gap-1.5" onSubmit={(event) => {
            event.preventDefault();
            const next = String(new FormData(event.currentTarget).get('name')).trim();
            if (!validDisplayName(next)) setError(t('compute.settings.proxmox.invalid.name'));
            else if (!busy) void update({ kind: 'rename', dcId, name: next });
          }} onKeyDown={(e) => {
            if (e.key === 'Escape') { setRenaming(false); setError(undefined); }
          }}>
            <Input name="name" aria-label={t('compute.dc.displayName')} autoFocus size="sm" wrapperClassName="w-48"
              defaultValue={name} maxLength={64} disabled={busy} onChange={() => setError(undefined)} />
            <Button size="sm" variant="outline" type="submit" disabled={busy}>{t('common.save')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setRenaming(false); setError(undefined); }}>{t('common.cancel')}</Button>
          </form>
        ) : (
          <div className="flex min-w-0 items-center gap-1">
            <h3 className="truncate font-semibold tracking-title">{name}</h3>
            <Button size="icon-xs" variant="ghost-muted" disabled={busy} title={t('compute.dc.rename')}
              aria-label={t('compute.dc.rename')} onClick={() => { setRenaming(true); setError(undefined); }}><Pencil /></Button>
          </div>
        )}
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <ProviderStatusPill provider={dc} />
          <span>· {nodes
            ? t(nodes === 1 ? 'compute.dc.nodeCount.one' : 'compute.dc.nodeCount.other', { count: nodes })
            : t(endpointIds.length === 1 ? 'compute.dc.endpointCount.one' : 'compute.dc.endpointCount.other', { count: endpointIds.length })}</span>
        </div>
        <Button size="xs" variant="ghost-muted" className="ms-auto font-mono" title={t('compute.dc.copyHint')}
          onClick={() => void copy(dcId, { label: t('compute.dc.copied') })}>
          {t('compute.dc.shortId', { id: dcId.length > 6 ? `${dcId.slice(0, 6)}…` : dcId })}<Copy />
        </Button>
      </SettingsBlock>
      {(dc.conflict || dc.status === 'refused' || !dc.identityConfirmed || error) && (
        <SettingsBlock>
          <p role="alert" className="text-xs text-error-foreground">
            {error ?? t(dc.conflict ? 'compute.dc.conflict' : dc.status === 'refused' ? 'compute.settings.proxmox.refused' : 'compute.dc.unconfirmed')}
          </p>
        </SettingsBlock>
      )}
      <SettingsRow settingId="compute.endpoints" title={t('compute.dc.connections')} description={t('compute.dc.connectionsHint')}
        wideControl control={
          <Button size="sm" variant="outline" disabled={busy || !!form}
            disabledReason={!dc.identityConfirmed ? t('compute.dc.unconfirmed') : endpointIds.length >= 8 ? t('compute.dc.limit') : undefined}
            onClick={() => openForm({ kind: 'alternate', dcId, label: null, reuseToken: true })}>
            <Plus />{t('compute.dc.alternate')}
          </Button>
        }>
        <SettingsBlock settingId="compute.check" className="divide-y divide-border/50 p-0">
          {endpointIds.map((endpointId) => {
            const active = endpointId === activeEndpoint;
            const label = endpointTitle(endpointId);
            return (
              <div key={endpointId} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2 text-sm">
                  <span className="truncate">{label}</span>
                  <Badge variant={active ? 'success' : 'muted'}>{t(active ? 'compute.dc.active' : 'compute.dc.standby')}</Badge>
                </div>
                <div className="flex items-center gap-1">
                  <Button size="xs" variant="outline" disabled={busy || !!form}
                    onClick={() => void update({ kind: 'check', dcId, endpointId })}>{t('compute.dc.check')}</Button>
                  <Button size="xs" variant="ghost" disabled={busy || !!form}
                    onClick={() => openForm({ kind: 'replace', dcId, endpointId })}>{t('compute.dc.replace')}</Button>
                  {endpointIds.length > 1 && (
                    <Button size="xs" variant="ghost-muted" disabled={busy || !!form}
                      onClick={() => void update({ kind: 'disconnect', dcId, endpointId })}>{t('compute.dc.remove')}</Button>
                  )}
                </div>
              </div>
            );
          })}
        </SettingsBlock>
      </SettingsRow>
      {form && (
        <ProxmoxConnectionForm
          change={form}
          settingId="compute.key"
          title={form.kind === 'replace' ? t('compute.dc.replaceTitle', { endpoint: endpointTitle(form.endpointId) }) : t('compute.dc.alternate')}
          description={t(form.kind === 'replace' ? 'compute.settings.proxmox.replaceHint' : 'compute.dc.trustedHost')}
          submit={t('compute.settings.connect')}
          done={t('compute.dc.saved')}
          onCancel={() => setForm(undefined)}
        />
      )}
      <MonitoringSettings key={monitoringKey(monitoring)} dcId={dcId} policy={monitoring} inventory={inventory} />
      <SettingsRow
        settingId="compute.disconnect"
        title={t('compute.settings.disconnect.confirmTitle', { provider: name })}
        description={only ? t('compute.settings.disconnect.descriptionOther', { provider: COMPUTE_PROVIDERS.proxmox.name }) : t('compute.dc.forget')}
        control={<Button size="sm" variant="destructive-outline" disabled={busy || !!form}
          onClick={() => void update({ kind: 'disconnect', dcId, endpointId: null })}>{t('compute.settings.disconnect.button')}</Button>}
      />
    </section>
  );
}
