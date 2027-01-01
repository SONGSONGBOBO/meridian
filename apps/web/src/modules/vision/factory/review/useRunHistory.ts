import { useEffect, useMemo, useState } from 'react';
import { getPinnedWorkspace } from '../../../../lib/http';
import type { Program } from '../workflow.ts';
import { archive, archiveScope, hideImages } from './archive.ts';
import { RunJournal, type JournalOptions, type Recording } from './journal.ts';

export function useRunHistory(projectId: string, adapterId: string, options: Omit<JournalOptions, 'projectId'>) {
  const scope = archiveScope(getPinnedWorkspace(), projectId, adapterId);
  const [recent, setRecent] = useState<Recording[]>([]);
  const [saved, setSaved] = useState<Recording[]>([]);
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [selection, select] = useState('');
  useEffect(() => {
    let alive = true;
    setSaved([]);
    setRecent([]);
    setKeep(false);
    setBusy(true);
    void archive(scope).then((entries) => {
      if (alive) setSaved(entries);
    }).catch(() => {
      if (alive) setMessage('本机存储不可用，记录仅保留在当前页面');
    }).finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [scope]);

  const records = useMemo(() => [...recent, ...saved].sort((a, b) => b.created - a.created), [recent, saved]);
  const selected = records.find((item) => item.id === selection) ?? records[0];

  function receive(record: Recording) {
    setRecent((items) => [record, ...items].slice(0, 6));
    select(record.id);
  }

  function record(program: Program) {
    setKeep(false);
    return new RunJournal(program, { ...options, projectId, keepImages: keep }, receive);
  }

  function demo(program: Program) {
    setKeep(false);
    return new RunJournal(program, {
      projectId, revision: options.revision, source: 'demo', inference: { modelId: '', ocr: false, confidence: 0 },
    }, receive);
  }

  async function change(item: Recording, remove: boolean) {
    setBusy(true);
    setMessage('');
    try {
      if (!remove || saved.some((s) => s.id === item.id)) {
        setSaved(await archive(scope, remove ? { remove: item.id } : { save: item }));
      }
      setRecent((items) => items.filter((entry) => entry.id !== item.id));
      if (remove) select('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '无法更新本机归档');
    } finally { setBusy(false); }
  }

  async function restrict(item: Recording) {
    const hide = (r: Recording) => r.id === item.id ? hideImages(r) : r;
    setRecent((items) => items.map(hide));
    setSaved((items) => items.map(hide));
    if (saved.some((r) => r.id === item.id)) {
      try { await archive(scope, { restrict: item.id }); }
      catch { setMessage('当前页面已隐藏图片，本机归档未能锁定，请删除该记录'); }
    }
  }

  return { record, demo, keep, setKeep, records, selected, select, change, restrict, busy, message,
    archived: (item: Recording) => saved.some((entry) => entry.id === item.id) };
}

export type RunHistory = ReturnType<typeof useRunHistory>;
