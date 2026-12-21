import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, patch, post, qs, type CustomModel, type RemoteModel } from '../api';
import { useDebounced, useProviders } from '../hooks';
import { Empty, Icon, Spinner, useToast } from '../components/ui';

const CAPABILITY_LABEL: Record<string, string> = {
  txt2img: 'text → image', img2img: 'image → image', edit: 'edit / references', animate: 'animate', removeBg: 'background removal', train: 'training',
};

function priceText(m: CustomModel): string {
  if (!m.price) return 'price unknown — you set a maximum before each run';
  return `$${m.price.usd} per ${m.price.unit}${m.price.currency !== 'USD' ? ` (${m.price.currency})` : ''}`;
}

/** Add any model of a provider's catalog (fal.ai endpoints…) by searching it or pasting its id. */
export function ModelsPage() {
  const providers = useProviders();
  const searchable = (providers.data?.items ?? []).filter((p) => p.supportsAddingModels);
  const [provider, setProvider] = useState('');
  useEffect(() => { if (!provider && searchable[0]) setProvider(searchable[0].id); }, [provider, searchable]);
  const current = searchable.find((p) => p.id === provider);

  return (
    <>
      <div className="topbar"><div className="crumbs"><strong>Models</strong></div></div>
      <div className="page">
        <div className="page-head">
          <div><h1>Models<span style={{ color: 'var(--accent)' }}>.</span></h1><p>Add any model of your provider’s catalog by its id. Sprixy reads its schema and maps its parameters.</p></div>
          {searchable.length > 1 && (
            <select className="select" value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Provider">
              {searchable.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
        </div>
        {providers.isLoading && <Spinner />}
        {!providers.isLoading && !current && <Empty title="No provider lets Sprixy browse its models">Add a key for a provider such as fal.ai in Settings.</Empty>}
        {current && (
          <>
            {!current.configured && <div className="notice warn small">No {current.name} key yet: {current.id === 'fal' ? 'you can browse and add models, but not run them' : 'add one to browse and add its models'}. <Link to="/settings">Add a key →</Link></div>}
            <AddedModels provider={current.id} />
            <SearchCatalog provider={current.id} providerName={current.name} example={current.modelIdExample} />
          </>
        )}
      </div>
    </>
  );
}

function useCustomModels(provider: string) {
  return useQuery({ queryKey: ['custom-models', provider], queryFn: () => get<{ items: CustomModel[] }>(`/api/v1/models/custom${qs({ provider })}`) });
}

function useRefreshModels() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['custom-models'] });
    void qc.invalidateQueries({ queryKey: ['models'] });
    void qc.invalidateQueries({ queryKey: ['catalog-search'] });
  };
}

