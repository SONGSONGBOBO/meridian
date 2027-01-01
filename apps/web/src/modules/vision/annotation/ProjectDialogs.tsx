import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, LoaderCircle, Lock, Plus, Trash2 } from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { errorMessage } from '../../../lib/http';
import { isStaleConflict, visionApi } from '../api';
import {
  DEFAULT_VISION_CLASSES,
  type Project,
} from '../types';

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (project: Project) => void;
}

const classTemplates = [
  { label: '通用视觉', classes: DEFAULT_VISION_CLASSES },
  { label: 'DNF · 单房间练习', classes: [
    ...DEFAULT_VISION_CLASSES, 'scene_dungeon', 'scene_result', 'facing_left', 'facing_right',
  ] },
  { label: 'DNF · 多角色通用', classes: [
    'character', 'nameplate', 'enemy', 'skill_ready', 'skill_cooldown', 'verification_required',
    'scene_dungeon', 'scene_result', 'facing_left', 'facing_right',
  ] },
  { label: '通用应用 · 目标响应', classes: ['target', 'result', 'verification_required'] },
];

export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreated,
}: CreateProjectDialogProps) {
  const [name, setName] = useState('');
  const [classesText, setClassesText] = useState(DEFAULT_VISION_CLASSES.join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setClassesText(DEFAULT_VISION_CLASSES.join('\n'));
    setError(null);
    setSubmitting(false);
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请输入项目名称');
      return;
    }
    if (trimmedName.length > 100) {
      setError('项目名称不能超过 100 个字符');
      return;
    }
    const classes = classesText
      .split(/[\n,，]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (!classes.length) {
      setError('至少保留一个类别');
      return;
    }
    if (classes.some((value) => value.length > 64)) {
      setError('单个类别名称不能超过 64 个字符');
      return;
    }
    if (new Set(classes).size !== classes.length) {
      setError('类别名称不能重复');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await visionApi.createProject(trimmedName, classes);
      onCreated(created);
      onOpenChange(false);
    } catch (caught) {
      setError(
        isStaleConflict(caught)
          ? '项目已被其他窗口更新，请刷新后重试。'
          : errorMessage(caught),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent size="md" showClose={!submitting} className="vision-dialog">
        <form onSubmit={submit}>
          <DialogHeader>
            <div>
              <DialogTitle>新建标注项目</DialogTitle>
              <DialogDescription>
                每个项目独立保存样本、类别和标注版本，不会混入其他项目。
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="vision-dialog-body">
            <label className="vision-field">
              <span>项目名称</span>
              <input
                type="text"
                autoFocus
                maxLength={100}
                value={name}
                placeholder="例如：战斗界面识别"
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
              />
            </label>
            <label className="vision-field">
              <span>类别模板</span>
              <select
                value={classTemplates.findIndex((template) => classesText === template.classes.join('\n'))}
                disabled={submitting}
                onChange={(event) => {
                  setClassesText(classTemplates[Number(event.target.value)].classes.join('\n'));
                  setError(null);
                }}
              >
                <option value={-1} disabled>自定义</option>
                {classTemplates.map((template, index) => (
                  <option key={template.label} value={index}>{template.label}</option>
                ))}
              </select>
              <small>选择模板会替换下面的初始类别，不附带训练权重。</small>
            </label>
            <label className="vision-field">
              <span>初始类别</span>
              <textarea
                rows={7}
                value={classesText}
                spellCheck={false}
                onChange={(event) => {
                  setClassesText(event.target.value);
                  if (error) setError(null);
                }}
              />
              <small>每行一个类别，编号从 0 开始。创建后只能追加，不能删改或重排。</small>
            </label>
            {error && (
              <p className="vision-dialog-error" role="alert">
                {error}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <button
              type="button"
              className="vision-secondary-button"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              取消
            </button>
            <button type="submit" className="vision-primary-button" disabled={submitting}>
              {submitting && <LoaderCircle size={15} className="vision-spin" />}
              创建项目
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface ProjectSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: Project | null;
  onUpdated: (project: Project) => void;
  onRequestDelete: () => void;
}

export function ProjectSettingsDialog({
  open,
  onOpenChange,
  project,
  onUpdated,
  onRequestDelete,
}: ProjectSettingsDialogProps) {
  const [name, setName] = useState('');
  const [classes, setClasses] = useState<string[]>([]);
  const [newClass, setNewClass] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !project) return;
    setName(project.name);
    setClasses([...project.classes]);
    setNewClass('');
    setError(null);
    setSaving(false);
  }, [open, project?.id]);

  if (!project) return null;
  const activeProject = project;

  function appendLocalClass() {
    const value = newClass.trim();
    if (!value) return;
    if (value.length > 64) {
      setError('单个类别名称不能超过 64 个字符');
      return;
    }
    if (classes.includes(value)) {
      setError('已存在同名类别，不能重复追加');
      return;
    }
    setClasses((current) => [...current, value]);
    setNewClass('');
    setError(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请输入项目名称');
      return;
    }
    if (trimmedName.length > 100) {
      setError('项目名称不能超过 100 个字符');
      return;
    }
    if (newClass.trim()) {
      setError('还有未追加的类别，请先点击「追加」或清空输入框');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await visionApi.updateProject(activeProject.id, {
        revision: activeProject.revision,
        name: trimmedName,
        classes,
      });
      onUpdated(updated);
      onOpenChange(false);
    } catch (caught) {
      setError(
        isStaleConflict(caught)
          ? '项目版本已更新，请关闭后重新载入项目再保存。'
          : errorMessage(caught),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent size="md" showClose={!saving} className="vision-dialog">
        <form onSubmit={submit}>
          <DialogHeader>
            <div>
              <DialogTitle>项目设置</DialogTitle>
              <DialogDescription>
                可以重命名项目并追加类别；已有类别及其编号保持不变。
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="vision-dialog-body">
            <label className="vision-field">
              <span>项目名称</span>
              <input
                type="text"
                maxLength={100}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
              />
            </label>

            <div className="vision-field">
              <span>类别（固定顺序）</span>
              <div className="vision-settings-classes">
                {classes.map((item, index) => (
                  <div key={`${index}-${item}`} className="vision-settings-class-row">
                    <span className="vision-class-index">{index}</span>
                    <strong>{item}</strong>
                    <Lock size={12} aria-label="编号与名称已锁定" />
                  </div>
                ))}
              </div>
              <div className="vision-settings-append">
                <input
                  type="text"
                  maxLength={64}
                  value={newClass}
                  placeholder="输入要追加的新类别"
                  aria-label="输入要追加的新类别"
                  disabled={saving}
                  onChange={(event) => {
                    setNewClass(event.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      appendLocalClass();
                    }
                  }}
                />
                <button
                  type="button"
                  className="vision-secondary-button"
                  disabled={saving || !newClass.trim()}
                  onClick={appendLocalClass}
                >
                  <Plus size={14} />
                  追加
                </button>
              </div>
              <small>不能删除、改名或重排已有类别，以免既有标注的 classId 错位。</small>
            </div>
            {error && (
              <p className="vision-dialog-error" role="alert">
                {error}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <button
              type="button"
              className="vision-danger-button vision-settings-delete"
              disabled={saving}
              onClick={() => {
                onOpenChange(false);
                onRequestDelete();
              }}
            >
              <Trash2 size={14} />
              删除项目
            </button>
            <button
              type="button"
              className="vision-secondary-button"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </button>
            <button type="submit" className="vision-primary-button" disabled={saving}>
              {saving && <LoaderCircle size={15} className="vision-spin" />}
              保存设置
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface DeleteProjectDialogProps {
  open: boolean;
  project: Project | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function DeleteProjectDialog({
  open,
  project,
  onOpenChange,
  onConfirm,
}: DeleteProjectDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm" showClose={false} className="vision-dialog">
        <DialogHeader>
          <div className="vision-danger-heading">
            <AlertTriangle size={19} aria-hidden="true" />
            <div>
              <DialogTitle>删除项目</DialogTitle>
              <DialogDescription>
                删除后，该项目的全部图片、标注和训练记录将无法恢复。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="vision-dialog-body">
          <p className="vision-delete-target">
            <strong>{project?.name ?? '当前项目'}</strong>
            <span>
              {project?.images.length ?? 0} 张图片 ·{' '}
              {project?.images.filter((sample) => sample.reviewed).length ?? 0} 张已确认
            </span>
          </p>
          <p className="vision-muted-note">训练进行中的项目不能删除，请先停止训练任务。</p>
        </DialogBody>
        <DialogFooter>
          <button
            type="button"
            className="vision-secondary-button"
            onClick={() => onOpenChange(false)}
          >
            取消
          </button>
          <button type="button" className="vision-danger-button" onClick={onConfirm}>
            <Trash2 size={14} />
            确认删除
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface GuardState {
  run: () => void | Promise<void>;
  title: string;
  description: string;
  allowSave: boolean;
  proceedLabel: string;
}

interface UnsavedGuardDialogProps {
  guard: GuardState | null;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onSaveAndContinue: () => void;
  onDiscardAndContinue: () => void;
}

export function UnsavedGuardDialog({
  guard,
  saving,
  error,
  onCancel,
  onSaveAndContinue,
  onDiscardAndContinue,
}: UnsavedGuardDialogProps) {
  return (
    <Dialog
      open={Boolean(guard)}
      onOpenChange={(open) => {
        if (!open && !saving) onCancel();
      }}
    >
      <DialogContent
        size="sm"
        showClose={!saving}
        className="vision-dialog"
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="vision-danger-heading">
            <AlertTriangle size={19} aria-hidden="true" />
            <div>
              <DialogTitle>{guard?.title ?? '有未保存的标注'}</DialogTitle>
              <DialogDescription>
                {guard?.description ?? '继续操作前请保存或放弃本地修改。'}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="vision-dialog-body">
          {guard?.allowSave ? (
            <p className="vision-muted-note">
              「保存并继续」会保留每个样本原来的审核状态：待审仍为待审，已确认仍为已确认。
            </p>
          ) : (
            <p className="vision-muted-note">此操作会丢弃当前尚未保存的本地标注修改。</p>
          )}
          {error && (
            <p className="vision-dialog-error" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <button
            type="button"
            className="vision-secondary-button"
            disabled={saving}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="vision-danger-button"
            disabled={saving}
            onClick={onDiscardAndContinue}
          >
            {guard?.proceedLabel ?? '放弃并继续'}
          </button>
          {guard?.allowSave && (
            <button
              type="button"
              className="vision-primary-button"
              disabled={saving}
              onClick={onSaveAndContinue}
            >
              {saving && <LoaderCircle size={15} className="vision-spin" />}
              保存并继续
            </button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
