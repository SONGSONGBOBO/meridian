export const PROTOCOL_VERSION = 1;
export const ACTION_TTL_MS = 1_000;
export const MAX_ACTION_TTL_MS = 2_000;
export const MAX_FRAME_PAYLOAD_BYTES = 1_024;

export const ALLOWED_GAME_KEYS = [
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyQ',
  'KeyE',
  'KeyR',
  'KeyF',
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'KeyB',
  'KeyC',
  'KeyG',
  'KeyH',
  'KeyI',
  'KeyJ',
  'KeyK',
  'KeyL',
  'KeyM',
  'KeyN',
  'KeyO',
  'KeyP',
  'KeyT',
  'KeyU',
  'KeyV',
  'KeyX',
  'KeyY',
  'KeyZ',
  'Digit7',
  'Digit8',
  'Digit9',
  'Digit0',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'ArrowRight',
  'ArrowLeft',
  'ArrowDown',
  'ArrowUp',
  'Space',
] as const;

export type AllowedGameKey = (typeof ALLOWED_GAME_KEYS)[number];

export const ALLOWED_MOUSE_BUTTONS = ['left', 'right', 'middle'] as const;
export type AllowedMouseButton = (typeof ALLOWED_MOUSE_BUTTONS)[number];

export const ACTION_MIN_HOLD_MS = 30;
export const ACTION_MAX_HOLD_MS = 200;

export const GAME_KEY_LABELS: Record<AllowedGameKey, string> = {
  KeyW: 'W',
  KeyA: 'A',
  KeyS: 'S',
  KeyD: 'D',
  KeyQ: 'Q',
  KeyE: 'E',
  KeyR: 'R',
  KeyF: 'F',
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  Digit4: '4',
  Digit5: '5',
  Digit6: '6',
  KeyB: 'B',
  KeyC: 'C',
  KeyG: 'G',
  KeyH: 'H',
  KeyI: 'I',
  KeyJ: 'J',
  KeyK: 'K',
  KeyL: 'L',
  KeyM: 'M',
  KeyN: 'N',
  KeyO: 'O',
  KeyP: 'P',
  KeyT: 'T',
  KeyU: 'U',
  KeyV: 'V',
  KeyX: 'X',
  KeyY: 'Y',
  KeyZ: 'Z',
  Digit7: '7',
  Digit8: '8',
  Digit9: '9',
  Digit0: '0',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
  ArrowRight: '→',
  ArrowLeft: '←',
  ArrowDown: '↓',
  ArrowUp: '↑',
  Space: '空格',
};

export const MOUSE_BUTTON_LABELS: Record<AllowedMouseButton, string> = {
  left: '左键',
  right: '右键',
  middle: '中键',
};

export interface KeyTapAction {
  kind: 'keyTap';
  key: AllowedGameKey;
  holdMs: number;
}

export interface MouseClickAction {
  kind: 'mouseClick';
  button: AllowedMouseButton;
  holdMs: number;
}

export type SafeGameAction = KeyTapAction | MouseClickAction;

// Only the factory driver can resolve an observed target into this separate
// wire command. Rule files and workflow drafts never accept raw positions.
export const ABSOLUTE_MAX = 32767;
export interface PointClick extends Omit<MouseClickAction, 'kind'> {
  kind: 'pointClick';
  x: number;
  y: number;
}
export type DeviceAction = SafeGameAction | PointClick;
export type Capability = DeviceAction['kind'] | 'status' | 'heldState';

const GAME_KEY_SET = new Set<string>(ALLOWED_GAME_KEYS);
const MOUSE_BUTTON_SET = new Set<string>(ALLOWED_MOUSE_BUTTONS);
const HEX_TOKEN_PATTERN = /^[0-9a-f]{32}$/;
const SAFE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const FRAME_MAGIC = [0x4d, 0x52, 0x56, 0x31] as const;
const FRAME_HEADER_BYTES = 10;
const FRAME_TRAILER_BYTES = 4;
const FRAME_OVERHEAD_BYTES = FRAME_HEADER_BYTES + FRAME_TRAILER_BYTES;

export const FRAME_TYPE_CODES = {
  hello: 0x01,
  welcome: 0x02,
  action: 0x10,
  ack: 0x11,
  nack: 0x12,
  point: 0x13,
  status: 0x20,
} as const;

export type FrameTypeName = keyof typeof FRAME_TYPE_CODES;

