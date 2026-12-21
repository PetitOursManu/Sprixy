import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post, put } from '../api';
import { Field, Icon, Modal, useToast } from './ui';

interface ComfyStatus { configured: boolean; baseUrl: string | null; hasAuthHeader: boolean; status: { ok: boolean; version: string | null; message: string } }
interface NodeField { node: string; field: string }
type Io = { output: string } & Partial<Record<'prompt' | 'negativePrompt' | 'seed' | 'width' | 'height' | 'image' | 'strength' | 'batch', NodeField>>;
interface Workflow { id: string; modelId: string; name: string; description: string; capability: string; io: Io; nodes: number }

const FIELDS: { key: Exclude<keyof Io, 'output'>; label: string }[] = [
  { key: 'prompt', label: 'Prompt (e.g. CLIPTextEncode.text)' },
  { key: 'negativePrompt', label: 'Negative prompt' },
  { key: 'image', label: 'Input image (LoadImage.image)' },
  { key: 'seed', label: 'Seed (KSampler.seed)' },
  { key: 'width', label: 'Width' },
  { key: 'height', label: 'Height' },
  { key: 'strength', label: 'Strength / denoise (img2img)' },
  { key: 'batch', label: 'Images per run (EmptyLatentImage.batch_size)' },
];

/** Administrators: the self-hosted ComfyUI server and its workflows (each one becomes a model). */
export function ComfyPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const st = useQuery({ queryKey: ['comfy'], queryFn: () => get<ComfyStatus>('/api/v1/admin/comfyui') });
  const wfs = useQuery({ queryKey: ['comfy-workflows'], queryFn: () => get<{ items: Workflow[] }>('/api/v1/comfyui/workflows') });
  const [url, setUrl] = useState('');
  const [auth, setAuth] = useState('');
  const [editing, setEditing] = useState<Workflow | 'new' | null>(null);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['comfy'] }); void qc.invalidateQueries({ queryKey: ['comfy-workflows'] }); void qc.invalidateQueries({ queryKey: ['providers'] }); void qc.invalidateQueries({ queryKey: ['models'] }); };
  const save = useMutation({
    mutationFn: (body: { baseUrl: string | null; authHeader?: string | null }) => put<ComfyStatus>('/api/v1/admin/comfyui', body),
    onSuccess: (r) => { toast(r.configured ? 'success' : 'info', r.configured ? `ComfyUI connected${r.status.version ? ` (v${r.status.version})` : ''}` : 'ComfyUI removed'); setUrl(''); setAuth(''); refresh(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const remove = useMutation({ mutationFn: (id: string) => del(`/api/v1/admin/comfyui/workflows/${id}`), onSuccess: refresh });
  const s = st.data;
  return (
    <div className="panel">
      <div className="panel-head"><h2>ComfyUI (self-hosted)</h2><span className="small muted">Administrators only · runs on your own GPU, no provider cost</span></div>
      <div className="panel-body">
        {s?.configured
          ? <div className="row wrap small"><span className={`chip ${s.status.ok ? 'green' : 'red'}`}>{s.status.ok ? `connected${s.status.version ? ` · v${s.status.version}` : ''}` : s.status.message}</span><span className="mono">{s.baseUrl}</span>{s.hasAuthHeader && <span className="chip">authorization header set</span>}<button className="btn ghost sm danger" onClick={() => confirm('Disconnect ComfyUI? Its workflows stay saved.') && save.mutate({ baseUrl: null })}>Disconnect</button></div>
          : <span className="small muted">Point Sprixy at your ComfyUI server (for example http://192.168.1.20:8188). Only you, as an administrator, can set this address.</span>}
        <div className="row wrap">
          <input className="input mono grow" placeholder={s?.baseUrl ?? 'http://host:8188'} value={url} onChange={(e) => setUrl(e.target.value)} />
          <input className="input mono" type="password" autoComplete="off" placeholder="Authorization header (optional)" value={auth} onChange={(e) => setAuth(e.target.value)} />
          <button className="btn primary" disabled={!url.trim() || save.isPending} onClick={() => save.mutate({ baseUrl: url.trim(), ...(auth ? { authHeader: auth } : {}) })}>Check & save</button>
        </div>
        <div className="row between"><strong className="small">Workflows</strong><button className="btn sm" onClick={() => setEditing('new')}><Icon name="plus" size={13} /> Import a workflow</button></div>
        {wfs.data?.items.length === 0 && <span className="small muted">No workflow yet. In ComfyUI, use Workflow → Export (API), then import the JSON here and tell Sprixy which node fields receive its parameters.</span>}
        {wfs.data?.items.map((w) => (
          <div key={w.id} className="row between small" style={{ width: '100%' }}>
            <span><strong>{w.name}</strong> · {w.capability} · {w.nodes} nodes · <code>{w.modelId}</code></span>
            <span className="row"><button className="btn ghost sm" onClick={() => setEditing(w)}>Edit</button><button className="btn ghost sm danger icon" aria-label="Delete" onClick={() => confirm(`Delete ${w.name}?`) && remove.mutate(w.id)}><Icon name="trash" size={13} /></button></span>
          </div>
        ))}
      </div>
      {editing && <WorkflowEditor initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} />}
    </div>
  );
}

function WorkflowEditor({ initial, onClose, onSaved }: { initial: Workflow | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const full = useQuery({ queryKey: ['comfy-workflow', initial?.id], queryFn: () => get<Workflow & { workflow: unknown }>(`/api/v1/admin/comfyui/workflows/${initial!.id}`), enabled: !!initial });
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [capability, setCapability] = useState(initial?.capability ?? 'txt2img');
  const [json, setJson] = useState<string | null>(null);
  const [io, setIo] = useState<Io>(initial?.io ?? { output: '' });
  const text = json ?? (full.data ? JSON.stringify(full.data.workflow, null, 2) : '');
  let parsed: Record<string, { class_type?: string; inputs?: Record<string, unknown> }> | null = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  const nodes = parsed ? Object.entries(parsed).filter(([, n]) => n && typeof n === 'object' && n.class_type) : [];
  const fieldOptions = nodes.flatMap(([id, n]) => Object.entries(n.inputs ?? {}).filter(([, v]) => !Array.isArray(v)).map(([f]) => ({ value: `${id}.${f}`, label: `${id} · ${n.class_type}.${f}` })));
  const submit = useMutation({
    mutationFn: () => (initial ? put(`/api/v1/admin/comfyui/workflows/${initial.id}`, { name, description, capability, workflow: parsed, io }) : post('/api/v1/admin/comfyui/workflows', { name, description, capability, workflow: parsed, io })),
    onSuccess: () => { toast('success', 'Workflow saved'); onSaved(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const setField = (key: Exclude<keyof Io, 'output'>, v: string) => {
    const next = { ...io };
    if (!v) delete next[key]; else { const [node, ...rest] = v.split('.'); next[key] = { node, field: rest.join('.') }; }
    setIo(next);
  };
  return (
    <Modal wide title={initial ? `Edit ${initial.name}` : 'Import a ComfyUI workflow'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!name || !parsed || !io.output || submit.isPending} onClick={() => submit.mutate()}>Save</button></>}>
      <div className="grid-2">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Task">
          <select className="select" value={capability} onChange={(e) => setCapability(e.target.value)}>
            <option value="txt2img">Text → image</option><option value="edit">Edit / references</option><option value="img2img">Image → image</option><option value="removeBg">Background removal</option>
          </select>
        </Field>
      </div>
      <Field label="Description"><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <Field label="Workflow (API format JSON)" hint={text && !parsed ? 'Invalid JSON' : `${nodes.length} nodes`}>
        <textarea className="textarea mono" rows={8} value={text} onChange={(e) => setJson(e.target.value)} placeholder='{"3": {"class_type": "KSampler", "inputs": {…}}, …}' />
      </Field>
      <div className="grid-2">
        {FIELDS.map((f) => (
          <Field key={f.key} label={f.label}>
            <select className="select" value={io[f.key] ? `${io[f.key]!.node}.${io[f.key]!.field}` : ''} onChange={(e) => setField(f.key, e.target.value)}>
              <option value="">— not used —</option>
              {fieldOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
        ))}
        <Field label="Result node (SaveImage)">
          <select className="select" value={io.output} onChange={(e) => setIo({ ...io, output: e.target.value })}>
            <option value="">Choose…</option>
            {nodes.map(([id, n]) => <option key={id} value={id}>{id} · {n.class_type}</option>)}
          </select>
        </Field>
      </div>
    </Modal>
  );
}
