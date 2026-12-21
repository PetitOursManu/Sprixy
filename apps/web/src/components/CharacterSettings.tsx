import { Field, Segmented } from './ui';

export type CameraAngle = 'overhead' | 'high' | 'three-quarter' | 'low';
export type Proportions = 'chibi' | 'stylized' | 'realistic';
export interface CharacterSettingsValue { height: number | null; cameraAngle: CameraAngle; proportions: Proportions }

const CAMERA: { value: CameraAngle; label: string }[] = [
  { value: 'overhead', label: 'Overhead 90°' }, { value: 'high', label: 'High 60°' }, { value: 'three-quarter', label: '3/4 45°' }, { value: 'low', label: 'Low 30°' },
];
const PROPORTIONS: { value: Proportions; label: string }[] = [
  { value: 'chibi', label: 'Chibi' }, { value: 'stylized', label: 'Stylized' }, { value: 'realistic', label: 'Realistic' },
];

/** Guided character settings: height in pixels, camera angle (top-down views) and proportions. */
export function CharacterSettings({ value, onChange, perspective }: { value: CharacterSettingsValue; onChange: (v: CharacterSettingsValue) => void; perspective: string }) {
  const heights = ['auto', '32', '48', '64'];
  const custom = value.height !== null && ![32, 48, 64].includes(value.height);
  return (
    <div className="col" style={{ gap: 10 }}>
      <Field label="Character height" hint="Height of the character in pixels; the canvas grows to hold it. Auto fills the sprite size.">
        <div className="row wrap">
          <Segmented value={value.height === null ? 'auto' : custom ? 'custom' : String(value.height)} onChange={(v) => onChange({ ...value, height: v === 'auto' ? null : v === 'custom' ? value.height ?? 40 : Number(v) })}
            options={[...heights.map((h) => ({ value: h, label: h === 'auto' ? 'Auto' : `${h} px` })), { value: 'custom', label: 'Custom' }]} />
          {custom && <input className="input mono" style={{ width: 80 }} type="number" min={8} max={256} value={value.height ?? 40} onChange={(e) => onChange({ ...value, height: Math.max(8, Math.min(256, Number(e.target.value) || 8)) })} />}
        </div>
      </Field>
      {(perspective === 'top-down' || perspective === 'three-quarter') && (
        <Field label="Camera angle"><Segmented value={value.cameraAngle} onChange={(v) => onChange({ ...value, cameraAngle: v })} options={CAMERA} /></Field>
      )}
      <Field label="Proportions"><Segmented value={value.proportions} onChange={(v) => onChange({ ...value, proportions: v })} options={PROPORTIONS} /></Field>
    </div>
  );
}
