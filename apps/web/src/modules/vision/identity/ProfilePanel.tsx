import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { ContactRound, ScanText, Trash2 } from 'lucide-react';
import { getPinnedWorkspace } from '../../../lib/http';
import { visionApi } from '../api';
import { needsTakeover } from '../safety';
import type { OcrText, VisionPanelProps } from '../types';
import { createSessionNonce } from '../recognition/logic';
import { careerFor, draftProfile, emptyBook, parsePanel, readBook, upsert, writeBook, type Profile } from './profiles';
import { makePattern, patchReader, type Rect } from './matching';
import '../workspace.css';

const fields = { server: '区服', name: '角色名', profession: '职业', level: '等级' };
type Field = keyof typeof fields;
const position = (e: PointerEvent) => {
  const r = e.currentTarget.getBoundingClientRect();
  const unit = (n: number) => Math.max(0, Math.min(n, 1));
  return { x: unit((e.clientX - r.left) / r.width), y: unit((e.clientY - r.top) / r.height) };
};

export function ProfilePanel({ project, selectedId }: VisionPanelProps) {
  const workspace = getPinnedWorkspace();
  const [book, setBook] = useState(emptyBook);
  const [p, setP] = useState(draftProfile);
  const [aliases, setAliases] = useState('');
  const [sample, setSample] = useState(selectedId ?? '');
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useState('');
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState<'panel'|'battle'>('panel');
  const [field, setField] = useState<Field>('name');
  const [words, setWords] = useState<OcrText[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rect, setRect] = useState<Rect>();
  const anchor = useRef<{ x: number; y: number } | undefined>(undefined);
  const image = useRef<HTMLImageElement>(null);
  const reading = useRef<AbortController | null>(null);

  useEffect(() => {
    try { setBook(readBook(workspace, project.id)); } catch { setError('无法读取角色档案，请检查浏览器存储'); }
  }, [workspace, project.id]);
  useEffect(() => {
    const op = new AbortController();
    let src = '';
    setReady(false); setUrl(''); setWords([]); setRect(undefined); setBusy(false);
    if (file || sample) void (async () => {
      try {
        const blob = file ?? await visionApi.image(project.id, sample, op.signal);
        if (op.signal.aborted) return;
        if (blob.size > 16 * 1024 * 1024) throw Error('请选择小于 16 MiB 的截图');
        src = URL.createObjectURL(blob);
        setUrl(src);
      } catch (e) { if (!op.signal.aborted) setError(String(e)); }
    })();
    return () => {
      op.abort();
      reading.current?.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [sample, file, project.id]);

  function select(profile = draftProfile()) {
    reading.current?.abort(); setBusy(false); setError(''); setNotice(''); setWords([]); setRect(undefined);
    setP(profile);
    setAliases(careerFor(book, profile.profession)?.aliases.join('，') ?? '');
  }
  function change(patch: Partial<Profile>) {
    setNotice(''); setError('');
    if (patch.profession !== undefined) setAliases(careerFor(book, patch.profession)?.aliases.join('，') ?? '');
    if (patch.name !== undefined && patch.name !== p.name) patch.pattern = undefined;
    setP((prev) => ({ ...prev, ...patch }));
  }
  function save() {
    try {
      const id = p.id || createSessionNonce();
      const next = writeBook(workspace, project.id, upsert(book, p, aliases, id));
      setBook(next); setP(next.profiles.find((item) => item.id === id)!);
      setNotice('已确认并保存在本机，可在自动化工厂中选择。'); setError('');
    } catch (e) { setError(String(e)); }
  }
  function remove() {
    if (!window.confirm('删除该角色及其专属技能？职业模板将保留。')) return;
    try {
      setBook(writeBook(workspace, project.id, { ...book, profiles: book.profiles.filter((v) => v.id !== p.id) }));
      select();
    } catch (e) { setError(String(e)); }
  }
  async function scan() {
    const photo = image.current;
    if (!photo || !ready || busy) return;
    const op = new AbortController();
    reading.current = op;
    setBusy(true); setError(''); setNotice(''); setWords([]);
    try {
      const options = { ocr: true, confidence: .3 };
      const result = file ? await (async () => {
        const canvas = document.createElement('canvas');
        canvas.width = photo.naturalWidth; canvas.height = photo.naturalHeight;
        if (canvas.width * canvas.height > 4096 * 2160) throw Error('截图过大，请裁剪角色信息区域');
        canvas.getContext('2d')!.drawImage(photo, 0, 0);
        const blob = await new Promise<Blob>((ok, fail) => canvas.toBlob((b) => b ? ok(b) : fail(Error('截图转换失败')), 'image/jpeg', .96));
        return visionApi.inferFrame(project.id, options, blob, op.signal);
      })() : await visionApi.infer(project.id, { ...options, imageId: sample }, op.signal);
      if (op.signal.aborted) return;
      if (needsTakeover(result, project.classes)) throw Error('请先人工处理验证或登录，再选择角色信息截图');
      const parsed = parsePanel(result.texts);
      if (!p.id) change(parsed);
      setWords(result.texts.slice(0, 80));
      setNotice(result.texts.length ? '请核对文字。选择左侧字段，再点击识别结果可更正。' : '未识别出文字，可手工填写。');
    } catch (e) { if (!op.signal.aborted) setError(String(e)); }
    finally { if (!op.signal.aborted) setBusy(false); }
  }

  function selection(e: PointerEvent) {
    if (!anchor.current) return;
    const { x, y } = position(e);
    const a = anchor.current;
    return { x: (x + a.x) / 2, y: (y + a.y) / 2, w: Math.abs(x - a.x), h: Math.abs(y - a.y) };
  }
  const career = careerFor(book, p.profession);
  return <section className="vw-layout" aria-label="角色档案">
    <div className="vw-card">
      <h2><ContactRound size={17}/> 本机角色 · {book.profiles.length}</h2>
      <select aria-label="选择角色档案" value={p.id} onChange={(e) => select(book.profiles.find((v) => v.id === e.target.value))}>
        <option value="">新建角色档案</option>
        {book.profiles.map((v) => <option key={v.id} value={v.id}>{v.server} / {v.name} · {v.profession}</option>)}
      </select>
      <fieldset disabled={busy}>
        <div className="vw-pair">
          {(Object.keys(fields) as Field[]).map((k) => <label key={k}>{fields[k]}
            <input placeholder={k === 'level' ? '选填' : '手填或识别'} value={p[k]} maxLength={k === 'level' ? 3 : 64}
              list={k === 'profession' ? 'vw-careers' : undefined}
              onFocus={() => setField(k)} onChange={(e) => change({ [k]: e.target.value })}/>
          </label>)}
        </div>
        <datalist id="vw-careers">{book.careers.map((c) => <option key={c.name}>{c.name}</option>)}</datalist>
        <label>职业别名 · 同职业共享<input value={aliases} placeholder="多个名称用逗号分隔" onChange={(e) => setAliases(e.target.value)}/></label>
        <label>游戏中名称的位置<select value={p.placement} onChange={(e) => change({ placement: e.target.value as Profile['placement'] })}>
          <option value="above">人物上方</option><option value="below">人物下方</option>
        </select></label>
        <div className="vw-row"><p>{p.pattern ? '已设置战斗名称模板' : '仅用名称 OCR 匹配'}</p>
          {p.pattern && <button className="vision-secondary-button" onClick={() => change({ pattern: undefined })}>移除模板</button>}</div>
        <p>职业归属 · {career?.name || p.profession || '待填写'}<br/>技能来源 · {p.skills ? '角色专属' : career?.skills ? '职业模板' : '项目默认'}，可在工厂中调整。</p>
        {p.id && book.profiles.find((v) => v.id === p.id)?.profession !== (career?.name ?? p.profession) &&
          <p>更换职业将清除该角色的专属技能。</p>}
        <div className="vw-row">
          <button className="vision-primary-button" onClick={save}>确认并保存档案</button>
          {p.id && <button className="vision-secondary-button" aria-label="删除角色" onClick={remove}><Trash2 size={14}/></button>}
        </div>
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="vw-card vw-live">
      <div className="vw-toolbar">
        <h2><ScanText size={17}/> 从画面提取</h2>
        <div className="vw-row">{(['panel','battle'] as const).map((v) =>
          <button key={v} className="vision-secondary-button" disabled={busy} aria-pressed={mode === v}
            onClick={() => { setMode(v); setRect(undefined); }}>{v === 'panel' ? '角色信息面板' : '战斗名称模板'}</button>)}</div>
      </div>
      <div className="vw-row">
        <select value={file ? '' : sample} aria-label="项目截图" onChange={(e) => { setSample(e.target.value); setFile(undefined); }}>
          <option value="">{file?.name || '选择项目截图'}</option>
          {project.images.map((v) => <option value={v.id} key={v.id}>{v.name}</option>)}
        </select>
        <label className="vision-secondary-button vw-upload">导入截图<input type="file" aria-label="导入截图" accept="image/png,image/jpeg,image/webp"
          onChange={(e) => { if (e.target.files?.[0]) setFile(e.target.files[0]); e.target.value = ''; }}/></label>
      </div>
      <div className="vw-preview">
        {!url ? <><ScanText size={36}/><strong>选择或导入截图</strong><span>也可以直接在左侧创建档案</span></> :
          <div className="vw-image" data-select={mode === 'battle'}
            onPointerDown={(e) => {
              if (mode !== 'battle' || !ready || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId); anchor.current = position(e); setRect(undefined);
            }}
            onPointerMove={(e) => { if (anchor.current) setRect(selection(e)); }}
            onPointerCancel={() => { anchor.current = undefined; setRect(undefined); }}
            onPointerUp={(e) => {
              const area = selection(e); anchor.current = undefined;
              if (!area || !image.current) return;
              try { change({ pattern: makePattern(patchReader(image.current), area) }); setRect(area); }
              catch (err) { setError(String(err)); setRect(undefined); }
            }}>
            <img ref={image} src={url} alt="档案取样" draggable={false} onLoad={() => setReady(true)}
              onError={() => setError('无法打开截图')}/>
            {rect && <i style={{ left: (rect.x - rect.w / 2) * 100 + '%', top: (rect.y - rect.h / 2) * 100 + '%',
              width: rect.w * 100 + '%', height: rect.h * 100 + '%' }} />}
          </div>}
      </div>
      {mode === 'panel' ? <>
        <div className="vw-row">
          <button className="vision-secondary-button" disabled={!ready || busy} onClick={scan}>{busy ? '识别中…' : '识别面板文字'}</button>
          <p>识别会将截图交给当前 Vision 服务。导入的截图不会自动加入训练集。</p>
        </div>
        {!!words.length && <><div className="vw-row"><span>填入</span>{(Object.keys(fields) as Field[]).map((k) =>
          <button className="vision-secondary-button" key={k} aria-pressed={field === k} onClick={() => setField(k)}>{fields[k]}</button>)}</div>
          <div className="vw-row">{words.map((t, i) => <button key={i} className="vision-secondary-button"
            onClick={() => change({ [field]: t.text })}>{t.text}</button>)}</div></>}
      </> : <p>使用实际战斗截图，拖动框选自己头顶或脚下的名字，避免框入称号或血条。仅保存名称区域的缩略灰度数据。更换 UI 缩放后请重新取样。</p>}
    </div>
  </section>;
}
