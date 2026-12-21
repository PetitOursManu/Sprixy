import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fmtUsd, get, post, qs, type Asset, type AssetDetail } from '../api';
import { useDebounced } from '../hooks';
import { useStartJob } from '../components/CostGuard';
import { ModelPicker } from '../components/ModelPicker';
import { AnimationPlayer } from '../components/AnimationPlayer';
import { Field, Icon, Segmented, Spinner, StatusLed, useToast } from '../components/ui';

export interface AnimationPreset { id: string; name: string; action: string; frames: number; fps: number; loop: boolean; builtin: boolean; customized?: boolean }

interface SeriesItem {
  key: string; name: string; action: string; direction: string; assetId: string; frames: number; fps: number; loop: boolean;
  generationId: string | null; attempts: number; status: string; progress: string | null; error: string | null; outputAssetId: string | null;
  estimatedCost: number | null; actualCost: number | null;
}
export interface Series {
  id: string; projectId: string; baseAssetId: string; name: string; status: 'running' | 'finishing' | 'succeeded' | 'partial' | 'failed';
  canvas: { width: number; height: number; groundY: number; error?: string } | null; items: SeriesItem[]; cost: { estimated: number; actual: number }; createdAt: number;
}
interface SeriesEstimate { items: { key: string; estimate: { usd: number | null; breakdown: string } }[]; batches: string[][]; total: { usd: number | null; knownUsd: number }; needsCostCap: boolean; warnings: string[] }

const DIRECTION_LABEL: Record<string, string> = { south: 'Front', 'south-east': 'Front right', east: 'Right', 'north-east': 'Back right', north: 'Back', 'north-west': 'Back left', west: 'Left', 'south-west': 'Front left' };

