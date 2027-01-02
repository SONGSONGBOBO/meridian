import type { DeviceCopy } from './deviceStore.ts';
import type { Hit, OriginCatalog, Site } from './sources.ts';

export type WholeDirectoryProof =
  | { state: 'incomplete' }
  | { state: 'pending' }
  | { state: 'invalid' }
  | { state: 'checked'; signature: string };

export type DeviceReadingState =
  | 'explicit'
  | 'current'
  | 'unverified'
  | 'pending'
  | 'old'
  | 'unconfirmed';

export interface DeviceReadingMatch {
  associated: boolean;
  confirmed: boolean;
  state: DeviceReadingState;
  match: string;
}

const keyOf = (site: Site, book: Hit) => site.id + '|' + book.url;

function sourceWhole(copy: DeviceCopy, site: Site, book: Hit) {
  const edition = copy.edition;
  return (
    edition?.scope === 'whole' &&
    edition.siteId === site.id &&
    edition.workUrl === book.url
  );
}

function sourceWholeIssue(
  copy: DeviceCopy,
  site: Site,
  book: Hit,
  catalog: OriginCatalog,
) {
  const edition = copy.edition;
  if (!edition || edition.scope !== 'whole') return '不是整本副本';
  if (edition.siteId !== site.id || edition.workUrl !== book.url) return '不是当前站点作品';
  if (!copy.complete || copy.received !== copy.sections) return '尚未完整保存';
  if (copy.privateCopy !== site.capabilities.private) return '私密范围不同';
  if (copy.version !== site.revision) return '来源版本已变化';
  if (edition.total !== catalog.total || copy.sections !== catalog.total) return '总章数已变化';
  return undefined;
}

function editionName(copy: DeviceCopy) {
  if (!copy.edition) return '本机副本';
  return (
    [copy.edition.source, copy.edition.sheets ? '图文离线版' : '文字离线版']
      .filter(Boolean)
      .join(' · ') || '本机副本'
  );
}

export function needsWholeSignature(
  copy: DeviceCopy,
  site: Site,
  book: Hit,
  catalog: OriginCatalog,
) {
  return sourceWhole(copy, site, book) && !sourceWholeIssue(copy, site, book, catalog);
}

export function matchDeviceReading(
  copy: DeviceCopy,
  site: Site,
  book: Hit,
  catalog: OriginCatalog,
  whole: WholeDirectoryProof,
): DeviceReadingMatch {
  const associated = copy.originKey === keyOf(site, book);
  const name = editionName(copy);
  if (!sourceWhole(copy, site, book)) {
    return {
      associated,
      confirmed: associated,
      state: associated ? 'explicit' : 'unconfirmed',
      match: associated ? '已关联 · ' + name : name,
    };
  }
  const issue = sourceWholeIssue(copy, site, book, catalog);
  if (issue) {
    const prefix = issue === '尚未完整保存' ? '未核对' : '旧版';
    return {
      associated,
      confirmed: false,
      state: prefix === '旧版' ? 'old' : 'unverified',
      match: name + ' · ' + prefix + '（' + issue + '）' + (associated ? '' : ' · 尚未关联'),
    };
  }
  const suffix = associated ? '' : ' · 尚未关联';
  if (whole.state === 'incomplete') {
    return {
      associated,
      confirmed: associated,
      state: associated ? 'unverified' : 'unconfirmed',
      match: name + ' · 当前版本 · 目录未完整载入，签名未核对' + suffix,
    };
  }
  if (whole.state === 'pending') {
    return {
      associated,
      confirmed: false,
      state: associated ? 'pending' : 'unconfirmed',
      match: name + ' · 正在核对目录签名…' + suffix,
    };
  }
  if (whole.state === 'invalid') {
    return {
      associated,
      confirmed: false,
      state: 'old',
      match: name + ' · 当前目录无法组成整本' + suffix,
    };
  }
  if (copy.edition?.signature !== whole.signature) {
    return {
      associated,
      confirmed: false,
      state: 'old',
      match: name + ' · 旧版（目录签名不同）' + suffix,
    };
  }
  return {
    associated,
    confirmed: associated,
    state: associated ? 'current' : 'unconfirmed',
    match: name + (associated ? ' · 当前目录已核对' : ' · 目录相符，尚未关联'),
  };
}
