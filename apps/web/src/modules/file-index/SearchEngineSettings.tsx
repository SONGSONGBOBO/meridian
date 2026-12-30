import { TriangleAlert } from 'lucide-react';
import type { FileIndexStatus, FileSearchEngine } from '../../lib/types.ts';
import { Label } from '../../components/ui/label';
import { Select, type SelectOption } from '../../components/ui/select.tsx';
import { EVERYTHING_SETUP_HINT, FILE_SEARCH_ENGINE_LABELS } from '../file-search/engine.ts';

interface SearchEngineSettingsProps {
  engine: FileSearchEngine;
  status: FileIndexStatus;
  onEngineChange: (engine: FileSearchEngine) => void;
}

export function SearchEngineSettings({
  engine,
  status,
  onEngineChange,
}: SearchEngineSettingsProps) {
  const options: SelectOption[] = [
    {
      value: 'auto',
      label: FILE_SEARCH_ENGINE_LABELS.auto,
      hint: '优先使用内置索引，否则按当前范围搜索',
    },
    {
      value: 'directory',
      label: FILE_SEARCH_ENGINE_LABELS.directory,
      hint: '按当前路径有界搜索',
    },
    {
      value: 'index',
      label: FILE_SEARCH_ENGINE_LABELS.index,
      hint: '仅查询当前工作区的文件索引',
    },
  ];
  if (status.everythingCompiled) {
    options.push({
      value: 'everything',
      label: FILE_SEARCH_ENGINE_LABELS.everything,
      hint: status.everythingAvailable ? '只查主共享根' : '选择后提示如何配置',
    });
  }
  const selectableEngine =
    engine === 'everything' && !status.everythingCompiled ? 'auto' : engine;

  return (
    <section
      aria-labelledby="file-search-engine-heading"
      className="rounded-lg border border-border bg-muted/20 p-3"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <Label id="file-search-engine-heading" htmlFor="file-search-engine">
            文件搜索引擎
          </Label>
          <p className="mt-0.5 text-xs text-muted-foreground">
            按本机工作区记忆，默认自动。
          </p>
        </div>
        <Select
          id="file-search-engine"
          ariaLabel="文件搜索引擎"
          value={selectableEngine}
          onValueChange={(value) => onEngineChange(value as FileSearchEngine)}
          options={options}
          className="w-full sm:w-56"
        />
      </div>

      {selectableEngine === 'everything' && !status.everythingAvailable ? (
        <p
          role="status"
          className="mt-2 flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning-soft px-2.5 py-2 text-xs leading-relaxed text-warning"
        >
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>Everything 尚未就绪。{EVERYTHING_SETUP_HINT}</span>
        </p>
      ) : null}
    </section>
  );
}
