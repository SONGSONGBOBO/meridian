import { useEffect, useState } from 'react';
import type { ShareDevice } from '../lib/types';

// The URL fragment only carries a one-use code. Leave the device credential
// out of QR images, browser requests for the app shell and referrer headers.
export function usePairing(device: ShareDevice | null, origin: string | null, groups = false) {
  const [revision, setRevision] = useState(0);
  const [issued, setIssued] = useState<{ key: string; code: string }>();
  const [error, setError] = useState('');
  const id = device?.id;
  const key = id && origin ? [id, origin, revision].join(':') : '';
  useEffect(() => {
    if (!key) return;
    let active = true;
    let timer: number | undefined;
    setError('');
    setIssued(undefined);
    void import('@tauri-apps/api/core').then(({ invoke }) => invoke<string>('pairing_code', { id }))
      .then(code => {
        if (!active) return;
        setIssued({ key, code });
        timer = window.setTimeout(() => {
          setIssued(undefined);
          setError('二维码已过期');
        }, 300_000);
      }).catch(() => { if (active) setError('暂时无法生成二维码'); });
    return () => { active = false; window.clearTimeout(timer); };
  }, [id, key, device?.token]);
  return {
    url: key && issued?.key === key ? origin + (groups ? '/groups' : '/') + '#meridian-pair=' + issued.code : '',
    error,
    renew: () => setRevision(n => n + 1),
  };
}
