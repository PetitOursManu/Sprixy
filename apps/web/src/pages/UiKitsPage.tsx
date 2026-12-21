import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { crop, estimateNineSlice, renderNineSlice, type RGBAImage } from '@sprixy/core';
import { download, fmtUsd, get, post, put } from '../api';
import { useStartJob } from '../components/CostGuard';
import { ModelPicker } from '../components/ModelPicker';
import { AssetPicker } from '../components/AssetPicker';
import { Field, Icon, Spinner, StatusLed, useToast } from '../components/ui';

type State = 'normal' | 'hover' | 'pressed' | 'disabled';
interface Part { id: string; name: string; group: string; state: State | null; rect: { x: number; y: number; w: number; h: number }; slice9: { left: number; top: number; right: number; bottom: number } | null }
interface Job { id: string; status: string; progress: string | null; error: string | null; cost: number | null }
export interface UiKit {
  id: string; projectId: string; name: string; brief: string; step: 'mockups' | 'sheet' | 'review' | 'final';
  mockups: { assetId: string; url: string | null }[]; chosenMockupId: string | null;
  sheet: { assetId: string; url: string | null; width: number; height: number } | null;
  parts: Part[]; jobs: { mockups: Job | null; sheet: Job | null }; finalAssetId: string | null;
}

const STEPS: { key: UiKit['step'] | 'brief'; label: string }[] = [
  { key: 'brief', label: 'Brief' }, { key: 'mockups', label: 'Mockups' }, { key: 'sheet', label: 'Components' }, { key: 'review', label: 'Review' }, { key: 'final', label: 'Export' },
];
const running = (j: Job | null) => !!j && (j.status === 'queued' || j.status === 'running');

