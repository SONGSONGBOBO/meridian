export type ChannelGroupKey = 'pick' | 'category' | 'rank' | 'update' | 'new' | 'external' | 'other';

export interface ChannelLike {
  id: number;
  title: string;
  kind: string;
  external?: string | null;
}

export interface ChannelGroup<T extends ChannelLike = ChannelLike> {
  key: ChannelGroupKey;
  label: string;
  items: T[];
  count: number;
}

export const channelGroupLabels: Record<ChannelGroupKey, string> = {
  pick: '推荐',
  category: '分类',
  rank: '榜单',
  update: '更新',
  new: '新书',
  external: '原站',
  other: '其他',
};

export function channelGroupKey(channel: Pick<ChannelLike, 'kind' | 'external'>): ChannelGroupKey {
  if (channel.external) return 'external';
  if (
    channel.kind === 'pick' ||
    channel.kind === 'category' ||
    channel.kind === 'rank' ||
    channel.kind === 'update' ||
    channel.kind === 'new'
  )
    return channel.kind;
  return 'other';
}

export function groupChannels<T extends ChannelLike>(channels: readonly T[]): ChannelGroup<T>[] {
  const groups = new Map<ChannelGroupKey, ChannelGroup<T>>();
  for (const channel of channels) {
    const key = channelGroupKey(channel);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: channelGroupLabels[key], items: [], count: 0 };
      groups.set(key, group);
    }
    group.items.push(channel);
    group.count = group.items.length;
  }
  return Array.from(groups.values());
}

export const CHANNEL_GROUP_MIN = 8;

export type ChannelLookup = { group: ChannelGroupKey; value: string };

// A hidden input must never filter the newly selected group.
export function channelLookupValue(group: ChannelGroup | undefined, lookup?: ChannelLookup) {
  return group && group.items.length > CHANNEL_GROUP_MIN && lookup?.group === group.key
    ? lookup.value
    : '';
}

export function shouldGroupChannels<T extends ChannelLike>(
  channels: readonly T[],
  groups: readonly ChannelGroup<T>[] = groupChannels(channels),
  minimum = CHANNEL_GROUP_MIN,
) {
  return channels.length >= minimum && groups.length > 1;
}
