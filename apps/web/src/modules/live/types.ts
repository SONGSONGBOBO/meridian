export type SourceKind = 'list' | 'subscription' | 'guide' | 'xtream';
export type Share = 'private' | 'selected' | 'all';

export interface Source {
  id: string;
  name: string;
  kind: SourceKind;
  url?: string;
  refreshHours: number;
  updatedAt: number;
  error: string;
  enabled: boolean;
  share: Share;
  devices: string[];
  direct: boolean;
  lan: boolean;
  count: number;
}

export type SourceInput = Omit<Source, 'id' | 'count' | 'error' | 'updatedAt'> & {
  text?: string;
  username?: string;
  password?: string;
};

export interface Line {
  id: string;
  name: string;
  protocol: string;
  sourceId: string;
  enabled?: boolean;
  managed?: boolean;
  // Only available to editors. The browser player never consumes these fields.
  url?: string;
  catchup?: string;
}

export interface Channel {
  id: string;
  name: string;
  number: number;
  group: string;
  tvgId: string;
  logo: string;
  logoUrl?: string;
  lines: Line[];
}

export interface ChannelInput {
  name: string;
  number: number;
  group: string;
  tvgId: string;
  logoUrl: string;
  lines: { id?: string; sourceId: string; name: string; url: string; catchup?: string }[];
}

export interface Program {
  title: string;
  start: number;
  end: number;
  description: string;
  catchup: boolean;
}

export interface Recording {
  id: string;
  channelId: string;
  title: string;
  start: number;
  end: number;
  status: 'scheduled' | 'recording' | 'ready' | 'failed' | 'cancelled';
  error: string;
  actualEnd?: number;
  bytes?: number;
}

export type Schedule = Pick<Recording, 'title' | 'channelId' | 'start' | 'end'> & { lineId?: string };

export interface Settings {
  software: boolean;
  encoder: 'auto' | 'nvenc' | 'qsv' | 'amf' | 'videotoolbox' | 'vaapi';
  timeshiftMinutes: number;
  recordLimitGiB: number;
}

export interface Catalog {
  admin: boolean;
  workspaceId: string;
  channels: Channel[];
  sources: Source[];
  recordings: Recording[];
  devices: { id: string; name: string }[];
  settings: Settings;
  ffmpeg: boolean;
}

export type Mode = 'auto' | 'proxy' | 'remux' | 'audio' | 'hardware' | 'software' | 'timeshift';
export type PlayRequest = { recordingId: string } | {
  channelId: string;
  lineId: string;
  mode: Mode;
  start?: number;
  end?: number;
};

export interface Ticket {
  sessionId: string;
  path: string;
  mode: string;
  format: 'mp4' | 'hls';
  encoder?: string;
}

export interface Probe {
  ok: boolean;
  message: string;
  elapsedMs: number;
  codec?: string;
  width?: number;
  height?: number;
}

export type ExportFormat = 'm3u' | 'txt' | 'json';
