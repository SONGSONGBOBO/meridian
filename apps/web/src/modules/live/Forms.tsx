import { useId, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '../../components/ui/button';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Switch } from '../../components/ui/switch';
import { useAdminAction } from './context';

interface FormProps {
  title: string;
  description: string;
  submit: string;
  close: () => void;
  save: () => void;
  children: ReactNode;
  error: string;
  busy: boolean;
  disabled?: boolean;
  danger?: boolean;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}

export function FormDialog({ title, description, submit, close, save, error, busy, disabled, danger,
  children, size = 'md' }: FormProps) {
  const id = useId();
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent size={size} showClose={!busy} className="live-dialog">
        <DialogHeader><div>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </div></DialogHeader>
        <DialogBody className={children ? undefined : 'hidden'}>
          <form id={id} autoComplete="off" onSubmit={e => {
            e.preventDefault();
            if (!busy && !disabled) save();
          }}>
            <fieldset className="live-fields" disabled={busy}>{children}</fieldset>
          </form>
        </DialogBody>
        {!!error && <p role="alert" className="live-form-error">{error}</p>}
        <DialogFooter>
          <Button disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" form={id} loading={busy} disabled={disabled}
            variant={danger ? 'destructive' : 'primary'}>{submit}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type Decision = {
  title: string;
  description: string;
  submit: string;
  success: string;
  action: (workspace: string) => Promise<unknown>;
  danger?: boolean;
};

export function Confirm({ decision, close }: { decision: Decision; close: () => void }) {
  const { busy, error, run } = useAdminAction();
  return (
    <FormDialog title={decision.title} description={decision.description} size="sm" submit={decision.submit}
      error={error} busy={busy} close={close} danger={decision.danger !== false}
      save={() => void run(decision.action, decision.success, close)}>
      {null}
    </FormDialog>
  );
}

export function SecretField({ label, value, change, placeholder, required = false, maxLength = 8192 }: {
  label: string; value: string; change: (value: string) => void;
  placeholder?: string; required?: boolean; maxLength?: number;
}) {
  const [reveal, setReveal] = useState(false);
  const id = useId();
  return (
    <div className="live-field">
      <label htmlFor={id}>{label}</label>
      <div className="live-secret">
        <Input id={id} value={value} type={reveal ? 'text' : 'password'} onChange={e => change(e.target.value)}
          autoComplete="new-password" spellCheck={false} autoCorrect="off" autoCapitalize="none"
          placeholder={placeholder} required={required} maxLength={maxLength} />
        <button type="button" aria-label={(reveal ? '隐藏' : '显示') + label}
          onClick={() => setReveal(v => !v)}>{reveal ? <EyeOff size={16} /> : <Eye size={16} />}</button>
      </div>
    </div>
  );
}

export function Toggle({ label, help, value, change }: {
  label: string; help?: string; value: boolean; change: (value: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="live-switch">
      <label htmlFor={id}><strong>{label}</strong>{help && <small>{help}</small>}</label>
      <Switch id={id} checked={value} onCheckedChange={change} />
    </div>
  );
}
