import { Link } from 'react-router-dom';
import { Bookmark, BookOpen, ChevronRight, Database, Globe2, LoaderCircle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { ResultRow } from './BookTiles';
import { hitKey, type LocalCopy } from './catalogSearch';
import type { SearchResult, Work } from './sourcePolicy';
import type { CatalogItem, Choice, Hit, Site } from './sources';

function LocalCopyRow({
  copy,
  onOpen,
  state,
}: {
  copy: LocalCopy;
  onOpen: () => void;
  state?: unknown;
}) {
  const book = copy.book;
  const origin = copy.kind === 'device' ? '本机副本' : book.online ? '本机书架' : '本机导入';
  return (
    <Link className="catalog-result-row" to={'/books/' + book.id} onClick={onOpen} state={state}>
      <span className="catalog-mark" aria-hidden="true">
        <BookOpen size={15} />
      </span>
      <span className="min-w-0 flex-1">
        <strong>{book.title}</strong>
        <small>
          {origin} ·{' '}
          {[book.author, book.format?.toUpperCase(), book.online?.source].filter(Boolean).join(' · ')}
        </small>
      </span>
      <ChevronRight size={15} className="shrink-0 text-muted-foreground" />
    </Link>
  );
}

function MetadataRow({
  site,
  hit,
  badge,
  detail,
  localOnly,
  onOpen,
}: {
  site: Site;
  hit: Hit;
  badge: string;
  detail?: string;
  localOnly: boolean;
  onOpen: () => void;
}) {
  const body = (
    <>
      <span className="catalog-mark" aria-hidden="true">
        {badge === '已收录' ? <Database size={15} /> : <Bookmark size={15} />}
      </span>
      <span className="min-w-0 flex-1">
        <strong>{hit.title || '查看作品详情'}</strong>
        <small>{[badge, hit.author, site.name, detail].filter(Boolean).join(' · ')}</small>
      </span>
    </>
  );
  if (localOnly)
    return (
      <div className="catalog-result-row">
        <div className="catalog-result-body">{body}</div>
        <Button
          size="sm"
          variant="soft"
          title="将关闭仅搜本地并联网获取详情"
          onClick={onOpen}
        >
          在线查看
        </Button>
      </div>
    );
  return (
    <button type="button" className="catalog-result-row" onClick={onOpen}>
      {body}
      <ChevronRight size={15} className="shrink-0 text-muted-foreground" />
    </button>
  );
}

export type CatalogResultsProps = {
  active: boolean;
  localOnly: boolean;
  localLoading: boolean;
  localCopies: LocalCopy[];
  indexWorks: Work[];
  seedWorks: Work[];
  works: Work[];
  indexMeta: Map<string, CatalogItem>;
  errors: SearchResult[];
  cachedOnly: string[];
  localError: string;
  catalogError: string;
  localHasMore: boolean;
  localLimit: number;
  limit: number;
  jobSeen: number;
  sourceCount: number;
  page: number;
  canPage: boolean;
  liveResults: SearchResult[];
  selectedSiteId: string;
  onMoreLocal: () => void;
  onRemember: () => void;
  onChooseOnline: (choice: Choice, copies?: Choice[]) => void;
  onOpenMetadata: (choice: Choice, copies?: Choice[]) => void;
  onShowMore: () => void;
  onSearchMore: () => void;
  onPage: (page: number) => void;
};

export function CatalogResults({
  active,
  localOnly,
  localLoading,
  localCopies,
  indexWorks,
  seedWorks,
  works,
  indexMeta,
  errors,
  cachedOnly,
  localError,
  catalogError,
  localHasMore,
  localLimit,
  limit,
  jobSeen,
  sourceCount,
  page,
  canPage,
  liveResults,
  selectedSiteId,
  onMoreLocal,
  onRemember,
  onChooseOnline,
  onOpenMetadata,
  onShowMore,
  onSearchMore,
  onPage,
}: CatalogResultsProps) {
  const shownLocalCopies = localCopies.slice(0, localLimit);
  const shownIndexWorks = indexWorks.slice(0, localLimit);
  const shownSeedWorks = seedWorks.slice(0, localLimit);
  const shelfState = {
    shelf: '?view=search&return=1' + (selectedSiteId ? '&site=' + selectedSiteId : ''),
  };
  const moreLabel =
    jobSeen === 0 && liveResults.length === 0
      ? `搜索在线书源（${sourceCount}）`
      : `搜索更多书源（剩余 ${sourceCount - jobSeen}）`;
  return (
    <>
      <div role="status" className="search-status">
        {active && <LoaderCircle className="animate-spin" size={15} />}
        <strong>{localCopies.length + indexWorks.length + seedWorks.length + works.length} 项匹配</strong>
        {localCopies.length > 0 && <span>书架与副本 {localCopies.length}</span>}
        {indexWorks.length > 0 && <span>已收录 {indexWorks.length}</span>}
        {!localOnly && works.length > 0 && <span>在线 {works.length}</span>}
        {liveResults.some((result) => result.brought) && <span>已包含从原站带回的作品</span>}
        {!localOnly && jobSeen > 0 && (
          <span>
            已响应 {liveResults.filter((result) => !result.brought).length} / {jobSeen} 个书源
          </span>
        )}
        {localLoading && <span>正在读取本机书目…</span>}
        {cachedOnly.length > 0 && (
          <span>{cachedOnly.join('、')}来自已载入的栏目或本机收藏</span>
        )}
      </div>
      {localError && (
        <p role="alert" className="text-sm text-danger">
          {localError}
        </p>
      )}
      {catalogError && (
        <p role="alert" className="text-sm text-danger">
          {catalogError}
        </p>
      )}
      {shownLocalCopies.length > 0 && (
        <div className="catalog-local-section local-matches">
          <div className="catalog-section-head">
            <h3>
              <BookOpen size={15} />
              书架与副本
            </h3>
            <small>{localCopies.length} 本 · 可直接阅读</small>
          </div>
          <div className="catalog-result-list">
            {shownLocalCopies.map((copy) => (
              <LocalCopyRow
                key={copy.book.id}
                copy={copy}
                onOpen={onRemember}
                state={shelfState}
              />
            ))}
          </div>
        </div>
      )}
      {shownIndexWorks.length > 0 && (
        <div className="catalog-local-section catalog-indexed">
          <div className="catalog-section-head">
            <h3>
              <Database size={15} />
              已收录书目
            </h3>
            <small>{indexWorks.length} 项 · 仅书目信息，不含正文</small>
          </div>
          <div className="catalog-result-list">
            {shownIndexWorks.map((work) => {
              const copy = work.copies[0];
              const meta = indexMeta.get(hitKey(copy.site.id, copy.hit.url));
              const detail = [
                meta?.channelTitle,
                work.copies.length > 1 ? `等 ${work.copies.length} 个来源` : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <MetadataRow
                  key={work.key}
                  site={copy.site}
                  hit={copy.hit}
                  badge="已收录"
                  detail={detail}
                  localOnly={localOnly}
                  onOpen={() => onOpenMetadata(copy, work.copies)}
                />
              );
            })}
          </div>
        </div>
      )}
      {shownSeedWorks.length > 0 && (
        <div className="catalog-local-section">
          <div className="catalog-section-head">
            <h3>
              <Bookmark size={15} />
              本机收藏与已载入
            </h3>
            <small>{seedWorks.length} 项</small>
          </div>
          <div className="catalog-result-list">
            {shownSeedWorks.map((work) => {
              const copy = work.copies[0];
              return (
                <MetadataRow
                  key={work.key}
                  site={copy.site}
                  hit={copy.hit}
                  badge="本机收藏"
                  detail={
                    work.copies.length > 1 ? `等 ${work.copies.length} 个来源` : '已载入栏目或收藏'
                  }
                  localOnly={localOnly}
                  onOpen={() => onOpenMetadata(copy, work.copies)}
                />
              );
            })}
          </div>
        </div>
      )}
      {localHasMore && (
        <div className="catalog-more-local">
          <Button variant="soft" disabled={localLoading} onClick={onMoreLocal}>
            {localLoading ? '正在读取本机书目…' : '更多本地书目'}
          </Button>
        </div>
      )}
      {errors.length > 0 && (
        <details className="search-errors">
          <summary>{errors.length} 个书源未能返回结果</summary>
          {errors.map((result) => (
            <p key={result.site.id}>
              {result.site.name}　{result.error}
            </p>
          ))}
        </details>
      )}
      {!active &&
        !works.length &&
        !localCopies.length &&
        !indexWorks.length &&
        !seedWorks.length && (
          <p className="py-12 text-center text-muted-foreground">
            {localOnly
              ? '本机没有匹配的书目或副本，可关闭仅搜本地后在线查询。'
              : '没有匹配的作品，可更换关键词、匹配方式或书源。'}
          </p>
        )}
      {!localOnly && works.length > 0 && (
        <>
          <div className="catalog-section-head catalog-online-head">
            <h3>
              <Globe2 size={15} />
              在线结果
            </h3>
            <small>实时查询 · 跨来源合并版本</small>
          </div>
          <ul className="book-hits">
            {works.slice(0, limit).map((work) => (
              <li className="min-w-0" key={work.key}>
                <ResultRow copies={work.copies} choose={onChooseOnline} />
              </li>
            ))}
          </ul>
        </>
      )}
      {!active &&
        !localOnly &&
        (works.length > limit || jobSeen < sourceCount || canPage) && (
          <div className="reader-pager">
            {works.length > limit && <Button onClick={onShowMore}>显示更多结果</Button>}
            {jobSeen < sourceCount && (
              <Button onClick={onSearchMore}>{moreLabel}</Button>
            )}
            {canPage && (
              <>
                <Button disabled={page === 1} onClick={() => onPage(page - 1)}>
                  上一页
                </Button>
                <span>第 {page} 页</span>
                <Button
                  disabled={
                    page >= 1000 ||
                    !liveResults.some(
                      (result) => result.site.capabilities.paged && result.hits.length > 0,
                    )
                  }
                  onClick={() => onPage(page + 1)}
                >
                  下一页
                </Button>
              </>
            )}
          </div>
        )}
    </>
  );
}
