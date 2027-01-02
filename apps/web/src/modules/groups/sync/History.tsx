import { useMemo, useState } from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Empty, PageControls, SearchBox } from './Controls';
import { dateLabel, matches, safeText, type HistoryItem } from './model';

const size = 30;

export default function History({ items }: { items: HistoryItem[] }) {
  const [text, setText] = useState('');
  const [group, setGroup] = useState('');
  const [result, setResult] = useState('');
  const [index, setIndex] = useState(0);
  const history = useMemo(() => items.map(h => ({
    at: h.at, ok: h.ok, name: safeText(h.name, ''), action: safeText(h.action, '同步'),
    group: safeText(h.group, '本机'), detail: h.detail ? safeText(h.detail) : '',
  })).sort((a, b) => b.at - a.at), [items]);
  const groups = [...new Set(history.map(h => h.group))];
  const rows = history.filter(h =>
    (!text || matches([h.group, h.name, h.action, h.detail].join(' '), text))
    && (!group || h.group === group) && (!result || (result === 'ok') === h.ok));
  const page = Math.max(0, Math.min(index, Math.ceil(rows.length / size) - 1));
  return (
    <section className="sg-panel" aria-label="同步记录">
      {!items.length ? <Empty title="暂无同步记录"><p>完成发布、订阅或同步后，可在此查看处理结果。</p></Empty> : (
        <>
          <div className="gs-tools">
            <SearchBox label="搜索操作、名称或说明" value={text} set={v => { setText(v); setIndex(0); }} />
            <div className="gs-fields">
              <select aria-label="按组筛选记录" value={group} onChange={e => { setGroup(e.target.value); setIndex(0); }}>
                <option value="">全部共享组</option>
                {groups.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              <select aria-label="按结果筛选记录" value={result} onChange={e => { setResult(e.target.value); setIndex(0); }}>
                <option value="">全部结果</option>
                <option value="error">失败</option>
                <option value="ok">成功</option>
              </select>
            </div>
          </div>
          <div className="gs-total">
            <span role="status">共 {rows.length} 条记录</span>
            <PageControls page={page} set={setIndex} size={size} total={rows.length} />
          </div>
          {!rows.length && <Empty title="没有符合条件的记录">
            <Button onClick={() => { setText(''); setGroup(''); setResult(''); setIndex(0); }}>清除筛选</Button>
          </Empty>}
          <ol className="gs-history">
            {rows.slice(page * size, (page + 1) * size).map((row, i) => {
              const Icon = row.ok ? CheckCircle2 : CircleAlert;
              return (
                <li key={row.at + ':' + i}>
                  <div className={row.ok ? 'gs-success' : 'gs-danger'}><Icon size={15} />{row.ok ? '成功' : '失败'}</div>
                  <div>
                    <strong>{row.action}　{row.name}</strong>
                    <small>{row.group}{row.detail && ' · ' + row.detail}</small>
                  </div>
                  <time>{dateLabel(row.at, '时间未知')}</time>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
