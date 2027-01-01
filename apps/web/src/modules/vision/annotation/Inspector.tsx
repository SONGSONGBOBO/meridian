import { useState, type FormEvent } from 'react';
import { Plus, Settings, Trash2 } from 'lucide-react';
import type { Box } from '../types';
import { classColor, classCounts, formatCoordinate } from './model';

interface InspectorProps {
  classes: string[];
  boxes: Box[];
  selectedIndex: number | null;
  activeClassId: number;
  dirty: boolean;
  disabled: boolean;
  onSelectBox: (index: number | null) => void;
  onSetActiveClass: (classId: number) => void;
  onChangeSelectedClass: (classId: number) => void;
  onDeleteBox: (index: number) => void;
  onClearBoxes: () => void;
  onAppendClass: (name: string) => Promise<string | null>;
  onManageProject: () => void;
}

export function Inspector({
  classes,
  boxes,
  selectedIndex,
  activeClassId,
  dirty,
  disabled,
  onSelectBox,
  onSetActiveClass,
  onChangeSelectedClass,
  onDeleteBox,
  onClearBoxes,
  onAppendClass,
  onManageProject,
}: InspectorProps) {
  const [classInput, setClassInput] = useState('');
  const [classError, setClassError] = useState<string | null>(null);
  const [addingClass, setAddingClass] = useState(false);
  const counts = classCounts(boxes, classes.length);
  const selected = selectedIndex === null ? null : boxes[selectedIndex] ?? null;

  async function submitClass(event: FormEvent) {
    event.preventDefault();
    const name = classInput.trim();
    if (!name || disabled || addingClass) return;
    setAddingClass(true);
    setClassError(null);
    const error = await onAppendClass(name);
    setAddingClass(false);
    if (error) {
      setClassError(error);
    } else {
      setClassInput('');
    }
  }

  return (
    <aside className="vision-inspector" aria-label="类别与对象检查器">
      <section className="vision-inspector-section">
        <div className="vision-section-heading">
          <h3>类别</h3>
          <button
            type="button"
            className="vision-text-button"
            onClick={onManageProject}
            disabled={disabled}
          >
            <Settings size={13} aria-hidden="true" />
            项目管理
          </button>
        </div>
        <div className="vision-class-list" role="listbox" aria-label="标注类别">
          {classes.length === 0 ? (
            <p className="vision-muted-note">尚未设置类别，请先追加一个类别。</p>
          ) : (
            classes.map((name, classId) => (
              <button
                key={`${classId}-${name}`}
                type="button"
                role="option"
                aria-selected={classId === activeClassId}
                className={`vision-class-row${classId === activeClassId ? ' is-active' : ''}`}
                onClick={() => onSetActiveClass(classId)}
              >
                <span
                  className="vision-color-swatch"
                  style={{ background: classColor(classId) }}
                  aria-hidden="true"
                />
                <span className="vision-class-index">{classId + 1}</span>
                <span className="vision-class-name">{name}</span>
                <span className="vision-class-count">{counts[classId] ?? 0}</span>
              </button>
            ))
          )}
        </div>
        <form className="vision-class-add" onSubmit={submitClass}>
          <input
            type="text"
            value={classInput}
            maxLength={64}
            placeholder="追加新类别"
            aria-label="追加新类别"
            disabled={disabled || addingClass}
            onChange={(event) => {
              setClassInput(event.target.value);
              if (classError) setClassError(null);
            }}
          />
          <button
            type="submit"
            className="vision-icon-button"
            aria-label="追加类别"
            disabled={disabled || addingClass || !classInput.trim()}
          >
            <Plus size={16} />
          </button>
        </form>
        {classError && (
          <p className="vision-inline-error" role="alert">
            {classError}
          </p>
        )}
        <p className="vision-muted-note">类别编号固定，只能追加，不能删改或重排。</p>
      </section>

      <section className="vision-inspector-section vision-objects-section">
        <div className="vision-section-heading">
          <h3>
            对象
            <small>{boxes.length}</small>
          </h3>
          <button
            type="button"
            className="vision-text-button"
            disabled={disabled || boxes.length === 0}
            onClick={onClearBoxes}
          >
            清空本帧
          </button>
        </div>

        {boxes.length === 0 ? (
          <div className="vision-objects-empty">
            <p>本帧没有标注框</p>
            <span>空框可人工确认为负样本。</span>
          </div>
        ) : (
          <div className="vision-object-list">
            {boxes.map((box, index) => {
              const name = classes[box.classId] ?? `类别 ${box.classId}`;
              const selectedRow = selectedIndex === index;
              return (
                <div
                  key={index}
                  className={`vision-object-row${selectedRow ? ' is-selected' : ''}`}
                >
                  <button
                    type="button"
                    className="vision-object-main"
                    onClick={() => onSelectBox(index)}
                  >
                    <span
                      className="vision-color-swatch"
                      style={{ background: classColor(box.classId) }}
                      aria-hidden="true"
                    />
                    <span className="vision-object-copy">
                      <strong>{name}</strong>
                      <small>
                        {formatCoordinate(box.w)} × {formatCoordinate(box.h)}
                      </small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="vision-icon-button vision-icon-button--danger"
                    aria-label={`删除 ${name} 框`}
                    disabled={disabled}
                    onClick={() => onDeleteBox(index)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {selected && (
          <div className="vision-object-detail">
            <label>
              <span>类别</span>
              <select
                value={selected.classId}
                disabled={disabled || classes.length === 0}
                onChange={(event) => onChangeSelectedClass(Number(event.target.value))}
              >
                {classes.map((name, classId) => (
                  <option key={classId} value={classId}>
                    {classId + 1}. {name}
                  </option>
                ))}
              </select>
            </label>
            <dl className="vision-coordinate-grid">
              <div>
                <dt>中心 X</dt>
                <dd>{formatCoordinate(selected.x)}</dd>
              </div>
              <div>
                <dt>中心 Y</dt>
                <dd>{formatCoordinate(selected.y)}</dd>
              </div>
              <div>
                <dt>宽</dt>
                <dd>{formatCoordinate(selected.w)}</dd>
              </div>
              <div>
                <dt>高</dt>
                <dd>{formatCoordinate(selected.h)}</dd>
              </div>
            </dl>
            <button
              type="button"
              className="vision-danger-button"
              disabled={disabled}
              onClick={() => onDeleteBox(selectedIndex ?? 0)}
            >
              <Trash2 size={14} />
              删除选中框
            </button>
          </div>
        )}
      </section>

      <div className="vision-inspector-foot">
        <span className={dirty ? 'vision-draft-state is-dirty' : 'vision-draft-state'}>
          {dirty ? '有未保存修改' : '当前帧与已保存版本一致'}
        </span>
      </div>
    </aside>
  );
}