function SearchCatalog({ provider, providerName, example }: { provider: string; providerName: string; example: string | null }) {
  const toast = useToast();
  const refresh = useRefreshModels();
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [manual, setManual] = useState('');
  const dq = useDebounced(q, 400);
  const results = useQuery({
    queryKey: ['catalog-search', provider, dq, category],
    queryFn: () => get<{ items: RemoteModel[]; nextCursor: string | null }>(`/api/v1/providers/${provider}/models/search${qs({ q: dq, category })}`),
    staleTime: 60_000,
  });
  const add = useMutation({
    mutationFn: (endpoint: string) => post<CustomModel>('/api/v1/models/custom', { provider, endpoint }),
    onSuccess: (m) => {
      toast(m.status === 'ready' ? 'success' : 'info', m.status === 'ready' ? `${m.name} added: ${m.capabilities.map((c) => CAPABILITY_LABEL[c] ?? c).join(', ')}` : `${m.name} added — confirm its settings above`);
      setManual('');
      refresh();
    },
    onError: (e) => toast('error', (e as Error).message),
  });
  return (
    <div className="panel">
      <div className="panel-head"><h2>{providerName} catalog</h2><span className="small muted">Searching is free; nothing runs until you generate.</span></div>
      <div className="panel-body">
        <div className="row wrap">
          <input className="input grow" placeholder="Search: pixel art, edit, image to video…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="select" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
            <option value="">All categories</option>
            <option value="text-to-image">Text to image</option>
            <option value="image-to-image">Image to image</option>
            <option value="image-to-video">Image to video</option>
          </select>
        </div>
        <div className="row">
          <input className="input mono grow" placeholder={`…or paste a model id${example ? `, e.g. ${example}` : ''}`} value={manual} onChange={(e) => setManual(e.target.value)} />
          <button className="btn primary" disabled={manual.trim().length < 3 || add.isPending} onClick={() => add.mutate(manual.trim())}><Icon name="plus" size={14} /> Add</button>
        </div>
        {results.isLoading && <Spinner />}
        {results.error && <div className="notice error small">{(results.error as Error).message}</div>}
        {results.data && results.data.items.length === 0 && <span className="small muted">No model matches.</span>}
        <div className="col" style={{ gap: 6 }}>
          {results.data?.items.map((m) => (
            <div key={m.endpoint} className="step-item" style={{ alignItems: 'center', gap: 10 }}>
              {m.thumbnailUrl ? <img src={m.thumbnailUrl} alt="" width={40} height={40} style={{ objectFit: 'cover', borderRadius: 6 }} loading="lazy" referrerPolicy="no-referrer" /> : <span style={{ width: 40 }} />}
              <div className="col grow" style={{ gap: 2, minWidth: 0 }}>
                <strong className="small">{m.name}</strong>
                <span className="small mono muted">{m.endpoint}{m.category ? ` · ${m.category}` : ''}</span>
                {m.description && <span className="small muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.description}</span>}
              </div>
              {m.added ? <span className="chip green">added</span> : <button className="btn sm" disabled={add.isPending} onClick={() => add.mutate(m.endpoint)}>Add</button>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AddedModels({ provider }: { provider: string }) {
  const list = useCustomModels(provider);
  if (!list.data?.items.length) return null;
  return (
    <div className="panel">
      <div className="panel-head"><h2>Added models</h2><span className="small muted">They appear in every model picker and in the MCP tool sprixy_list_models.</span></div>
      <div className="panel-body">
        {list.data.items.map((m) => <AddedModel key={m.id} m={m} />)}
      </div>
    </div>
  );
}

function AddedModel({ m }: { m: CustomModel }) {
  const toast = useToast();
  const refresh = useRefreshModels();
  const [picks, setPicks] = useState<Record<string, string>>({});
  const update = useMutation({
    mutationFn: (body: Record<string, unknown>) => patch<CustomModel>(`/api/v1/models/custom/${m.id}`, body),
    onSuccess: (r) => { toast('success', r.status === 'ready' ? `${r.name} is ready` : 'Saved'); refresh(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const remove = useMutation({ mutationFn: () => del(`/api/v1/models/custom/${m.id}`), onSuccess: refresh });
  const choicesReady = m.choices.every((c) => picks[c.key]);
  return (
    <div className="step-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8, padding: 12 }}>
      <div className="row between" style={{ width: '100%' }}>
        <div className="row wrap">
          <strong>{m.name}</strong>
          <span className={`chip ${m.status === 'ready' ? 'green' : 'accent'}`}>{m.status === 'ready' ? 'ready' : 'needs confirmation'}</span>
          {m.capabilities.map((c) => <span key={c} className="chip">{CAPABILITY_LABEL[c] ?? c}</span>)}
        </div>
        <div className="row">
          <button className="btn ghost sm" disabled={update.isPending} onClick={() => update.mutate({ refresh: true })} title="Read the schema and price again from the provider"><Icon name="refresh" size={13} /> Refresh</button>
          <button className="btn ghost sm danger icon" onClick={() => confirm(`Remove ${m.name}?`) && remove.mutate()} aria-label="Remove"><Icon name="trash" size={14} /></button>
        </div>
      </div>
      <span className="small mono muted">{m.endpoint} · model id <code>{m.modelId}</code></span>
      <span className="small">{priceText(m)}</span>
      {m.usedFields.length > 0 && <span className="small muted">Sprixy fills: <span className="mono">{m.usedFields.join(', ')}</span></span>}
      {m.warnings.map((w) => <span key={w} className="small" style={{ color: 'var(--accent)' }}>{w}</span>)}
      {m.choices.length > 0 && (
        <div className="col" style={{ gap: 8, width: '100%' }}>
          {m.choices.map((c) => (
            <label key={c.key} className="col small" style={{ gap: 4 }}>
              <span>{c.reason}</span>
              <select className="select" value={picks[c.key] ?? ''} onChange={(e) => setPicks({ ...picks, [c.key]: e.target.value })}>
                <option value="">Choose…</option>
                {c.options.map((o) => <option key={o} value={o}>{c.key === 'capability' ? CAPABILITY_LABEL[o] ?? o : o}</option>)}
              </select>
            </label>
          ))}
          <button className="btn primary sm" style={{ alignSelf: 'flex-start' }} disabled={!choicesReady || update.isPending} onClick={() => update.mutate({ choices: picks })}>Confirm</button>
        </div>
      )}
    </div>
  );
}
