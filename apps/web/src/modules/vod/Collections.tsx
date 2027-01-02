import { useRef, useState, useEffect } from 'react';
import { Clapperboard, LibraryBig, Film, LoaderCircle, Check, Globe2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogFooter,
  DialogDescription,
} from '../../components/ui/dialog';
import { problem, type VodApi } from './api';
import { blank, type Collection, type Directory } from './model';

export function Collections({
  directory,
  api,
  refresh,
}: {
  directory: Directory;
  api: VodApi;
  refresh: () => Promise<void>;
}) {
  const [open, display] = useState(false);
  const [selected, pick] = useState<string[]>([]);
  const [pending, run] = useState('');
  const [added, complete] = useState<Record<string, number>>({});
  const [errors, fail] = useState<Record<string, string>>({});
  const stop = useRef(false);
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );
  const items = directory.collections ?? [];
  if (!directory.admin || !items.length) return null;
  const exists = (s: Collection) =>
    directory.sources.some((a) => a.collectionId === s.id) || s.id in added;
  const remaining = items.filter((s) => !exists(s));
  const capacity = Math.max(0, 48 - directory.sources.length);
  const ready = remaining.filter((s) => selected.includes(s.id));
  const saved = Object.keys(added).length;
  async function send() {
    if (pending) return;
    stop.current = false;
    for (const c of ready) {
      if (stop.current) break;
      run(c.id);
      fail((values) => ({ ...values, [c.id]: '' }));
      const data = blank('subscription');
      Object.assign(data.config, { name: c.name, url: c.url, hosts: c.hosts, priority: 60 });
      try {
        const { count } = await api.save(data);
        complete((v) => ({ ...v, [c.id]: count }));
        pick((v) => v.filter((id) => id !== c.id));
      } catch (e) {
        fail((v) => ({ ...v, [c.id]: problem(e) }));
      }
    }
    await refresh();
    run('');
  }
  function close() {
    if (!pending) {
      display(false);
      pick([]);
      complete({});
      fail({});
    }
  }
  return (
    <>
      <Button className="cinema-pick-collection" onClick={() => display(true)}>
        <LibraryBig size={16} />
        公开片库
      </Button>
      <Dialog
        open={open}
        onOpenChange={(yes) => {
          if (!yes) close();
        }}
      >
        <DialogContent className="cinema-dialog" size="lg" showClose={!pending}>
          <DialogHeader>
            <div>
              <DialogTitle>选择公开片库</DialogTitle>
              <DialogDescription>
                从馆藏中精选的早期电影和动画，多为无声影像。只在确认添加后访问所选目录。默认仅本机可见。
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            <div className="cinema-collection-head">
              <button
                type="button"
                className="cinema-text"
                disabled={!!pending || !remaining.length || !capacity}
                onClick={() => pick(ready.length ? [] : remaining.slice(0, capacity).map((s) => s.id))}
              >
                {ready.length ? '清空选择' : '全选可添加项'}
              </button>
              <span>
                {pending
                  ? '正在读取 ' + items.find((s) => s.id === pending)?.name
                  : saved
                    ? '已添加 ' + saved + ' 个片库'
                    : '已选 ' + ready.length + ' 个'}
              </span>
            </div>
            <div className="cinema-collections">
              {items.map((s, i) => {
                const taken = exists(s),
                  checked = selected.includes(s.id);
                const Icon =
                  s.category === '纪录片' ? Globe2 : s.category === '动漫' ? Clapperboard : Film;
                return (
                  <label key={s.id} data-checked={checked} data-added={taken}>
                    <span className="cinema-edition" aria-hidden>
                      <Icon size={21} />
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <span className="cinema-collection-copy">
                      <strong>{s.name}</strong>
                      <small>
                        {s.category} · {s.provider}
                      </small>
                      <span>{s.description}</span>
                      {!!errors[s.id] && <span className="cinema-error">{errors[s.id]}</span>}
                    </span>
                    {taken ? (
                      <span className="cinema-collection-done">
                        <Check size={15} />
                        {added[s.id] ? added[s.id] + ' 条' : '已添加'}
                      </span>
                    ) : s.id === pending ? (
                      <LoaderCircle size={18} className="animate-spin" />
                    ) : (
                      <input
                        type="checkbox"
                        aria-label={'选择 ' + s.name}
                        checked={checked}
                        disabled={!!pending || (!checked && ready.length >= capacity)}
                        onChange={(e) =>
                          pick((current) =>
                            e.target.checked ? [...current, s.id] : current.filter((id) => id !== s.id),
                          )
                        }
                      />
                    )}
                  </label>
                );
              })}
            </div>
            <p className="cinema-hint">
              仅保存目录和播放地址。封面和影片由主机从所选馆藏按需读取，使用前请确认当地访问和使用条件。
            </p>
            <details className="cinema-host-info">
              <summary>查看访问域名</summary>
              {[...new Set(ready.flatMap((c) => [new URL(c.url).hostname, ...c.hosts]))].map((h) => (
                <p key={h}>{h}</p>
              ))}
              {!ready.length && <p>勾选片库后显示对应的目录和媒体域名。</p>}
            </details>
          </DialogBody>
          <DialogFooter>
            {pending ? (
              <Button
                onClick={() => {
                  stop.current = true;
                }}
              >
                当前项完成后停止
              </Button>
            ) : (
              <Button onClick={close}>{saved ? '完成' : '关闭'}</Button>
            )}
            <Button
              variant="primary"
              disabled={!ready.length || !!pending}
              loading={!!pending}
              onClick={() => void send()}
            >
              添加到片库
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
