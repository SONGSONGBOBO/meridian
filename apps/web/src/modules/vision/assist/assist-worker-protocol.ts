import type {
  ParsedYoloLabel,
  RgbPatch,
  TemplateMatch,
} from './assist-types.ts';

export interface MatchWorkerRequest {
  id: number;
  kind: 'match';
  template: RgbPatch;
  search: RgbPatch;
  padX: number;
  padY: number;
  threshold: number;
}

export interface ParseWorkerRequest {
  id: number;
  kind: 'parse';
  text: string;
  classCount: number;
}

export type AssistWorkerRequest = MatchWorkerRequest | ParseWorkerRequest;

export interface MatchWorkerResponse {
  id: number;
  kind: 'match';
  ok: true;
  result: TemplateMatch;
}

export interface ParseWorkerResponse {
  id: number;
  kind: 'parse';
  ok: true;
  result: ParsedYoloLabel;
}

export interface WorkerErrorResponse {
  id: number;
  ok: false;
  error: string;
}

export type AssistWorkerResponse =
  | MatchWorkerResponse
  | ParseWorkerResponse
  | WorkerErrorResponse;