export interface ProtocolFrame {
  type: FrameTypeName;
  seq: number;
  payload: Record<string, unknown>;
  crc32?: number;
  byteLength?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function boundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

export function validateSafeGameAction(value: unknown): SafeGameAction | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null;
  if (value.kind === 'keyTap') {
    if (!hasExactKeys(value, ['kind', 'key', 'holdMs'])) return null;
    if (typeof value.key !== 'string' || !GAME_KEY_SET.has(value.key)) return null;
    if (!boundedInteger(value.holdMs, ACTION_MIN_HOLD_MS, ACTION_MAX_HOLD_MS)) return null;
    return { kind: 'keyTap', key: value.key as AllowedGameKey, holdMs: value.holdMs };
  }
  if (value.kind === 'mouseClick') {
    if (!hasExactKeys(value, ['kind', 'button', 'holdMs'])) return null;
    if (typeof value.button !== 'string' || !MOUSE_BUTTON_SET.has(value.button)) return null;
    if (!boundedInteger(value.holdMs, ACTION_MIN_HOLD_MS, ACTION_MAX_HOLD_MS)) return null;
    return {
      kind: 'mouseClick',
      button: value.button as AllowedMouseButton,
      holdMs: value.holdMs,
    };
  }
  return null;
}

export function validatePointClick(value: unknown): PointClick | null {
  if (!isRecord(value) || !hasExactKeys(value, ['kind', 'button', 'holdMs', 'x', 'y']) ||
      value.kind !== 'pointClick' || typeof value.button !== 'string' || !MOUSE_BUTTON_SET.has(value.button) ||
      !boundedInteger(value.holdMs, ACTION_MIN_HOLD_MS, ACTION_MAX_HOLD_MS) ||
      !boundedInteger(value.x, 0, ABSOLUTE_MAX) || !boundedInteger(value.y, 0, ABSOLUTE_MAX)) return null;
  return { kind: 'pointClick', button: value.button as AllowedMouseButton, holdMs: value.holdMs, x: value.x, y: value.y };
}

export function describeSafeAction(action: SafeGameAction): string {
  if (action.kind === 'keyTap') {
    return `单次轻触 ${GAME_KEY_LABELS[action.key]}（${action.holdMs} ms）`;
  }
  return `当前指针位置单击 ${MOUSE_BUTTON_LABELS[action.button]}（${action.holdMs} ms）`;
}

export function actionSignature(action: SafeGameAction): string {
  if (action.kind === 'keyTap') return `keyTap:${action.key}:${action.holdMs}`;
  return `mouseClick:${action.button}:${action.holdMs}`;
}

export function createAllowlistAction(kind: 'keyTap' | 'mouseClick'): SafeGameAction {
  return kind === 'keyTap'
    ? { kind: 'keyTap', key: 'KeyW', holdMs: 60 }
    : { kind: 'mouseClick', button: 'left', holdMs: 60 };
}

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

const CRC32_TABLE = buildCrcTable();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function frameTypeFromCode(code: number): FrameTypeName | null {
  for (const [name, value] of Object.entries(FRAME_TYPE_CODES)) {
    if (value === code) return name as FrameTypeName;
  }
  return null;
}

function writeUint16(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 8) & 0xff;
  target[offset + 1] = value & 0xff;
}

function readUint16(source: Uint8Array, offset: number): number {
  return (source[offset] << 8) | source[offset + 1];
}

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readUint32(source: Uint8Array, offset: number): number {
  return (
    ((source[offset] << 24) >>> 0) |
    (source[offset + 1] << 16) |
    (source[offset + 2] << 8) |
    source[offset + 3]
  ) >>> 0;
}

export function validateActionFramePayload(frame: ProtocolFrame): string | null {
  const payload = frame.payload;
  if (!hasExactKeys(payload, [
    'protocol',
    'session',
    'seq',
    'token',
    'issuedAt',
    'notAfter',
    'action',
  ])) {
    return '动作帧包含未允许字段';
  }
  if (payload.protocol !== PROTOCOL_VERSION) return '协议版本不匹配';
  if (typeof payload.session !== 'string' || !SAFE_NAME_PATTERN.test(payload.session)) {
    return '会话标识无效';
  }
  if (!boundedInteger(payload.seq, 1, 0xffff) || payload.seq !== frame.seq) return '动作序号无效';
  if (typeof payload.token !== 'string' || !HEX_TOKEN_PATTERN.test(payload.token)) {
    return '一次性令牌无效';
  }
  if (!Number.isFinite(payload.issuedAt) || !Number.isFinite(payload.notAfter)) {
    return '动作时间无效';
  }
  const issuedAt = payload.issuedAt as number;
  const notAfter = payload.notAfter as number;
  if (notAfter <= issuedAt || notAfter - issuedAt > MAX_ACTION_TTL_MS) {
    return '动作有效期超过限制';
  }
  const valid = frame.type === 'point' ? validatePointClick(payload.action) : validateSafeGameAction(payload.action);
  if (!valid) return '动作不在受限白名单内';
  return null;
}