/** Project tab: the UI kits of the project and a form to start one. */
export function UiKitsPage() {
  const { projectId } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const startJob = useStartJob();
  const kits = useQuery({ queryKey: ['ui-kits', projectId], queryFn: () => get<{ items: UiKit[] }>(`/api/v1/projects/${projectId}/ui-kits`) });
  const [name, setName] = useState('');
  const [brief, setBrief] = useState('');
  const [mockups, setMockups] = useState(2);
  const [modelId, setModelId] = useState<string | undefined>();
  const create = useMutation({
    mutationFn: () => startJob<UiKit>({ projectId, name: name.trim(), brief: brief.trim(), mockups, modelId }, '/api/v1/ui-kits'),
    onSuccess: (k) => { if (k) nav(`/ui-kits/${k.id}`); },
    onError: (e) => toast('error', (e as Error).message),
  });
  return (
    <div className="page">
      <div className="page-head"><div><h2 style={{ fontSize: 21 }}>UI kits</h2><p>From a brief to a sliced, engine-ready interface kit.</p></div></div>
      <div className="split left">
        <section className="panel" style={{ alignSelf: 'start' }}>
          <div className="panel-head"><h2>New UI kit</h2></div>
          <div className="panel-body">
            <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Forest RPG" /></Field>
            <Field label="Brief" hint="What the interface is for and its look. The project's art direction (palette, shading) is applied too.">
              <textarea className="textarea" value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="fantasy RPG main menu and inventory, carved wood and gold trims" />
            </Field>
            <Field label="Mockups to choose from" hint="0 = start from your own component sheet (free).">
              <input className="input mono" type="number" min={0} max={4} value={mockups} onChange={(e) => setMockups(Math.max(0, Math.min(4, Number(e.target.value) || 0)))} />
            </Field>
            {mockups > 0 && <Field label="Model (mockups)"><ModelPicker capability="txt2img" value={modelId} onChange={setModelId} /></Field>}
            <button className="btn primary" disabled={!name.trim() || brief.trim().length < 3 || create.isPending} onClick={() => create.mutate()}><Icon name="wand" /> Start</button>
          </div>
        </section>
        <section className="panel" style={{ alignSelf: 'start' }}>
          <div className="panel-head"><h2>Kits</h2></div>
          <div className="panel-body">
            {kits.isLoading && <Spinner />}
            {kits.data?.items.length === 0 && <span className="small muted">No UI kit yet.</span>}
            {kits.data?.items.map((k) => (
              <Link key={k.id} to={`/ui-kits/${k.id}`} className="row between" style={{ width: '100%' }}>
                <span><strong>{k.name}</strong> <span className="small muted">· {k.brief.slice(0, 60)}</span></span>
                <span className="chip">{STEPS.find((s) => s.key === k.step)?.label}</span>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

/** One kit: the steps, from choosing a mockup to exporting. */
export function UiKitPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const startJob = useStartJob();
  const kit = useQuery({
    queryKey: ['ui-kit', id],
    queryFn: () => get<UiKit>(`/api/v1/ui-kits/${id}`),
    refetchInterval: (q) => (q.state.data && (running(q.state.data.jobs.mockups) || running(q.state.data.jobs.sheet)) ? 1500 : false),
  });
  const [pickSheet, setPickSheet] = useState(false);
  const [editModel, setEditModel] = useState<string | undefined>();
  const refresh = (k?: UiKit | null) => { if (k) qc.setQueryData(['ui-kit', id], k); else void qc.invalidateQueries({ queryKey: ['ui-kit', id] }); };
  const more = useMutation({ mutationFn: () => startJob<UiKit>({ count: 2 }, `/api/v1/ui-kits/${id}/mockups`), onSuccess: refresh, onError: (e) => toast('error', (e as Error).message) });
  const choose = useMutation({ mutationFn: (assetId: string) => startJob<UiKit>({ assetId, modelId: editModel }, `/api/v1/ui-kits/${id}/choose`), onSuccess: refresh, onError: (e) => toast('error', (e as Error).message) });
  const useSheet = useMutation({ mutationFn: (assetId: string) => post<UiKit>(`/api/v1/ui-kits/${id}/sheet`, { assetId }), onSuccess: (k) => { setPickSheet(false); refresh(k); }, onError: (e) => toast('error', (e as Error).message) });
  if (!kit.data) return <div className="page"><Spinner /></div>;
  const k = kit.data;
  const stepIndex = STEPS.findIndex((s) => s.key === k.step);
  return (
    <>
      <div className="topbar"><div className="crumbs"><Link to={`/projects/${k.projectId}/ui-kits`}>UI kits</Link><Icon name="chevron" size={12} /><strong>{k.name}</strong></div></div>
      <div className="page">
        <div className="row wrap" style={{ gap: 6 }}>
          {STEPS.map((s, i) => <span key={s.key} className={`chip ${i === stepIndex ? 'accent' : i < stepIndex ? 'green' : ''}`}>{i + 1}. {s.label}</span>)}
        </div>
        <p className="small muted">{k.brief}</p>

        {(k.step === 'mockups' || k.mockups.length > 0) && k.step !== 'final' && (
          <section className="panel">
            <div className="panel-head"><h2>Mockups</h2><span className="row small">{running(k.jobs.mockups) && <><StatusLed status="running" /> {k.jobs.mockups?.progress ?? 'Generating…'}</>}{k.jobs.mockups?.status === 'failed' && <span className="chip red">{k.jobs.mockups.error}</span>}</span></div>
            <div className="panel-body">
              <div className="row wrap" style={{ gap: 12 }}>
                {k.mockups.map((m) => (
                  <div key={m.assetId} className="col" style={{ gap: 6 }}>
                    <img src={m.url!} alt="Mockup" style={{ width: 320, imageRendering: 'pixelated', outline: m.assetId === k.chosenMockupId ? '3px solid var(--accent)' : undefined }} />
                    <button className="btn sm" disabled={choose.isPending || running(k.jobs.sheet)} onClick={() => choose.mutate(m.assetId)}>{m.assetId === k.chosenMockupId ? 'Draw its components again' : 'Use this one'}</button>
                  </div>
                ))}
              </div>
              <div className="row wrap">
                <button className="btn" disabled={more.isPending || running(k.jobs.mockups)} onClick={() => more.mutate()}><Icon name="refresh" size={14} /> 2 more mockups</button>
                <button className="btn ghost" onClick={() => setPickSheet(true)}>Use my own component sheet (free)</button>
              </div>
              <Field label="Model for the component sheet"><ModelPicker capability="edit" value={editModel} onChange={setEditModel} /></Field>
            </div>
          </section>
        )}
        {pickSheet && <AssetPicker projectId={k.projectId} max={1} title="Pick a component sheet (transparent background)" onClose={() => setPickSheet(false)} onPick={(ids) => ids[0] && useSheet.mutate(ids[0])} />}

        {running(k.jobs.sheet) && <div className="notice small"><StatusLed status="running" /> Drawing the components… {k.jobs.sheet?.progress}</div>}
        {k.jobs.sheet?.status === 'failed' && <div className="notice error small">{k.jobs.sheet.error}</div>}

        {k.sheet && (k.step === 'review' || k.step === 'final') && <PartsEditor kit={k} onSaved={refresh} />}
      </div>
    </>
  );
}

function useImageData(url: string | null) {
  const [img, setImg] = useState<{ el: HTMLImageElement; data: RGBAImage } | null>(null);
  useEffect(() => {
    if (!url) return;
    const el = new Image();
    el.onload = () => {
      const c = document.createElement('canvas');
      c.width = el.width; c.height = el.height;
      const g = c.getContext('2d')!;
      g.drawImage(el, 0, 0);
      const d = g.getImageData(0, 0, el.width, el.height);
      setImg({ el, data: { width: el.width, height: el.height, data: d.data } });
    };
    el.src = url;
  }, [url]);
  return img;
}

/** Review: rectangles on the sheet (select, move, draw), names, groups, states and 9-slice borders. */
function PartsEditor({ kit, onSaved }: { kit: UiKit; onSaved: (k: UiKit) => void }) {
  const toast = useToast();
  const [parts, setParts] = useState<Part[]>(kit.parts);
  const [sel, setSel] = useState<string | null>(kit.parts[0]?.id ?? null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => { setParts(kit.parts); setDirty(false); }, [kit.parts]);
  const sheet = useImageData(kit.sheet!.url);
  const W = kit.sheet!.width, H = kit.sheet!.height;
  const zoom = Math.max(1, Math.floor(560 / Math.max(W, H)));
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ mode: 'move' | 'new'; id: string; ox: number; oy: number; start: { x: number; y: number } } | null>(null);
  const part = parts.find((p) => p.id === sel) ?? null;
  const change = (id: string, patch: Partial<Part>) => { setParts((ps) => ps.map((p) => (p.id === id ? { ...p, ...patch } : p))); setDirty(true); };

  useEffect(() => {
    const c = canvas.current;
    if (!c || !sheet) return;
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, c.width, c.height);
    g.drawImage(sheet.el, 0, 0, W * zoom, H * zoom);
    for (const p of parts) {
      g.strokeStyle = p.id === sel ? '#e96c11' : 'rgba(40,120,255,0.9)';
      g.lineWidth = p.id === sel ? 2 : 1;
      g.strokeRect(p.rect.x * zoom + 0.5, p.rect.y * zoom + 0.5, p.rect.w * zoom - 1, p.rect.h * zoom - 1);
      if (p.id === sel && p.slice9) {
        g.strokeStyle = 'rgba(233,108,17,0.6)';
        g.setLineDash([3, 3]);
        const { x, y, w, h } = p.rect, s = p.slice9;
        g.beginPath();
        for (const lx of [x + s.left, x + w - s.right]) { g.moveTo(lx * zoom, y * zoom); g.lineTo(lx * zoom, (y + h) * zoom); }
        for (const ly of [y + s.top, y + h - s.bottom]) { g.moveTo(x * zoom, ly * zoom); g.lineTo((x + w) * zoom, ly * zoom); }
        g.stroke();
        g.setLineDash([]);
      }
    }
  }, [sheet, parts, sel, zoom, W, H]);

  const toSheet = (e: React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: Math.max(0, Math.min(W - 1, Math.floor((e.clientX - r.left) / zoom))), y: Math.max(0, Math.min(H - 1, Math.floor((e.clientY - r.top) / zoom))) };
  };
  const down = (e: React.MouseEvent) => {
    const p = toSheet(e);
    const hit = [...parts].reverse().find((q) => p.x >= q.rect.x && p.y >= q.rect.y && p.x < q.rect.x + q.rect.w && p.y < q.rect.y + q.rect.h);
    if (hit) { setSel(hit.id); drag.current = { mode: 'move', id: hit.id, ox: p.x - hit.rect.x, oy: p.y - hit.rect.y, start: p }; return; }
    const id = `p${Date.now().toString(36)}`;
    setParts((ps) => [...ps, { id, name: `part ${ps.length + 1}`, group: 'element', state: null, rect: { x: p.x, y: p.y, w: 1, h: 1 }, slice9: null }]);
    setSel(id); setDirty(true);
    drag.current = { mode: 'new', id, ox: 0, oy: 0, start: p };
  };
  const move = (e: React.MouseEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toSheet(e);
    setParts((ps) => ps.map((q) => {
      if (q.id !== d.id) return q;
      if (d.mode === 'move') return { ...q, rect: { ...q.rect, x: Math.max(0, Math.min(W - q.rect.w, p.x - d.ox)), y: Math.max(0, Math.min(H - q.rect.h, p.y - d.oy)) } };
      const x = Math.min(d.start.x, p.x), y = Math.min(d.start.y, p.y);
      return { ...q, rect: { x, y, w: Math.abs(p.x - d.start.x) + 1, h: Math.abs(p.y - d.start.y) + 1 } };
    }));
    setDirty(true);
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.mode === 'new') setParts((ps) => ps.filter((q) => q.id !== d.id || (q.rect.w > 2 && q.rect.h > 2)));
  };

  const save = useMutation({ mutationFn: () => put<UiKit>(`/api/v1/ui-kits/${kit.id}/parts`, { parts }), onSuccess: (k) => { toast('success', 'Parts saved'); onSaved(k); }, onError: (e) => toast('error', (e as Error).message) });
  const recut = useMutation({ mutationFn: () => post<UiKit>(`/api/v1/ui-kits/${kit.id}/slice`, {}), onSuccess: onSaved });
  const finalize = useMutation({ mutationFn: async () => { if (dirty) await put(`/api/v1/ui-kits/${kit.id}/parts`, { parts }); return post<UiKit>(`/api/v1/ui-kits/${kit.id}/finalize`); }, onSuccess: (k) => { toast('success', 'UI kit ready'); onSaved(k); }, onError: (e) => toast('error', (e as Error).message) });
  const autoSlice9 = () => { if (part && sheet) change(part.id, { slice9: estimateNineSlice(crop(sheet.data, part.rect)) }); };
  const stretched = useMemo(() => {
    if (!part?.slice9 || !sheet) return null;
    try {
      const out = renderNineSlice(crop(sheet.data, part.rect), part.slice9, Math.max(part.rect.w * 2, part.rect.w + 24), part.rect.h + Math.round(part.rect.h / 2));
      const c = document.createElement('canvas'); c.width = out.width; c.height = out.height;
      c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(out.data), out.width, out.height), 0, 0);
      return { url: c.toDataURL(), w: out.width, h: out.height };
    } catch { return null; }
  }, [part, sheet]);
  const num = (v: number, set: (n: number) => void) => <input className="input mono" type="number" min={0} value={v} onChange={(e) => set(Math.max(0, Number(e.target.value) || 0))} style={{ width: 72 }} />;

  return (
    <section className="panel">
      <div className="panel-head"><h2>Review the parts</h2><span className="small muted">{parts.length} parts · click a part to select it, drag to move it, drag on empty space to draw a new one</span></div>
      <div className="panel-body">
        <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
          <canvas ref={canvas} width={W * zoom} height={H * zoom} onMouseDown={down} onMouseMove={move} onMouseUp={up} onMouseLeave={up}
            style={{ imageRendering: 'pixelated', cursor: 'crosshair', background: 'repeating-conic-gradient(#0000 0 25%, #8882 0 50%) 0 0 / 16px 16px', maxWidth: '100%' }} />
          {part && (
            <div className="col" style={{ gap: 8, minWidth: 260 }}>
              <Field label="Name"><input className="input" value={part.name} onChange={(e) => change(part.id, { name: e.target.value })} /></Field>
              <div className="grid-2">
                <Field label="Group">
                  <input className="input" list="ui-groups" value={part.group} onChange={(e) => change(part.id, { group: e.target.value })} />
                  <datalist id="ui-groups">{['button', 'panel', 'bar', 'icon', 'frame', 'slider', 'checkbox', 'tab', 'element'].map((g) => <option key={g} value={g} />)}</datalist>
                </Field>
                <Field label="State">
                  <select className="select" value={part.state ?? ''} onChange={(e) => change(part.id, { state: (e.target.value || null) as State | null })}>
                    <option value="">—</option><option value="normal">normal</option><option value="hover">hover</option><option value="pressed">pressed</option><option value="disabled">disabled</option>
                  </select>
                </Field>
              </div>
              <span className="label">Rectangle</span>
              <div className="row wrap">{num(part.rect.x, (x) => change(part.id, { rect: { ...part.rect, x } }))}{num(part.rect.y, (y) => change(part.id, { rect: { ...part.rect, y } }))}{num(part.rect.w, (w) => change(part.id, { rect: { ...part.rect, w: Math.max(1, w) } }))}{num(part.rect.h, (h) => change(part.id, { rect: { ...part.rect, h: Math.max(1, h) } }))}</div>
              <div className="row between"><span className="label">9-slice borders</span>
                <span className="row">{part.slice9 ? <button className="btn ghost sm" onClick={() => change(part.id, { slice9: null })}>None</button> : null}<button className="btn ghost sm" onClick={autoSlice9}>Detect</button></span>
              </div>
              {part.slice9 && (
                <div className="row wrap">
                  {(['left', 'top', 'right', 'bottom'] as const).map((side) => <label key={side} className="col small" style={{ gap: 2 }}>{side}{num(part.slice9![side], (v) => change(part.id, { slice9: { ...part.slice9!, [side]: v } }))}</label>)}
                </div>
              )}
              {stretched && <div className="col small" style={{ gap: 4 }}><span className="muted">Stretched with these borders:</span><img src={stretched.url} alt="9-slice preview" width={stretched.w * Math.max(1, Math.min(3, Math.floor(320 / stretched.w)))} height={stretched.h * Math.max(1, Math.min(3, Math.floor(320 / stretched.w)))} style={{ imageRendering: 'pixelated' }} /></div>}
              <button className="btn ghost sm danger" onClick={() => { setParts((ps) => ps.filter((p) => p.id !== part.id)); setSel(null); setDirty(true); }}><Icon name="trash" size={13} /> Delete part</button>
            </div>
          )}
        </div>
        <div className="row wrap">
          <button className="btn primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>Save</button>
          <button className="btn" disabled={recut.isPending} onClick={() => confirm('Cut the sheet again? Your edits are lost.') && recut.mutate()}>Cut again</button>
          <button className="btn" disabled={finalize.isPending || !parts.length} onClick={() => finalize.mutate()}><Icon name="check" size={14} /> {kit.step === 'final' ? 'Finalize again' : 'Finalize'}</button>
          {kit.step === 'final' && (
            <>
              <span className="grow" />
              {(['json', 'godot', 'unity', 'gamemaker'] as const).map((f) => <button key={f} className="btn" onClick={() => void download(`/api/v1/ui-kits/${kit.id}/export?format=${f}`)}><Icon name="download" size={14} /> {{ json: 'PNG + JSON', godot: 'Godot', unity: 'Unity', gamemaker: 'GameMaker' }[f]}</button>)}
              {kit.finalAssetId && <Link to={`/assets/${kit.finalAssetId}`} className="btn ghost">Kit asset</Link>}
            </>
          )}
        </div>
        {kit.jobs.sheet?.cost != null && <span className="small muted">Component sheet cost {fmtUsd(kit.jobs.sheet.cost)}</span>}
      </div>
    </section>
  );
}