/** Asset AI panel: animate a character for several actions × directions in one go. */
export function SeriesPanel({ a }: { a: AssetDetail }) {
  const toast = useToast();
  const navigate = useNavigate();
  const startJob = useStartJob();
  const presets = useQuery({ queryKey: ['animation-presets', a.projectId], queryFn: () => get<{ items: AnimationPreset[] }>(`/api/v1/animation-presets${qs({ projectId: a.projectId })}`) });
  // Direction views made by a Directions job are variants of this sprite with meta.direction.
  const views = useQuery({ queryKey: ['assets', 'directions', a.id], queryFn: () => get<{ items: Asset[] }>(`/api/v1/assets${qs({ parentId: a.id, limit: 200 })}`) });
  const ownDirection = typeof a.meta.direction === 'string' ? a.meta.direction : 'south';
  const available = useMemo(() => {
    const m: Record<string, string> = { [ownDirection]: a.id };
    for (const v of views.data?.items ?? []) if (typeof v.meta.direction === 'string' && !m[v.meta.direction] && v.kind !== 'spritesheet') m[v.meta.direction] = v.id;
    return m;
  }, [views.data, a.id, ownDirection]);
  const [dirs, setDirs] = useState<string[]>([ownDirection]);
  const [picked, setPicked] = useState<string[]>(['idle', 'walk']);
  const [custom, setCustom] = useState('');
  const [method, setMethod] = useState<'frames' | 'video' | 'sheet'>('frames');
  const [modelId, setModelId] = useState<string | undefined>();
  const [shared, setShared] = useState(true);
  const [lock, setLock] = useState(true);
  useEffect(() => setModelId(undefined), [method]);

  const spec = useMemo(() => {
    const actions = [...picked.map((presetId) => ({ presetId })), ...(custom.trim() ? [{ action: custom.trim(), name: custom.trim().slice(0, 30) }] : [])];
    if (!actions.length || !dirs.length) return null;
    return { assetId: a.id, directions: Object.fromEntries(dirs.map((d) => [d, available[d]])), actions, method, modelId, sharedCanvas: shared, lockPalette: lock };
  }, [picked, custom, dirs, available, method, modelId, shared, lock, a.id]);
  const d = useDebounced(spec, 400);
  const est = useQuery({ queryKey: ['series-estimate', d], queryFn: () => post<SeriesEstimate>('/api/v1/series/estimate', d), enabled: !!d, retry: false });
  const run = useMutation({
    mutationFn: () => startJob(spec!, '/api/v1/series') as Promise<Series | null>,
    onSuccess: (s) => { if (s) navigate(`/series/${s.id}`); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const count = (picked.length + (custom.trim() ? 1 : 0)) * dirs.length;
  return (
    <>
      <p className="small muted">Animate this character for several actions and directions at once. Each animation is its own job: failed ones can be retried alone. When all are done they share one canvas and one ground line.</p>
      <Field label="Actions">
        <div className="row wrap" style={{ gap: 4 }}>
          {presets.data?.items.map((p) => (
            <button key={p.id} className={`chip ${picked.includes(p.id) ? 'accent' : ''}`} style={{ cursor: 'pointer' }} title={`${p.action} · ${p.frames} frames @ ${p.fps} fps${p.customized ? ' (edited)' : ''}`} onClick={() => setPicked(toggle(picked, p.id))}>
              {picked.includes(p.id) ? '✓ ' : ''}{p.name}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Custom action (optional)"><input className="input" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="e.g. drinks a potion" /></Field>
      <Field label="Directions" hint={Object.keys(available).length < 2 ? 'Run Directions first to animate other facing directions.' : undefined}>
        <div className="row wrap" style={{ gap: 4 }}>
          {Object.keys(available).map((dir) => (
            <button key={dir} className={`chip ${dirs.includes(dir) ? 'accent' : ''}`} style={{ cursor: 'pointer' }} onClick={() => setDirs(toggle(dirs, dir))}>{dirs.includes(dir) ? '✓ ' : ''}{DIRECTION_LABEL[dir] ?? dir}</button>
          ))}
        </div>
      </Field>
      <Field label="Method"><Segmented value={method} onChange={setMethod} options={[{ value: 'frames', label: 'Frames (Pixel Engine)' }, { value: 'video', label: 'Video' }, { value: 'sheet', label: 'Sprite sheet' }]} /></Field>
      <Field label="Model"><ModelPicker capability={method === 'sheet' ? 'edit' : 'animate'} filter={method === 'frames' ? (m) => !!m.frames && !m.frames.keyframes : method === 'video' ? (m) => !m.frames : undefined} value={modelId} onChange={setModelId} /></Field>
      <label className="check"><input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> One canvas and ground line for every animation</label>
      <label className="check"><input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} /> Lock to each sprite's palette</label>
      {est.error && <div className="notice error small">{(est.error as Error).message}</div>}
      {est.data && (
        <div className="col" style={{ gap: 4 }}>
          <div className="row between"><span className="small muted">{count} animation{count > 1 ? 's' : ''}{est.data.batches.length ? ` · ${est.data.batches.map((b) => b.length).join(' + ')} in batches` : ''}</span><span className="cost">{est.data.needsCostCap ? 'unknown · you set a maximum' : `≈ ${fmtUsd(est.data.total.usd)}`}</span></div>
          {est.data.warnings.map((w) => <div key={w} className="small" style={{ color: 'var(--accent)' }}>{w}</div>)}
        </div>
      )}
      <button className="btn primary" disabled={!spec || run.isPending} onClick={() => run.mutate()}><Icon name="film" /> Animate {count || ''}</button>
      <PreviousSeries assetId={a.id} />
    </>
  );
}

function PreviousSeries({ assetId }: { assetId: string }) {
  const list = useQuery({ queryKey: ['series', 'asset', assetId], queryFn: () => get<{ items: Series[] }>(`/api/v1/series${qs({ assetId })}`) });
  if (!list.data?.items.length) return null;
  return (
    <div className="col small" style={{ gap: 4 }}>
      <strong>Series of this character</strong>
      {list.data.items.map((s) => <Link key={s.id} to={`/series/${s.id}`}>{s.name} · {s.items.length} animations · {s.status}</Link>)}
    </div>
  );
}

/** Progress of a series: one cell per action × direction. */
export function SeriesPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const startJob = useStartJob();
  const s = useQuery({
    queryKey: ['series', id],
    queryFn: () => get<Series>(`/api/v1/series/${id}`),
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'running' || q.state.data.status === 'finishing') ? 1500 : false),
  });
  const retry = useMutation({
    mutationFn: () => startJob({}, `/api/v1/series/${id}/retry`),
    onSuccess: () => { toast('info', 'Retrying the failed animations'); void qc.invalidateQueries({ queryKey: ['series', id] }); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const cancel = useMutation({ mutationFn: () => post(`/api/v1/series/${id}/cancel`), onSuccess: () => void qc.invalidateQueries({ queryKey: ['series', id] }) });
  if (!s.data) return <div className="page"><Spinner /></div>;
  const data = s.data;
  const actions = [...new Set(data.items.map((i) => i.name))];
  const directions = [...new Set(data.items.map((i) => i.direction))];
  const failed = data.items.filter((i) => i.status === 'failed' || i.status === 'canceled').length;
  return (
    <>
      <div className="topbar"><div className="crumbs"><Link to={`/assets/${data.baseAssetId}`}>Character</Link><span>/</span><strong>{data.name}</strong></div></div>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>{data.name}</h1>
            <p className="row wrap small" style={{ gap: 8 }}>
              <StatusLed status={data.status === 'finishing' ? 'running' : data.status === 'partial' ? 'failed' : data.status} /> {data.status === 'finishing' ? 'putting every animation on one canvas…' : data.status}
              <span>· {data.items.filter((i) => i.status === 'succeeded').length}/{data.items.length} done</span>
              <span className="cost">· {fmtUsd(data.cost.actual || data.cost.estimated)}</span>
              {data.canvas && !data.canvas.error && <span className="chip">canvas {data.canvas.width}×{data.canvas.height} · ground y={data.canvas.groundY}</span>}
              {data.canvas?.error && <span className="chip red">canvas: {data.canvas.error}</span>}
            </p>
          </div>
          <div className="row">
            {data.status === 'running' && <button className="btn" onClick={() => cancel.mutate()}>Cancel</button>}
            {failed > 0 && data.status !== 'running' && data.status !== 'finishing' && <button className="btn primary" disabled={retry.isPending} onClick={() => retry.mutate()}><Icon name="refresh" size={14} /> Retry {failed} failed</button>}
          </div>
        </div>
        <div className="panel"><div className="panel-body" style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead><tr><th>Action</th>{directions.map((d) => <th key={d}>{DIRECTION_LABEL[d] ?? d}</th>)}</tr></thead>
            <tbody>
              {actions.map((name) => (
                <tr key={name}>
                  <td><strong>{name}</strong></td>
                  {directions.map((dir) => {
                    const it = data.items.find((i) => i.name === name && i.direction === dir);
                    return <td key={dir}>{it ? <SeriesCell it={it} /> : '—'}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div></div>
      </div>
    </>
  );
}

function SeriesCell({ it }: { it: SeriesItem }) {
  const asset = useQuery({ queryKey: ['asset', it.outputAssetId], queryFn: () => get<Asset>(`/api/v1/assets/${it.outputAssetId}`), enabled: !!it.outputAssetId && it.status === 'succeeded' });
  if (it.status === 'succeeded' && asset.data?.frames?.length) {
    return (
      <Link to={`/assets/${asset.data.id}`} className="col" style={{ gap: 4, alignItems: 'flex-start' }}>
        <AnimationPlayer src={`${asset.data.fileUrl}?v=${asset.data.updatedAt}`} frames={asset.data.frames} fps={it.fps} zoom={3} />
        <span className="small muted">{it.frames} frames · {fmtUsd(it.actualCost)}{it.attempts > 1 ? ` · attempt ${it.attempts}` : ''}</span>
      </Link>
    );
  }
  return (
    <span className="row small" style={{ gap: 6 }} title={it.error ?? it.progress ?? ''}>
      <StatusLed status={it.status} /> {it.status === 'failed' ? (it.error ?? 'failed').slice(0, 60) : it.progress ?? it.status}
    </span>
  );
}
