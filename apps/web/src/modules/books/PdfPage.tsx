import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { books } from './api';

GlobalWorkerOptions.workerSrc = worker;
const assets = import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : '/pdf-assets/';

type Props = {
  id: string;
  section: number;
  zoom: number;
  ready: (count: number) => void;
};

export default function PdfPage({ id, section, zoom, ready }: Props) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(true);
  const target = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    let active = true;
    const task = getDocument({
      ...books.original(id),
      disableStream: true,
      disableAutoFetch: true,
      rangeChunkSize: 256 * 1024,
      isEvalSupported: false,
      useWasm: false,
      maxImageSize: 24_000_000,
      cMapUrl: new URL(assets + 'cmaps/', location.href).href,
      cMapPacked: true,
      standardFontDataUrl: new URL(assets + 'standard_fonts/', location.href).href,
    });
    task.promise
      .then((doc) => {
        if (active) setPdf(doc);
      })
      .catch((error) => {
        if (active)
          setFailure(
            error.name === 'PasswordException'
              ? 'PDF 受密码保护，请解密后导入'
              : '无法打开 PDF，请检查原文件或重新导入',
          );
      });
    return () => {
      active = false;
      void task.destroy();
    };
  }, [id]);

  useEffect(() => {
    // Orientation changes deliver several intermediate widths. Render once
    // after layout settles instead of starting a large raster per frame.
    let timer: number | undefined;
    let last = 0;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.floor(entry.contentRect.width);
      if (next === last || !next) return;
      clearTimeout(timer);
      if (!last) setWidth(next);
      else timer = window.setTimeout(() => setWidth(next), 100);
      last = next;
    });
    observer.observe(target.current!);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, []);

  useEffect(() => {
    if (!pdf || !width) return;
    let active = true;
    let cancel: (() => void) | undefined;
    setFailure('');
    setPending(true);
    const render = async () => {
      const page = await pdf.getPage(Math.min(section + 1, pdf.numPages));
      if (!active) return;
      const base = page.getViewport({ scale: 1 });
      const displayWidth = Math.min(width, 960) * zoom;
      const scale = Math.min(
        (displayWidth * Math.min(devicePixelRatio, 2)) / base.width,
        Math.sqrt(5_000_000 / (base.width * base.height)),
        8192 / Math.max(base.width, base.height),
      );
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = displayWidth + 'px';
      canvas.style.maxWidth = 'none';
      canvas.style.margin = 'auto';
      const task = page.render({ canvas, viewport });
      cancel = () => {
        task.cancel();
        // Release the previous backing store on page changes, even before GC.
        canvas.width = 0;
        canvas.height = 0;
        page.cleanup();
      };
      await task.promise;
      if (active) {
        target.current?.replaceChildren(canvas);
        setPending(false);
        ready(pdf.numPages);
      }
    };
    void render().catch(() => {
      if (active) setFailure('这一页无法显示，可切换页面或下载原文件查看');
    });
    return () => {
      active = false;
      cancel?.();
    };
  }, [pdf, section, width, zoom, ready]);

  return (
    <>
      {pending && !failure && (
        <p role="status" className="p-5 text-center">
          正在加载第 {section + 1} 页…
        </p>
      )}
      {failure && (
        <p role="alert" className="p-6 text-center">
          {failure}
        </p>
      )}
      <div
        ref={target}
        className="w-full"
        style={{ visibility: pending || failure ? 'hidden' : 'visible' }}
        aria-label={'PDF 第 ' + (section + 1) + ' 页'}
      />
    </>
  );
}
