import { useEffect, useRef, useState } from 'react';
import { FileUp, Download } from 'lucide-react';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogDescription,
} from '../../components/ui/dialog';
import { Textarea } from '../../components/ui/textarea';
import { candidates, type Candidate } from './batch';
import { problem, type VodApi } from './api';
import type { Directory } from './model';

type Props = { api: VodApi; directory: Directory; changed: (s: string) => void; blocked: boolean };
export function Transfer({ api, directory, changed, blocked }: Props) {
  const [mode, open] = useState<'import' | 'export'>();
  const [value, edit] = useState('');
  const [list, setList] = useState<Candidate[]>();
  const [selection, pick] = useState<number[]>([]);
  const [working, work] = useState(false);
  const [saved, mark] = useState<number[]>([]);
  const [status, say] = useState('');
  const [problemRows, errors] = useState<Record<number, string>>({});
  const stop = useRef(false);
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );
  const capacity = 48 - directory.sources.length;
  const parse = (text: string) => {
    edit(text);
    say('');
    setList(undefined);
    errors({});
    pick([]);
    try {
      const rows = candidates(
        text,
        directory.sources.map((s) => s.name),
      );
      // Restore only a locally defined, exact catalogue preset. Imported
      // allowlists remain ignored. Remote rows always require opt-in.
      for (const row of rows) {
        const cfg = row.draft?.config;
        if (!cfg || cfg.kind !== 'subscription') continue;
        const known = directory.collections?.find((s) => s.url === cfg.url);
        if (known) {
          cfg.hosts = [...known.hosts];
          row.detail += ' · 公开片库 · ' + known.hosts.join('、');
        }
      }
      setList(rows);
      // No network access until the operator explicitly selects and imports.
      pick(
        rows
          .filter((r) => r.draft?.config.kind === 'inline')
          .slice(0, capacity)
          .map((r) => r.number),
      );
    } catch (e) {
      say(e instanceof Error ? e.message : '请检查配置文件');
    }
  };
  const close = () => {
    if (working) return;
    if (saved.length) changed('已添加 ' + saved.length + ' 个来源');
    mark([]);
    edit('');
    open(undefined);
    setList(undefined);
    pick([]);
    say('');
    errors({});
  };
  async function file(f?: File) {
    if (!f) return;
    work(true);
    try {
      if (f.size > 4194304) throw new Error();
      parse(new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()));
    } catch {
      say('请选择不超过 4 MiB 的 UTF-8 JSON 配置。');
    } finally {
      work(false);
    }
  }
  async function submit() {
    if (working) return;
    work(true);
    stop.current = false;
    if (mode === 'export') {
      try {
        const sources = [];
        for (const s of directory.sources) {
          const data = await api.edit(s.id, new AbortController().signal);
          if (s.version !== data.version) throw Error();
          const { name, kind, priority, url, lan } = data.config;
          if (lan) continue;
          sources.push({ name, kind, priority, ...(kind === 'inline' ? { text: data.text } : { url }) });
        }
        if (!sources.length) {
          say('没有可导出的公网或本地片单来源。');
          return;
        }
        const text = JSON.stringify({ sources }, null, 2);
        const blob = new Blob([text], { type: 'application/json' });
        if (blob.size > 4194304) {
          say('配置超过 4 MiB。请单独保管原始大文件。');
          return;
        }
        const link = document.createElement('a');
        link.download = 'Meridian-影视源.json';
        link.href = URL.createObjectURL(blob);
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 1200);
        say(
          '已导出 ' +
            sources.length +
            ' 个来源，跳过 ' +
            (directory.sources.length - sources.length) +
            ' 个内网来源。',
        );
      } catch {
        say('导出失败，请刷新来源列表后重试。');
      } finally {
        work(false);
      }
      return;
    }
    const items =
      list?.filter((r) => r.draft && selection.includes(r.number) && !saved.includes(r.number)) ?? [];
    const done = [...saved];
    let failures = 0;
    for (const [i, item] of items.entries()) {
      if (stop.current) break;
      say('正在检查并保存 ' + (i + 1) + ' / ' + items.length + ' · ' + item.name);
      try {
        await api.save(item.draft!);
        done.push(item.number);
        mark([...done]);
        pick((current) => current.filter((x) => x !== item.number));
      } catch (e) {
        failures++;
        errors((old) => ({ ...old, [item.number]: problem(e) }));
      }
    }
    work(false);
    say(
      (stop.current ? '已停止。' : '') +
        '本次成功 ' +
        (done.length - saved.length) +
        ' 项，失败 ' +
        failures +
        ' 项。已保存的来源不会被重试。',
    );
  }
  return (
    <>
      <Button disabled={blocked || !directory.sources.length} onClick={() => open('export')}>
        <Download size={14} />
        导出配置
      </Button>
      <Button disabled={blocked || capacity === 0} onClick={() => open('import')}>
        <FileUp size={14} />
        批量导入
      </Button>
      {mode && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) close();
          }}
        >
          <DialogContent
            size={mode === 'import' ? 'lg' : 'md'}
            className="cinema-dialog"
            showClose={!working}
          >
            <DialogHeader>
              <div>
                <DialogTitle>{mode === 'import' ? '批量导入影视源' : '导出影视源配置'}</DialogTitle>
                <DialogDescription>
                  {mode === 'import'
                    ? '先在本机检查配置，再选择要保存的片库。新增来源仅本机可见。'
                    : '导出的 JSON 含片单内容和原始网址，可能包含私密参数。请妥善保管。'}
                </DialogDescription>
              </div>
            </DialogHeader>
            <DialogBody>
              {mode === 'import' && !list && (
                <div className="cinema-fields">
                  <label>
                    来源配置
                    <Textarea
                      rows={7}
                      aria-label="来源配置"
                      spellCheck={false}
                      autoComplete="off"
                      placeholder={
                        '{"sources":[{"name":"片库","endpoint":"https://media.example.org/api.php/provide/vod/"}]}'
                      }
                      value={value}
                      onChange={(e) => edit(e.target.value)}
                    />
                  </label>
                  <div className="cinema-line">
                    <label className="cinema-upload">
                      <FileUp size={14} />
                      选择 JSON 文件
                      <input
                        type="file"
                        accept=".json"
                        onChange={(e) => {
                          void file(e.target.files?.[0]);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                  <p className="cinema-hint">
                    支持 sources 列表、验证版片库和 sites 中的标准 CMS
                    接口。脚本、插件、内网配置和账号不会导入。
                  </p>
                </div>
              )}
              {mode === 'export' && (
                <p>
                  包含来源名称、类型、优先级、公开服务地址或自建片单。跳过指定内网的来源，不导出设备授权、额外媒体域名、播放历史或临时会话。
                </p>
              )}
              {mode === 'import' && list && (
                <>
                  <div className="cinema-line">
                    <strong>
                      已选 {selection.length} / {list.length}
                    </strong>
                    <span />
                    <Button
                      size="sm"
                      disabled={working}
                      onClick={() =>
                        pick(
                          selection.length
                            ? []
                            : list
                                .filter((r) => r.draft && !saved.includes(r.number))
                                .slice(0, capacity - saved.length)
                                .map((r) => r.number),
                        )
                      }
                    >
                      {selection.length ? '取消选择' : '选择可导入项'}
                    </Button>
                  </div>
                  <p className="cinema-hint">保存时会依次访问选中的远程目录。只选择你信任的来源。</p>
                  <div className="cinema-versions">
                    {list.map((row) => (
                      <div
                        key={row.number}
                        className="cinema-version"
                        data-chosen={selection.includes(row.number)}
                      >
                        <label>
                          <input
                            type="checkbox"
                            checked={selection.includes(row.number)}
                            disabled={
                              !row.draft ||
                              working ||
                              saved.includes(row.number) ||
                              (!selection.includes(row.number) &&
                                selection.length + saved.length >= capacity)
                            }
                            onChange={(e) =>
                              pick(
                                e.target.checked
                                  ? [...selection, row.number]
                                  : selection.filter((v) => v !== row.number),
                              )
                            }
                          />
                          <span>
                            <strong>{row.name}</strong>
                            <small>
                              {saved.includes(row.number)
                                ? '已保存'
                                : row.reason || problemRows[row.number] || row.detail}
                            </small>
                          </span>
                        </label>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {status && (
                <p className="cinema-hint mt-3" role="status">
                  {status}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button onClick={close} disabled={working}>
                {saved.length ? '完成' : '关闭'}
              </Button>
              {mode === 'import' && !list ? (
                <Button
                  variant="primary"
                  onClick={() => parse(value)}
                  disabled={working || !value.trim()}
                >
                  检查配置
                </Button>
              ) : working && mode === 'import' ? (
                <Button
                  onClick={() => {
                    stop.current = true;
                    say('当前项处理完后停止。');
                  }}
                >
                  停止导入
                </Button>
              ) : (
                <Button
                  variant="primary"
                  onClick={() => void submit()}
                  disabled={working || (mode === 'import' && !selection.length)}
                  loading={working}
                >
                  {mode === 'import' ? '导入选中项' : '确认导出'}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
