import { useEffect, useRef, useState } from 'react';
import { Layers, Search as SearchIcon, Square } from 'lucide-react';
import { combine, message, search } from './api';
import { compatible, type Catalog, type Matches } from './model';

const template = JSON.stringify(
  {
    sources: [
      {
        name: '示例片库',
        list: [
          {
            vod_name: '花朵',
            vod_total: 1,
            vod_play_url: '第1集$https://developer.mozilla.org/shared-assets/videos/flower.mp4',
          },
        ],
      },
    ],
  },
  null,
  2,
);

export function Search({ hidden, open }: { hidden: boolean; open: (b: Catalog) => void }) {
  const [sample, setSample] = useState(true);
  const [config, setConfig] = useState(template);
  const [keyword, setKeyword] = useState('色彩');
  const [matches, setMatches] = useState<Matches>();
  const [picks, pick] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const pending = useRef<AbortController | null>(null);
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setWorking(false);
  }
  function reset() {
    cancel();
    pick([]);
    setError('');
    setMatches(undefined);
  }
  useEffect(() => () => pending.current?.abort(), []);
  async function run(doMerge = false) {
    if (!doMerge) reset();
    setError('');
    const task = (pending.current = new AbortController());
    setWorking(true);
    try {
      if (doMerge && matches) {
        const catalog = await combine(matches.id, picks, task.signal);
        if (!task.signal.aborted) open(catalog);
      } else {
        const data = await search(sample ? '@sample' : config, keyword.trim(), task.signal);
        if (!task.signal.aborted) setMatches(data);
      }
    } catch (e) {
      if (!task.signal.aborted) setError(message(e));
    } finally {
      if (task === pending.current) cancel();
    }
  }

  if (hidden) return null;
  return (
    <div className="vod-search">
      <div className="vod-overview">
        <h2>聚合搜索</h2>
        <label className="vod-field">
          片库
          <select
            value={sample ? 'sample' : 'custom'}
            disabled={working}
            onChange={(e) => {
              const useSample = e.target.value === 'sample';
              reset();
              setSample(useSample);
              setKeyword(useSample ? '色彩' : '花朵');
            }}
          >
            <option value="sample">本机示例 · 两个片库</option>
            <option value="custom">自定义 JSON</option>
          </select>
        </label>
      </div>
      {sample ? (
        <p className="vod-help">
          示例将同一部四集测试片分到两个片库，另有一部同名的单集版本。可试着合并两份 2027 版片单。
        </p>
      ) : (
        <label className="vod-field">
          片库配置
          <textarea
            rows={7}
            maxLength={327680}
            value={config}
            disabled={working}
            autoComplete="off"
            spellCheck="false"
            onChange={(e) => {
              reset();
              setConfig(e.target.value);
            }}
          />
          <span className="vod-help">
            支持本地详情列表和最多 6 个已授权的 HTTPS CMS
            接口。搜索时只向配置中的接口发送片名，读取首页同站媒体。
          </span>
        </label>
      )}
      <form
        className="vod-query"
        onSubmit={(e) => {
          e.preventDefault();
          if (!working) void run();
        }}
      >
        <input
          type="search"
          maxLength={64}
          aria-label="搜索片名"
          autoComplete="off"
          value={keyword}
          disabled={working}
          placeholder="输入完整片名或关键词"
          onChange={(e) => {
            reset();
            setKeyword(e.target.value);
          }}
        />
        {working ? (
          <button type="button" className="vod-action" onClick={cancel}>
            <Square size={14} />
            停止
          </button>
        ) : (
          <button className="vod-action primary" type="submit" disabled={!keyword.trim()}>
            <SearchIcon size={15} />
            搜索片库
          </button>
        )}
      </form>
      {error && <p role="alert">{error}</p>}
      {matches && (
        <>
          <p className="vod-help" role="status">
            {matches.hits.length} 条匹配
            {matches.failed > 0 ? '，' + matches.failed + ' 个片库未响应或配置有误' : ''}
            {matches.ignored > 0 ? '，另有 ' + matches.ignored + ' 部作品缺少可用地址或编号不符' : ''}
          </p>
          {matches.hits.map((h, i) => {
            const chosen = picks.includes(i);
            const mismatch = !chosen && picks.length > 0 && !compatible(matches.hits[picks[0]], h);
            return (
              <label key={i} className="vod-hit" data-picked={chosen} data-blocked={mismatch}>
                <input
                  type="checkbox"
                  checked={chosen}
                  disabled={working || mismatch || (!chosen && picks.length >= 6)}
                  onChange={() => pick(chosen ? picks.filter((n) => n !== i) : [...picks, i])}
                />
                <span>
                  <strong>{h.title}</strong>
                  <small>
                    {h.source}
                    {h.edition ? ' · ' + h.edition : ''}
                  </small>
                </span>
                <small>
                  {mismatch ? '版本或编号不符' : h.available + ' / ' + (h.total ?? '?') + ' 集有线路'}
                </small>
              </label>
            );
          })}
          {matches.hits.length > 0 && (
            <div className="vod-controls">
              <span className="vod-help">先选的片库优先，最多合并 6 份。</span>
              <span className="vod-spacer" />
              <button
                className="vod-action primary"
                onClick={() => void run(true)}
                disabled={working || !picks.length}
              >
                <Layers size={16} />
                {picks.length > 1 ? '确认同版并合并' : '打开片单'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
