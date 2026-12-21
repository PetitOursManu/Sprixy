import { Link } from 'react-router-dom';
import type { Capability, Model } from '../api';
import { useModels, useProviders } from '../hooks';
import { Meter } from './ui';

export function priceLabel(m: Model): string {
  const p = m.pricing;
  if (p.unit === 'megapixel') return `$${p.usd}/MP${p.loraUsd && p.loraUsd !== p.usd ? ` · LoRA $${p.loraUsd}/MP` : ''}`;
  if (p.unit === 'second') return p.perResolution ? Object.entries(p.perResolution).map(([r, v]) => `${r} $${v}/s`).join(' · ') : `$${p.usd}/s`;
  if (p.unit === 'step') return `$${(p.usd * 1000).toFixed(2)} / 1000 steps`;
  if (p.unit === 'token') return p.usd ? `≈ $${(p.usd * 1290).toFixed(4)}/image` : 'cost reported after run';
  if (p.unit === 'unknown') return p.usd ? p.note ?? 'price per run unknown' : 'price unknown';
  return `$${p.usd}/${p.unit}`;
}

/** Model selector showing provider, price, quality & speed; unavailable models (no key) are flagged. */
export function ModelPicker({ capability, alsoCapability, value, onChange, allowDefault = true }: {
  capability: Capability;
  alsoCapability?: Capability;
  value: string | undefined;
  onChange: (id: string | undefined) => void;
  allowDefault?: boolean;
}) {
  const a = useModels(capability);
  const b = useModels(alsoCapability ?? capability);
  const all = [...(a.data?.items ?? []), ...(alsoCapability ? b.data?.items ?? [] : [])].filter((m, i, arr) => arr.findIndex((x) => x.id === m.id) === i);
  const providers = useProviders();
  const providerName = (id: string) => providers.data?.items.find((p) => p.id === id)?.name ?? id;
  // One group per provider: curated models first; discovered models only when you can use them.
  const groups = [...new Set(all.map((m) => m.provider))].map((provider) => ({
    provider,
    models: [...all.filter((m) => m.provider === provider && !m.dynamic), ...all.filter((m) => m.provider === provider && m.dynamic && m.available)],
  })).filter((g) => g.models.length > 0);
  const def = a.data?.defaults[capability];
  const selected = all.find((m) => m.id === (value ?? def));
  return (
    <div className="col" style={{ gap: 6 }}>
      <select className="select" value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
        {allowDefault && <option value="">Project / default ({all.find((m) => m.id === def)?.name ?? def})</option>}
        {groups.map((g) => (
          <optgroup key={g.provider} label={providerName(g.provider)}>
            {g.models.map((m) => <option key={m.id} value={m.id}>{m.name}{m.size && !m.name.includes(m.size) ? ` (${m.size})` : ''}{m.custom ? ' (added)' : ''}{m.available ? '' : ' — no key'} · {priceLabel(m)}</option>)}
          </optgroup>
        ))}
      </select>
      {selected && (
        <div className="row small muted wrap" style={{ gap: 10 }}>
          <span className="chip">{providerName(selected.provider)}</span>
          {selected.size && <span className="chip mono">{selected.size}</span>}
          <span className="row" style={{ gap: 4 }}>quality <Meter value={selected.quality} /></span>
          <span className="row" style={{ gap: 4 }}>speed <Meter value={selected.speed} /></span>
          <span className="cost">{priceLabel(selected)}</span>
          {!selected.available && <Link to="/settings">Add a {providerName(selected.provider)} key →</Link>}
        </div>
      )}
      {selected?.description && <div className="small muted">{selected.description}</div>}
    </div>
  );
}
