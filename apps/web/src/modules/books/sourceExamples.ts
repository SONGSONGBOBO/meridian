import { useQuery } from '@tanstack/react-query';
import { getPinnedWorkspace, request } from '../../lib/http';

// Site rules belong to the host workspace. Keep only presentation copy here.
const labels = [
  { key: 'wiki', title: '中文维基文库', hint: '经典选读、章回小说分类与原站检索', sample: '西遊記', action: '试搜《西遊記》' },
  {
    key: 'fan',
    title: '番茄小说',
    hint: '站内搜书、分章续读、公开章节本机保存与 EPUB 导出',
    sample: 'https://fanqienovel.com/page/7069948840148732967',
    action: '查看《部族荣光》',
  },
  {
    key: 'qimao',
    title: '七猫中文网',
    hint: '查看新书与大热榜，在原站阅读',
    sample: 'https://www.qimao.com/shuku/195958/',
    action: '查看《盖世神医》',
  },
  {
    key: 'openLibrary',
    title: 'Open Library',
    hint: '国际图书检索、每日/每周热门与主题分类',
    sample: 'Journey to the West',
    action: '搜索 Journey to the West',
  },
  {
    key: 'chun',
    title: '红袖招 · 18+',
    hint: '本机单独搜书，公开正文需通过站点验证。私密副本不共享',
    sample: 'https://chun18.com/book/bP6NL/xuan-jian-xian-zu',
    action: '查看目录示例',
  },
  {
    key: 'aozora',
    title: '青空文库',
    hint: '粘贴图书卡链接阅读日文原著',
    sample: 'https://www.aozora.gr.jp/cards/000035/card1567.html',
    action: '试读《走れメロス》',
  },
  {
    key: 'rust',
    title: 'Rust 程序设计语言',
    hint: '从简体中文版首页加载独立目录',
    sample: 'https://kaisery.github.io/trpl-zh-cn/',
    action: '打开 Rust 中文版',
  },
];

type Template = { key: string; address: string; private: boolean; raw?: string };

export function useSourceExamples(enabled = true) {
  const { data } = useQuery({
    queryKey: ['book-source-examples', getPinnedWorkspace()],
    queryFn: ({ signal }) => request<Template[]>('/api/books/source-examples', { signal }),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    gcTime: 0,
  });
  return (data ?? []).flatMap(item => {
    const label = labels.find(entry => entry.key === item.key);
    return label ? [{ ...label, ...item, raw: item.raw ?? '' }] : [];
  });
}
