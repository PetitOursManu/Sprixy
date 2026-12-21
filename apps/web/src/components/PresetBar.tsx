import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post, put, type GenerationPreset } from '../api';
import { Icon, useToast } from './ui';

/** Load or save the current job settings as a named preset of the project (usable from the API and MCP too). */
export function PresetBar({ projectId, task, spec, onLoad }: { projectId: string; task: GenerationPreset['task']; spec: Record<string, unknown>; onLoad: (spec: Record<string, unknown>) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['presets', projectId], queryFn: () => get<{ items: GenerationPreset[] }>(`/api/v1/projects/${projectId}/presets`) });
  const presets = (list.data?.items ?? []).filter((p) => p.task === task);
  const [current, setCurrent] = useState('');
  const [naming, setNaming] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['presets', projectId] });
  const save = useMutation({
    mutationFn: (p: { name: string; id?: string }) => (p.id
      ? put<GenerationPreset>(`/api/v1/presets/${p.id}`, { name: p.name, task, spec })
      : post<GenerationPreset>(`/api/v1/projects/${projectId}/presets`, { name: p.name, task, spec })),
    onSuccess: (p) => { toast('success', `Preset “${p.name}” saved`); setCurrent(p.id); setNaming(null); refresh(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const remove = useMutation({ mutationFn: (id: string) => del(`/api/v1/presets/${id}`), onSuccess: () => { setCurrent(''); refresh(); } });
  const selected = presets.find((p) => p.id === current);
  return (
    <div className="row wrap" style={{ gap: 6 }}>
      <select className="select grow" value={current} onChange={(e) => { setCurrent(e.target.value); const p = presets.find((x) => x.id === e.target.value); if (p) onLoad(p.spec); }} aria-label="Preset">
        <option value="">{presets.length ? 'Load a preset…' : 'No preset yet'}</option>
        {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {naming === null ? (
        <>
          {selected && <button className="btn sm" disabled={save.isPending} onClick={() => save.mutate({ name: selected.name, id: selected.id })} title="Replace this preset with the current settings">Update</button>}
          <button className="btn sm" onClick={() => setNaming('')}><Icon name="plus" size={13} /> Save as preset</button>
          {selected && <button className="btn ghost sm danger icon" aria-label="Delete preset" onClick={() => confirm(`Delete preset “${selected.name}”?`) && remove.mutate(selected.id)}><Icon name="trash" size={13} /></button>}
        </>
      ) : (
        <>
          <input className="input" autoFocus placeholder="Preset name" value={naming} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && naming.trim()) save.mutate({ name: naming.trim() }); if (e.key === 'Escape') setNaming(null); }} />
          <button className="btn primary sm" disabled={!naming.trim() || save.isPending} onClick={() => save.mutate({ name: naming.trim() })}>Save</button>
          <button className="btn ghost sm" onClick={() => setNaming(null)}>Cancel</button>
        </>
      )}
    </div>
  );
}
