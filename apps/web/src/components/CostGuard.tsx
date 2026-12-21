import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { ApiError, post, type Generation } from '../api';
import { Field, Modal } from './ui';

/**
 * Starting a job whose price is unknown (an added model without a published price, some OpenRouter models) needs a
 * ceiling: the most you accept to pay. It counts against your budgets and is recorded as the cost if the provider
 * reports none. This provider asks for it when the server answers COST_UNKNOWN, then retries with `maxCostUsd`.
 */

/** Start a job (or any endpoint that starts paid work, e.g. a series); null when the user cancels. */
type Start = <T = Generation>(spec: Record<string, unknown>, path?: string) => Promise<T | null>;

const Ctx = createContext<Start>((spec, path = '/api/v1/generations') => post(path, spec));

interface Pending { breakdown: string; resolve: (cap: number | null) => void }

export function CostGuardProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [cap, setCap] = useState('0.10');

  const start = useCallback(async <T,>(spec: Record<string, unknown>, path = '/api/v1/generations'): Promise<T | null> => {
    try {
      return await post<T>(path, spec);
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'COST_UNKNOWN') throw e;
      const breakdown = (e.details as { estimate?: { breakdown?: string } } | undefined)?.estimate?.breakdown ?? e.message;
      const chosen = await new Promise<number | null>((resolve) => setPending({ breakdown, resolve }));
      setPending(null);
      if (chosen === null) return null;
      return post<T>(path, { ...spec, maxCostUsd: chosen });
    }
  }, []) as Start;

  const value = Number(cap);
  const valid = Number.isFinite(value) && value > 0 && value <= 10_000;
  return (
    <Ctx.Provider value={start}>
      {children}
      {pending && (
        <Modal
          title="Price unknown"
          onClose={() => pending.resolve(null)}
          footer={(
            <>
              <button className="btn" onClick={() => pending.resolve(null)}>Cancel</button>
              <button className="btn primary" disabled={!valid} onClick={() => pending.resolve(value)}>Run with this limit</button>
            </>
          )}
        >
          <p className="small">The provider does not publish a price Sprixy can compute for this job{pending.breakdown ? ` (${pending.breakdown})` : ''}.</p>
          <p className="small muted">Set the most you accept to pay. It counts against your budgets now, and is recorded as the cost if the provider does not report the real one.</p>
          <Field label="Maximum for this job (USD)">
            <input className="input mono" type="number" min="0.001" step="0.01" value={cap} onChange={(e) => setCap(e.target.value)} autoFocus />
          </Field>
        </Modal>
      )}
    </Ctx.Provider>
  );
}

/** Start a job, asking for a cost ceiling when the price is unknown. Resolves to null when the user cancels. */
export function useStartJob(): Start {
  return useContext(Ctx);
}
