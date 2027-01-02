import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Minus, Plus, Trash2 } from 'lucide-react';
import { Sheet, SheetContent, SheetTitle, DialogBody, DialogHeader } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Button } from '../../components/ui/button';
import { errorMessage } from '../../lib/api';
import { books, type Mark } from './api';
import { percent } from './reading';

export const themes = {
  white: ['白昼', '#fcfcfb', '#22272b'],
  paper: ['纸张', '#f4ecd8', '#403728'],
  mint: ['青瓷', '#dfece3', '#273c35'],
  night: ['夜读', '#161a20', '#bfc5cb'],
};
export const defaults = {
  theme: 'paper' as keyof typeof themes,
  size: 20,
  line: 1.95,
  width: 740,
  serif: true,
  indent: true,
  zoom: 1,
  paperZoom: 1,
};
export type Settings = typeof defaults;
export type Panel = 'contents' | 'marks' | 'settings';

function Step({
  label,
  value,
  min,
  max,
  step,
  update,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  update: (v: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      {label}
      <div className="flex items-center gap-1">
        <Button
          size="icon"
          aria-label={'减小' + label}
          disabled={value <= min}
          onClick={() => update(+(value - step).toFixed(2))}
        >
          <Minus size={16} />
        </Button>
        <output className="w-16 text-center tabular-nums">{value}</output>
        <Button
          size="icon"
          aria-label={'增大' + label}
          disabled={value >= max}
          onClick={() => update(+(value + step).toFixed(2))}
        >
          <Plus size={16} />
        </Button>
      </div>
    </div>
  );
}

function Appearance({
  value,
  pdf,
  imageChapter,
  set,
}: {
  value: Settings;
  pdf: boolean;
  imageChapter: boolean;
  set: (settings: Settings) => void;
}) {
  const change = (patch: Partial<Settings>) => set({ ...value, ...patch });
  return (
    <div className="space-y-5 text-sm">
      <div className="grid grid-cols-4 gap-2">
        {(Object.keys(themes) as (keyof typeof themes)[]).map((key) => {
          const [name, background, color] = themes[key];
          return (
            <button
              className="flex h-11 items-center justify-center gap-1 rounded-md border aria-pressed:ring-2 aria-pressed:ring-accent"
              style={{ background, color }}
              aria-pressed={key === value.theme}
              key={key}
              onClick={() => change({ theme: key })}
            >
              {name}
              {key === value.theme && <Check size={13} />}
            </button>
          );
        })}
      </div>
      {imageChapter ? (
        <>
          <Step
            label="版面缩放"
            value={value.paperZoom}
            min={0.75}
            max={2.5}
            step={0.25}
            update={(paperZoom) => change({ paperZoom })}
          />
          <p className="text-xs text-muted-foreground">
            图文版保留原站字形。放大后可左右拖动查看，使用上下章按钮翻章。
          </p>
        </>
      ) : pdf ? (
        <Step
          label="页面缩放"
          value={value.zoom}
          min={0.5}
          max={3}
          step={0.25}
          update={(zoom) => change({ zoom })}
        />
      ) : (
        <>
          <div className="flex items-center gap-2">
            <span className="mr-auto">字体</span>
            <Button variant={value.serif ? 'soft' : 'secondary'} onClick={() => change({ serif: true })}>
              宋体
            </Button>
            <Button variant={!value.serif ? 'soft' : 'secondary'} onClick={() => change({ serif: false })}>
              黑体
            </Button>
          </div>
          <Step
            label="字号"
            value={value.size}
            min={14}
            max={36}
            step={1}
            update={(size) => change({ size })}
          />
          <Step
            label="行距"
            value={value.line}
            min={1.35}
            max={2.75}
            step={0.1}
            update={(line) => change({ line })}
          />
          <Step
            label="最大栏宽"
            value={value.width}
            min={500}
            max={980}
            step={60}
            update={(width) => change({ width })}
          />
          <label className="flex items-center justify-between">
            首行缩进
            <input
              type="checkbox"
              className="size-5 accent-accent"
              checked={value.indent}
              onChange={(e) => change({ indent: e.target.checked })}
            />
          </label>
        </>
      )}
      <Button variant="ghost" onClick={() => set(defaults)}>
        恢复默认
      </Button>
    </div>
  );
}

interface Props {
  panel: Panel;
  close: () => void;
  id: string;
  pdf: boolean;
  imageChapter: boolean;
  section: number;
  sections: number;
  settings: Settings;
  setSettings: (value: Settings) => void;
  jump: (section: number, fraction?: number) => void;
  marks: Mark[];
  remove?: (mark: Mark) => void;
  marksError: string;
}

export function ReaderPanels(props: Props) {
  const { panel, id, pdf, section, sections, jump, close, marks, remove } = props;
  const [tab, setTab] = useState(panel);
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const [starts, setStarts] = useState([Math.floor(section / 100) * 100]);
  const start = starts[starts.length - 1];
  const [page, setPage] = useState(String(section + 1));
  const toc = useQuery({
    queryKey: ['book-contents', id, start, term],
    enabled: tab === 'contents' && !pdf,
    queryFn: ({ signal }) => books.contents(id, start, term, signal),
    staleTime: 2500,
    gcTime: 30000,
  });
  useEffect(() => {
    if (search.trim() === term) return;
    const timer = setTimeout(() => {
      setTerm(search.trim());
      setStarts([0]);
    }, 220);
    return () => clearTimeout(timer);
  }, [search, term]);
  useEffect(() => {
    if (tab === 'contents' && !term && toc.data)
      document.querySelector('.toc-current')?.scrollIntoView({ block: 'center' });
  }, [tab, term, toc.data]);

  const title = tab === 'settings' ? '阅读设置' : tab === 'contents' ? '目录' : '书签';
  const number = Number(page);
  const canJump = Number.isInteger(number) && number > 0 && number <= sections;

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent side={tab === 'settings' ? 'right' : 'left'} aria-describedby={undefined}>
        <DialogHeader>
          <SheetTitle>{title}</SheetTitle>
        </DialogHeader>
        {tab === 'settings' ? (
          <DialogBody>
            <Appearance
              value={props.settings}
              pdf={pdf}
              imageChapter={props.imageChapter}
              set={props.setSettings}
            />
          </DialogBody>
        ) : (
          <>
            <div className="flex gap-2 px-4 pt-3">
              <Button variant={tab === 'contents' ? 'soft' : 'ghost'} onClick={() => setTab('contents')}>
                {pdf ? '跳页' : '章节'}
              </Button>
              <Button variant={tab === 'marks' ? 'soft' : 'ghost'} onClick={() => setTab('marks')}>
                书签 ({marks.length})
              </Button>
            </div>
            {tab === 'contents' && (
              <div className="space-y-3 px-4 pt-3">
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (canJump) jump(number - 1);
                  }}
                >
                  <Input
                    aria-label={pdf ? '页码' : '章节序号'}
                    inputMode="numeric"
                    value={page}
                    onChange={(e) => setPage(e.target.value)}
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">
                    / {sections} {pdf ? '页' : '节'}
                  </span>
                  <Button type="submit" disabled={!canJump}>
                    跳转
                  </Button>
                </form>
                {!pdf && (
                  <Input
                    type="search"
                    placeholder="搜索章节标题"
                    aria-label="搜索章节标题"
                    maxLength={100}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                )}
              </div>
            )}
            <DialogBody className="min-h-20 text-sm">
              {tab === 'marks' ? (
                <>
                  {props.marksError ||
                    (!marks.length && (
                      <p className="text-muted-foreground">还没有书签。阅读时点击右上角的书签图标即可添加。</p>
                    ))}
                  {marks.map((mark) => (
                    <div className="flex items-center gap-2 border-b" key={mark.section + ':' + mark.fraction}>
                      <button
                        className="flex min-w-0 flex-1 items-center gap-3 py-3 text-left"
                        onClick={() => jump(mark.section, mark.fraction)}
                      >
                        <span className="min-w-0 flex-1 truncate">{mark.label}</span>
                        <span className="text-xs text-muted-foreground">{percent({ ...mark, sections })}%</span>
                      </button>
                      {remove && (
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={'删除书签 ' + mark.label}
                          onClick={() => remove(mark)}
                        >
                          <Trash2 size={16} />
                        </Button>
                      )}
                    </div>
                  ))}
                </>
              ) : (
                !pdf && (
                  <>
                    {toc.isError
                      ? errorMessage(toc.error)
                      : toc.isPending
                        ? '正在加载目录…'
                        : toc.data.length === 0 && '没有匹配的章节'}
                    {toc.data?.slice(0, 100).map((item) => (
                      <button
                        key={item.section}
                        className={
                          'flex w-full gap-3 border-b py-3 text-left hover:text-accent ' +
                          (section === item.section ? 'toc-current font-semibold text-accent' : '')
                        }
                        onClick={() => jump(item.section)}
                      >
                        <span className="min-w-7 text-xs leading-5 text-muted-foreground">
                          {item.section + 1}
                        </span>
                        <span className="min-w-0 truncate">{item.title}</span>
                        {(item.locked ||
                          item.availability === 'cached' ||
                          item.availability === 'saved' ||
                          item.availability === 'unavailable') && (
                          <small className="ml-auto shrink-0 text-muted-foreground">
                            {item.locked
                              ? '原站验证'
                              : item.availability === 'saved'
                                ? '已下载'
                                : item.availability === 'cached'
                                  ? '临时缓存'
                                  : '不可用'}
                          </small>
                        )}
                      </button>
                    ))}
                  </>
                )
              )}
            </DialogBody>
            {tab === 'contents' && !pdf && (start > 0 || !!toc.data?.[100]) && (
              <div className="flex justify-between border-t p-3">
                <Button
                  disabled={!start}
                  onClick={() =>
                    setStarts(starts.length > 1 ? starts.slice(0, -1) : [Math.max(0, start - 100)])
                  }
                >
                  <ChevronLeft size={15} />
                  上一组
                </Button>
                <Button
                  disabled={!toc.data?.[100]}
                  onClick={() => setStarts([...starts, toc.data![100].section])}
                >
                  下一组
                  <ChevronRight size={15} />
                </Button>
              </div>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
