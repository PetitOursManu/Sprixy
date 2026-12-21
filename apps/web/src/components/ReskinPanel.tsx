import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, fmtUsd, get, post, type Asset, type AssetDetail, type Estimate, type Generation } from '../api';
import { useDebounced } from '../hooks';
import { useStartJob } from './CostGuard';
import { ModelPicker } from './ModelPicker';
import { AnimationPlayer } from './AnimationPlayer';
import { Field, Icon, Segmented, Spinner, useToast } from './ui';

/**
 * New look on a sprite or an animation: the edit model repaints the whole sheet, Sprixy keeps the original silhouette,
 * frames and timing, and shows the result as a draft next to the original before you keep it.
 */
export function ReskinPanel({ a }: { a: AssetDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const startJob = useStartJob();
  const [prompt, setPrompt] = useState('');
  const [consistency, setConsistency] = useState<'strict' | 'free'>('strict');
  const [palette, setPalette] = useState<'auto' | 'project'>('auto');
  const [modelId, setModelId] = useState<string | undefined>();
  const [genId, setGenId] = useState<string | null>(null);
  const spec = useMemo(() => (prompt.trim() ? { task: 'reskin', assetId: a.id, prompt: prompt.trim(), consistency, palette, modelId } : null), [prompt, consistency, palette, modelId, a.id]);
  const d = useDebounced(spec, 400);
  const est = useQuery({ queryKey: ['estimate', d], queryFn: () => post<Estimate>('/api/v1/generations/estimate', d), enabled: !!d, retry: false });
  const run = useMutation({
    mutationFn: () => startJob(spec!),
    onSuccess: (g) => { if (g) setGenId(g.id); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const gen = useQuery({
    queryKey: ['generation', genId],
    queryFn: () => get<Generation>(`/api/v1/generations/${genId}`),
    enabled: !!genId,
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'queued' || q.state.data.status === 'running') ? 1500 : false),
  });
  const draftId = gen.data?.status === 'succeeded' ? gen.data.outputAssetIds[0] : undefined;
  const draft = useQuery({ queryKey: ['asset', draftId], queryFn: () => get<Asset>(`/api/v1/assets/${draftId}`), enabled: !!draftId });
  const done = () => { setGenId(null); void qc.invalidateQueries({ queryKey: ['asset'] }); void qc.invalidateQueries({ queryKey: ['assets'] }); };
  const accept = useMutation({ mutationFn: () => post(`/api/v1/assets/${draftId}/accept`), onSuccess: () => { toast('success', 'New look kept as a variant'); done(); } });
  const discard = useMutation({ mutationFn: () => del(`/api/v1/assets/${draftId}`), onSuccess: () => { toast('info', 'Draft discarded'); done(); } });
  const extra = (gen.data?.extra ?? {}) as { leak?: number; holes?: number; colorConsistency?: number; notes?: string[] };

  if (genId) {
    if (!gen.data || gen.data.status === 'queued' || gen.data.status === 'running') return <div className="row small"><Spinner /> {gen.data?.progress ?? 'Repainting…'}</div>;
    if (gen.data.status !== 'succeeded') {
      return (
        <div className="col" style={{ gap: 8 }}>
          <div className="notice error small">{gen.data.error ?? `Job ${gen.data.status}`}</div>
          <button className="btn" onClick={() => setGenId(null)}>Back</button>
        </div>
      );
    }
    const pct = (v: number | undefined) => (typeof v === 'number' ? `${Math.round(v * 100)}%` : '—');
    return (
      <div className="col" style={{ gap: 10 }}>
        <strong>Preview — not saved yet</strong>
        <div className="grid-2">
          <Preview title="Before" asset={a} />
          {draft.data ? <Preview title="After" asset={draft.data} /> : <Spinner />}
        </div>
        <div className="row wrap small muted" style={{ gap: 10 }}>
          <span>Colour consistency {pct(extra.colorConsistency)}</span><span>Paint outside the silhouette {pct(extra.leak)}</span><span>Holes {pct(extra.holes)}</span><span className="cost">{fmtUsd(gen.data.actualCost)}</span>
        </div>
        {extra.notes?.map((n) => <div key={n} className="small" style={{ color: 'var(--accent)' }}>{n}</div>)}
        <div className="row">
          <button className="btn primary" disabled={!draftId || accept.isPending} onClick={() => accept.mutate()}><Icon name="check" size={14} /> Keep</button>
          <button className="btn" disabled={!draftId || discard.isPending} onClick={() => discard.mutate()}>Discard</button>
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="small muted">Change the outfit, colors or material and keep every pose, frame and timing. The model repaints the whole {a.frames && a.frames.length > 1 ? `sheet (${a.frames.length} frames)` : 'sprite'} at once; Sprixy keeps the original silhouette. Shape changes (wings, tail, bigger weapon, new objects) are refused.</p>
      <Field label="New look"><textarea className="textarea" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="e.g. red plate armor · made of ice · winter clothes · golden version" /></Field>
      <Field label="Consistency"><Segmented value={consistency} onChange={setConsistency} options={[{ value: 'strict', label: 'Same on every frame' }, { value: 'free', label: 'Keep model details' }]} /></Field>
      <Field label="Palette"><Segmented value={palette} onChange={setPalette} options={[{ value: 'auto', label: 'From the result' }, { value: 'project', label: 'Project palette' }]} /></Field>
      <Field label="Model"><ModelPicker capability="edit" value={modelId} onChange={setModelId} /></Field>
      {est.error && <div className="notice error small">{(est.error as Error).message}</div>}
      {est.data && <div className="row between small"><span className="muted">{est.data.model.name} · 1 call</span><span className="cost">{est.data.needsCostCap ? 'unknown · you set a maximum' : `≈ ${fmtUsd(est.data.estimate.usd)}`}</span></div>}
      <button className="btn primary" disabled={!spec || !!est.error || run.isPending} onClick={() => run.mutate()}><Icon name="wand" /> Preview the new look</button>
    </>
  );
}

function Preview({ title, asset }: { title: string; asset: Pick<Asset, 'fileUrl' | 'frames' | 'meta' | 'width' | 'height' | 'name'> }) {
  const zoom = Math.max(1, Math.floor(128 / Math.max(asset.width, asset.height)));
  return (
    <div className="col" style={{ gap: 4 }}>
      <span className="small muted">{title}</span>
      {asset.frames && asset.frames.length > 1
        ? <AnimationPlayer src={asset.fileUrl} frames={asset.frames} fps={typeof asset.meta.fps === 'number' ? asset.meta.fps : 8} zoom={Math.max(2, Math.floor(96 / Math.max(...asset.frames.map((f) => f.rect.w))))} />
        : <img src={asset.fileUrl} alt={asset.name} width={asset.width * zoom} height={asset.height * zoom} style={{ imageRendering: 'pixelated' }} />}
    </div>
  );
}
