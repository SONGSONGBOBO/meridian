import { Shuffle } from 'lucide-react';
import { validTime } from './timing.ts';
import './time-field.css';

interface Props {
  label: string;
  low: number;
  high?: number;
  min: number;
  max: number;
  change: (low: number, high?: number) => void;
  random?: boolean;
}

/** A fixed duration stays a single input. Switching back to fixed preserves the lower endpoint. */
export function TimeField({label,low,high,min,max,change,random=true}: Props) {
  const ranged = high !== undefined;
  const invalid = !validTime(low, high, min, max);
  function toggle() {
    if (ranged) return change(low);
    const upper = Math.min(max, low + Math.max(10, Math.ceil(low / 4)));
    change(low, upper);
  }
  return <div className="vp-duration" role="group" aria-label={label}>
    <label>{label} ms
      <input type="number" min={min} max={max} step={1} value={Number.isFinite(low)? low : ''}
        aria-invalid={invalid} aria-label={ranged ? label+'下限 ms' : label+' ms'}
        onChange={e=>change(e.currentTarget.valueAsNumber, high)} />
    </label>
    {ranged && <>
      <span aria-hidden="true">至</span>
      <input type="number" min={min} max={max} step={1} value={Number.isFinite(high)? high : ''}
        aria-invalid={invalid} aria-label={label+'上限 ms'}
        onChange={e=>change(low, e.currentTarget.valueAsNumber)} />
    </>}
    {random && <button type="button" aria-pressed={ranged} aria-label={'随机'+label}
      title={ranged?'切回固定值，保留下限':'为每次动作在上下限之间抽取整数毫秒'}
      disabled={!ranged && !validTime(low, undefined, min, max)}
      onClick={toggle}><Shuffle size={13} aria-hidden="true"/>随机</button>}
  </div>;
}
