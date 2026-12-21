import { getDb, parseJson } from '../db/index.js';
import { HttpError } from '../lib/errors.js';
import { getProvider } from '../providers/registry.js';
import { keyOwner } from './keys.js';

/** Per-user settings of a provider. Today: the dollar value of one credit, for providers billing in credits. */
export interface ProviderSettings {
  usdPerCredit: number | null;
}

export function getProviderSettings(userId: string, provider: string): ProviderSettings & { defaultUsdPerCredit: number | null } {
  const row = getDb().get<{ settings_json: string }>('SELECT settings_json FROM provider_settings WHERE user_id = ? AND provider = ?', userId, provider);
  const s = parseJson<Partial<ProviderSettings>>(row?.settings_json, {});
  const adapter = getProvider(provider);
  return { usdPerCredit: typeof s.usdPerCredit === 'number' ? s.usdPerCredit : null, defaultUsdPerCredit: adapter.credits?.defaultUsdPerCredit ?? null };
}

export function setProviderSettings(userId: string, provider: string, patch: Partial<ProviderSettings>) {
  const adapter = getProvider(provider);
  if (patch.usdPerCredit !== undefined && patch.usdPerCredit !== null && !adapter.credits) {
    throw new HttpError(400, 'NOT_SUPPORTED', `${adapter.name} does not bill in credits.`);
  }
  const current = getProviderSettings(userId, provider);
  const next: ProviderSettings = { usdPerCredit: patch.usdPerCredit !== undefined ? patch.usdPerCredit : current.usdPerCredit };
  getDb().run(
    `INSERT INTO provider_settings (user_id, provider, settings_json) VALUES (?,?,?)
     ON CONFLICT(user_id, provider) DO UPDATE SET settings_json = excluded.settings_json`,
    userId, provider, JSON.stringify(next),
  );
  return getProviderSettings(userId, provider);
}

/**
 * Dollar value of one credit for this user's calls to a provider. The rate of whoever pays applies: the user, or the
 * administrator whose shared key the user borrows. Null when the provider does not bill in credits.
 */
export function usdPerCredit(userId: string, provider: string): number | null {
  const adapter = getProvider(provider);
  if (!adapter.credits) return null;
  const payer = keyOwner(userId, provider) ?? userId;
  return getProviderSettings(payer, provider).usdPerCredit ?? adapter.credits.defaultUsdPerCredit;
}