export function validateFramePayload(frame: ProtocolFrame): string | null {
  const payload = frame.payload;
  if (frame.type === 'action' || frame.type === 'point') return validateActionFramePayload(frame);
  if (frame.type === 'status') {
    if (!hasExactKeys(payload, ['protocol', 'session', 'state']) || payload.protocol !== PROTOCOL_VERSION ||
        typeof payload.session !== 'string' || !SAFE_NAME_PATTERN.test(payload.session) ||
        !boundedInteger(frame.seq, 1, 0xffff) ||
        (payload.state !== 'ready' && payload.state !== 'busy' && payload.state !== 'fault')) {
      return '设备状态无效';
    }
    return null;
  }
  if (frame.type === 'hello') {
    if (!hasExactKeys(payload, ['protocol', 'session', 'nonce', 'capabilities'])) {
      return '握手帧包含未允许字段';
    }
    if (payload.protocol !== PROTOCOL_VERSION) return '协议版本不匹配';
    if (typeof payload.session !== 'string' || !SAFE_NAME_PATTERN.test(payload.session)) {
      return '会话标识无效';
    }
    if (typeof payload.nonce !== 'string' || !HEX_TOKEN_PATTERN.test(payload.nonce)) {
      return '随机数无效';
    }
    if (!Array.isArray(payload.capabilities) || payload.capabilities.length === 0) {
      return '能力列表为空';
    }
    if (!payload.capabilities.every((item) => item === 'keyTap' || item === 'mouseClick' || item === 'pointClick')) {
      return '包含未允许能力';
    }
    return null;
  }
  if (frame.type === 'welcome') {
    if (!hasExactKeys(payload, ['protocol', 'session', 'nonce', 'device', 'firmware', 'capabilities'])) {
      return '握手应答包含未允许字段';
    }
    if (payload.protocol !== PROTOCOL_VERSION) return '协议版本不匹配';
    if (typeof payload.session !== 'string' || !SAFE_NAME_PATTERN.test(payload.session)) {
      return '会话标识无效';
    }
    if (typeof payload.nonce !== 'string' || !HEX_TOKEN_PATTERN.test(payload.nonce)) {
      return '随机数无效';
    }
    if (typeof payload.device !== 'string' || !SAFE_NAME_PATTERN.test(payload.device)) {
      return '设备标识无效';
    }
    if (typeof payload.firmware !== 'string' || !SAFE_NAME_PATTERN.test(payload.firmware)) {
      return '固件标识无效';
    }
    if (!Array.isArray(payload.capabilities) || payload.capabilities.length === 0) {
      return '能力列表为空';
    }
    if (!payload.capabilities.every((item) => item === 'keyTap' || item === 'mouseClick' ||
        item === 'pointClick' || item === 'status')) {
      return '包含未允许能力';
    }
    return null;
  }
  if (frame.type === 'ack' || frame.type === 'nack') {
    const expectedKeys = frame.type === 'ack'
      ? ['protocol', 'session', 'seq', 'token', 'ok']
      : ['protocol', 'session', 'seq', 'token', 'ok', 'reason'];
    if (!hasExactKeys(payload, expectedKeys)) return '应答帧包含未允许字段';
    if (payload.protocol !== PROTOCOL_VERSION) return '协议版本不匹配';
    if (typeof payload.session !== 'string' || !SAFE_NAME_PATTERN.test(payload.session)) {
      return '会话标识无效';
    }
    if (!boundedInteger(payload.seq, 1, 0xffff) || payload.seq !== frame.seq) {
      return '应答序号无效';
    }
    if (typeof payload.token !== 'string' || !HEX_TOKEN_PATTERN.test(payload.token)) {
      return '应答令牌无效';
    }
    if (frame.type === 'ack') {
      if (payload.ok !== true) return 'ACK 状态无效';
    } else {
      if (payload.ok !== false) return 'NACK 状态无效';
      if (typeof payload.reason !== 'string' || !/^[a-z_]{1,32}$/.test(payload.reason)) {
        return 'NACK 原因无效';
      }
    }
    return null;
  }
  return '未知帧类型';
}

