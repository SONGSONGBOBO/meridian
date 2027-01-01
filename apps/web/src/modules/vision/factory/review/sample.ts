import { needsTakeover } from '../../safety.ts';
import { detectionsToPendingBoxes } from '../../training/model.ts';
import { hardExampleName } from '../../recognition/logic.ts';
import type { VisionApi } from '../../api';
import type { Project } from '../../types';
import type { RecordedFrame, Recording } from './journal.ts';

/** Preserve the recording group. Only update a just-created, unreviewed
 * sample, and keep it if a concurrent edit prevents saving its boxes. */
export async function collectRecorded(
  record: Recording, frame: RecordedFrame, project: Project, signal: AbortSignal,
  api: Pick<VisionApi, 'addImage' | 'saveImage'>,
  commit: (project: Project) => void,
) {
  if (record.projectId !== project.id || !frame.image || record.restricted || record.source === 'demo' || !record.group ||
    !record.frames.includes(frame) || !record.classes.every((name, index) => project.classes[index] === name) ||
    needsTakeover({ blocked: false, detections: frame.boxes, texts: [], latencyMs: 0 }, project.classes)) {
    throw new Error('缺少可用的同帧画面或类别不匹配');
  }
  signal.throwIfAborted();
  const name = hardExampleName(record.source, 'factory-' + record.id, frame.id, record.group);
  const { revision, image } = await api.addImage(project.id, project.revision, frame.image, name, record.group, signal);
  signal.throwIfAborted();
  if (image.reviewed || image.boxes.length || project.images.some((old) => old.id === image.id)) {
    throw new Error('已有样本不会被覆盖');
  }
  const added = { ...project, revision, images: [...project.images, image] };
  commit(added);
  const boxes = detectionsToPendingBoxes(frame.boxes, project.classes);
  if (!boxes.length) return { id: image.id, message: '已加入待审，未自动确认负样本' };
  try {
    const saved = await api.saveImage(project.id, image.id, revision, boxes, false, signal);
    signal.throwIfAborted();
    commit({ ...added, revision: saved.revision, images: [...project.images, saved.image] });
    return { id: image.id, message: '已加入待审，检测框需人工复核' };
  } catch {
    signal.throwIfAborted();
    return { id: image.id, message: '原图已加入待审，检测框未写入，请人工补充' };
  }
}
