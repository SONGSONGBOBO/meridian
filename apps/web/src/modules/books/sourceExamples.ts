import wiki from '../../../../../crates/meridian-book-source/examples/wikisource.json?raw';
import aozora from '../../../../../crates/meridian-book-source/examples/aozora.json?raw';
import rust from '../../../../../crates/meridian-book-source/examples/rust-book-zh.json?raw';

export const examples = [
  { raw: wiki, title: '中文维基文库', hint: '用书名检索章回小说', sample: '西遊記', action: '试搜《西遊記》' },
  {
    raw: aozora,
    title: '青空文库',
    hint: '粘贴图书卡链接阅读日文原著',
    sample: 'https://www.aozora.gr.jp/cards/000035/card1567.html',
    action: '试读《走れメロス》',
  },
  {
    raw: rust,
    title: 'Rust 程序设计语言',
    hint: '从简体中文版首页加载独立目录',
    sample: 'https://kaisery.github.io/trpl-zh-cn/',
    action: '打开 Rust 中文版',
  },
].map((item) => ({ ...item, address: JSON.parse(item.raw).bookSourceUrl as string }));