export function encodeFrame(
  type: FrameTypeName,
  seq: number,
  payload: Record<string, unknown>,
): Uint8Array {
  if (!boundedInteger(seq, 0, 0xffff)) throw new Error('帧序号超出范围');
  const frame: ProtocolFrame = { type, seq, payload };
  const validationError = validateFramePayload(frame);
  if (validationError) throw new Error(validationError);
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  if (payloadBytes.length > MAX_FRAME_PAYLOAD_BYTES) throw new Error('帧内容过长');
  const totalLength = FRAME_OVERHEAD_BYTES + payloadBytes.length;
  const encoded = new Uint8Array(totalLength);
  encoded.set(FRAME_MAGIC, 0);
  encoded[4] = PROTOCOL_VERSION;
  encoded[5] = FRAME_TYPE_CODES[type];
  writeUint16(encoded, 6, seq);
  writeUint16(encoded, 8, payloadBytes.length);
  encoded.set(payloadBytes, FRAME_HEADER_BYTES);
  const checksum = crc32(encoded.subarray(4, FRAME_HEADER_BYTES + payloadBytes.length));
  writeUint32(encoded, FRAME_HEADER_BYTES + payloadBytes.length, checksum);
  return encoded;
}

function hasMagicAt(source: Uint8Array, offset: number): boolean {
  return (
    source[offset] === FRAME_MAGIC[0] &&
    source[offset + 1] === FRAME_MAGIC[1] &&
    source[offset + 2] === FRAME_MAGIC[2] &&
    source[offset + 3] === FRAME_MAGIC[3]
  );
}

function findMagic(source: Uint8Array, start: number): number {
  for (let offset = start; offset <= source.length - FRAME_MAGIC.length; offset += 1) {
    if (hasMagicAt(source, offset)) return offset;
  }
  return -1;
}

export function decodeFrame(bytes: Uint8Array): ProtocolFrame {
  if (bytes.length < FRAME_OVERHEAD_BYTES) throw new Error('帧长度不足');
  if (!hasMagicAt(bytes, 0)) throw new Error('帧标识无效');
  const version = bytes[4];
  if (version !== PROTOCOL_VERSION) throw new Error('协议版本不匹配');
  const type = frameTypeFromCode(bytes[5]);
  if (!type) throw new Error('未知帧类型');
  const seq = readUint16(bytes, 6);
  const payloadLength = readUint16(bytes, 8);
  if (payloadLength > MAX_FRAME_PAYLOAD_BYTES) throw new Error('帧内容过长');
  if (bytes.length !== FRAME_OVERHEAD_BYTES + payloadLength) throw new Error('帧长度不匹配');
  const expectedCrc = readUint32(bytes, FRAME_HEADER_BYTES + payloadLength);
  const actualCrc = crc32(bytes.subarray(4, FRAME_HEADER_BYTES + payloadLength));
  if (expectedCrc !== actualCrc) throw new Error('帧校验失败');
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder().decode(bytes.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + payloadLength)),
    );
  } catch {
    throw new Error('帧内容不是有效 JSON');
  }
  if (!isRecord(parsed)) throw new Error('帧内容必须是对象');
  return { type, seq, payload: parsed, crc32: actualCrc, byteLength: bytes.length };
}

export class FrameDecoder {
  buffer: Uint8Array = new Uint8Array();

  push(chunk: Uint8Array): ProtocolFrame[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const frames: ProtocolFrame[] = [];
    let offset = 0;
    while (offset < this.buffer.length) {
      const magicAt = findMagic(this.buffer, offset);
      if (magicAt < 0) {
        offset = Math.max(offset, this.buffer.length - (FRAME_MAGIC.length - 1));
        break;
      }
      offset = magicAt;
      if (this.buffer.length - offset < FRAME_HEADER_BYTES) break;
      const version = this.buffer[offset + 4];
      const type = frameTypeFromCode(this.buffer[offset + 5]);
      const payloadLength = readUint16(this.buffer, offset + 8);
      if (version !== PROTOCOL_VERSION || !type || payloadLength > MAX_FRAME_PAYLOAD_BYTES) {
        offset += 1;
        continue;
      }
      const totalLength = FRAME_OVERHEAD_BYTES + payloadLength;
      if (this.buffer.length - offset < totalLength) break;
      try {
        frames.push(decodeFrame(this.buffer.slice(offset, offset + totalLength)));
        offset += totalLength;
      } catch {
        offset += 1;
      }
    }
    this.buffer = this.buffer.slice(offset);
    return frames;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function randomProtocolHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < byteLength; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return bytesToHex(bytes);
}
