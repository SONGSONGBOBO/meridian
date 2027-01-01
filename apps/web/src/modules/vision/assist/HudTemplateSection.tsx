import { Check, ChevronDown, LoaderCircle, ScanSearch } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import type { Project } from '../types';
import {
  CANDIDATE_PAGE_SIZE,
  MAX_MATCH_BATCH,
  MAX_MATCH_OFFSET,
  MAX_MATCH_THRESHOLD,
  MIN_MATCH_THRESHOLD,
} from './assist-types.ts';
import { AssistEmpty, AssistSectionHeading } from './AssistDialogParts';
import type { HudMatchController } from './useHudMatch';

interface HudTemplateSectionProps {
  project: Project;
  hud: HudMatchController;
  disabled: boolean;
  locked: boolean;
}

export function HudTemplateSection({
  project,
  hud,
  disabled,
  locked,
}: HudTemplateSectionProps) {
  const {
    reviewedSources,
    sourceId,
    sourceSample,
    sourceBox,
    boxIndex,
    threshold,
    offsetPx,
    candidateFilter,
    visibleCandidateLimit,
    normalizedCandidateFilter,
    compatibleSamples,
    filteredCandidates,
    visibleCandidates,
    effectiveSelectedIds,
    scanBusy,
    hudApplying,
  } = hud;
  const panelLocked = scanBusy || hudApplying;
  const sourceBoxPreview =
    sourceBox && sourceSample
      ? `${project.classes[sourceBox.classId] ?? `class ${sourceBox.classId}`} · 中心 ${sourceBox.x.toFixed(3)}, ${sourceBox.y.toFixed(3)} · ${sourceBox.w.toFixed(3)}×${sourceBox.h.toFixed(3)}`
      : '';

  return (
    <section className="va-section" aria-labelledby="va-template-heading">
      <AssistSectionHeading
        id="va-template-heading"
        title="1. 选固定 HUD 技能图标模板"
        description={`适用于 HUD 固定位置图标：仅匹配同分辨率或精确同宽高比的帧，在模板中心 ±${offsetPx} px 内搜索，不做全图检测。`}
        badge="已审帧"
        badgeClassName="va-step-pill"
      />

      {reviewedSources.length === 0 ? (
        <AssistEmpty>
          当前项目还没有“已审核且带框”的样本。请先在标注页人工确认一个 HUD 技能框。
        </AssistEmpty>
      ) : (
        <>
          <label className="va-field">
            <span>模板来源帧</span>
            <select
              className="va-select"
              value={sourceId ?? ''}
              onChange={(event) => hud.chooseSource(event.target.value)}
              disabled={locked}
            >
              {reviewedSources.map((sample) => (
                <option key={sample.id} value={sample.id}>
                  {sample.name}（{sample.width}×{sample.height}，{sample.boxes.length} 框）
                </option>
              ))}
            </select>
          </label>

          {sourceSample ? (
            <fieldset className="va-fieldset">
              <legend>选择要复用的已审框</legend>
              <div className="va-box-list">
                {sourceSample.boxes.map((box, index) => (
                  <label
                    key={`${index}:${box.classId}:${box.x}:${box.y}:${box.w}:${box.h}`}
                    className="va-radio-row"
                  >
                    <input
                      type="radio"
                      name="va-template-box"
                      checked={boxIndex === index}
                      onChange={() => hud.chooseTemplateBox(index)}
                      disabled={locked}
                    />
                    <span className="va-radio-main">
                      <strong>
                        #{index + 1} {project.classes[box.classId] ?? `class ${box.classId}`}
                      </strong>
                      <span>
                        中心 {box.x.toFixed(3)}, {box.y.toFixed(3)} · 尺寸{' '}
                        {box.w.toFixed(3)}×{box.h.toFixed(3)}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}

          {sourceBox ? (
            <div className="va-template-summary">
              <Check size={14} aria-hidden="true" />
              <span>{sourceBoxPreview}</span>
            </div>
          ) : (
            <div className="va-inline-hint">请手工点选一个框；不会自动猜测模板。</div>
          )}
        </>
      )}

      <div className="va-settings-grid">
        <label className="va-range-field">
          <span>
            命中阈值 <strong>{threshold.toFixed(2)}</strong>
          </span>
          <input
            type="range"
            min={MIN_MATCH_THRESHOLD}
            max={MAX_MATCH_THRESHOLD}
            step={0.01}
            value={threshold}
            onChange={(event) => hud.setThreshold(Number(event.target.value))}
            disabled={panelLocked}
          />
          <small>扫描后拖动可立即重新筛选已有分数，无需重扫。</small>
        </label>
        <label className="va-range-field">
          <span>
            小偏移范围 <strong>±{offsetPx} px</strong>
          </span>
          <input
            type="range"
            min={0}
            max={MAX_MATCH_OFFSET}
            step={1}
            value={offsetPx}
            onChange={(event) => hud.changeOffset(Number(event.target.value))}
            disabled={panelLocked}
          />
          <small>按模板原图像素计；低信息纹理会在比较前过滤。</small>
        </label>
      </div>

      <div className="va-subsection-heading">
        <div>
          <h4>2. 选择空白未审样本（本批最多 {MAX_MATCH_BATCH} 帧）</h4>
          <p>仅列出未审、无框且几何兼容的样本；不会读取未勾选的帧。</p>
        </div>
        <span className="va-count-pill">
          已选 {effectiveSelectedIds.size}/{MAX_MATCH_BATCH}
        </span>
      </div>

      <div className="va-candidate-tools">
        <Input
          value={candidateFilter}
          onChange={(event) => hud.setCandidateFilter(event.target.value)}
          placeholder="筛选文件名或分组"
          aria-label="筛选候选样本"
          className="va-search"
          disabled={panelLocked}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={hud.selectFirstBatch}
          disabled={
            panelLocked ||
            filteredCandidates.length === 0 ||
            effectiveSelectedIds.size >= MAX_MATCH_BATCH
          }
        >
          选入本批
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={hud.clearSelectedCandidates}
          disabled={panelLocked || effectiveSelectedIds.size === 0}
        >
          清空
        </Button>
      </div>

      {!sourceBox ? (
        <AssistEmpty compact>选定模板框后，这里会列出可匹配的下一批空白未审帧。</AssistEmpty>
      ) : compatibleSamples.length === 0 ? (
        <AssistEmpty compact>
          没有符合“空白未审 + 同分辨率/同宽高比”的候选帧。
        </AssistEmpty>
      ) : (
        <>
          <div className="va-candidate-list">
            {visibleCandidates.map((sample) => {
              const checked = effectiveSelectedIds.has(sample.id);
              return (
                <label
                  key={sample.id}
                  className={`va-candidate-row${checked ? ' selected' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => hud.toggleCandidate(sample.id)}
                    disabled={
                      panelLocked ||
                      (!checked && effectiveSelectedIds.size >= MAX_MATCH_BATCH)
                    }
                  />
                  <span className="va-candidate-name">
                    <strong>{sample.name}</strong>
                    <span>
                      分组 {sample.group || '—'} · {sample.width}×{sample.height}
                    </span>
                  </span>
                  <span className="va-status-dot">空白未审</span>
                </label>
              );
            })}
          </div>
          <div className="va-list-footer">
            <span>
              共 {compatibleSamples.length} 帧兼容，当前显示 {visibleCandidates.length} 帧
              {normalizedCandidateFilter ? `（筛选后 ${filteredCandidates.length}）` : ''}
            </span>
            {visibleCandidateLimit < filteredCandidates.length ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  hud.setVisibleCandidateLimit((value) => value + CANDIDATE_PAGE_SIZE)
                }
              >
                <ChevronDown size={13} aria-hidden="true" />
                显示更多
              </Button>
            ) : null}
          </div>
        </>
      )}

      <div className="va-run-row">
        <Button
          variant="primary"
          size="sm"
          onClick={() => void hud.runHudMatch()}
          disabled={disabled || locked || !sourceBox || effectiveSelectedIds.size === 0}
        >
          {scanBusy ? (
            <LoaderCircle size={14} className="va-spin" aria-hidden="true" />
          ) : (
            <ScanSearch size={14} aria-hidden="true" />
          )}
          开始本地匹配（{effectiveSelectedIds.size} 帧）
        </Button>
        <span>Worker 串行匹配，主线程只做轻量裁剪；取消不会写入任何框。</span>
      </div>
    </section>
  );
}
