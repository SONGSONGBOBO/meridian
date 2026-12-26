export interface FileEditState {
  busy: boolean;
  loadingContent: boolean;
  isDelete: boolean;
  isEdit: boolean;
  version: string | null;
  name: string;
}

export function canSubmitFile(state: FileEditState): boolean {
  if (state.busy || state.loadingContent) return false;
  return state.isDelete || (state.isEdit ? !!state.version : !!state.name.trim());
}

export function scopeUnavailable(status?: number): boolean {
  return status === 403 || status === 404;
}
