import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActionPanel } from '../actions/ActionPanel';
import { invoke } from '@tauri-apps/api/core';
import { getRuntime } from '../../../lib/runtime';
import { PicoSource, type Selection } from '../pico/PicoSource';
import { v2Limits } from '../pico/capabilities';
import type { CombatFrame } from '../factory/combat';
import type { Aim } from '../factory/calibration';
import {
  normalizeBackends,
  planRecognitionWarmup,
  validateInferenceBackends,
} from '../backends';
import { parseVisionProfile } from '../profile';
import type { Project, VisionPanelProps } from '../types';
import { RecognitionConfigBar } from './RecognitionConfigBar';
import { RecognitionResults } from './RecognitionResults';
import { RecognitionSourceBar } from './RecognitionSourceBar';
import { RecognitionStage } from './RecognitionStage';
import { PreviewControls } from './PreviewControls';
import { useHardExampleCollector } from './useHardExampleCollector';
import { useRecognitionConfig } from './useRecognitionConfig';
import { useRecognitionMedia } from './useRecognitionMedia';
import { useRecognitionModels } from './useRecognitionModels';
import { useRecognitionSession } from './useRecognitionSession';
import { useRecognitionWarmup } from './useRecognitionWarmup';
import './recognition.css';

// While reading text the fast detector updates the preview only. The rule
// editor and protocol state need a render only for an actual evidence change.
const EvidenceActions = memo(ActionPanel);
const FactoryPanel = lazy(() => import('../factory/FactoryPanel'));

export function RecognitionPanel({
  factory = false,
  suspended = false,
  project,
  selectedId,
  onSelect,
  onProject,
  pythonConfigured,
  backends,
  jevConfigured,
  onAnnotate,
}: VisionPanelProps & { factory?: boolean; suspended?: boolean }) {
  const [workingProject, setWorkingProject] = useState<Project>(project);
  const [synchronized, setSynchronized] = useState(true);
  const runtime = getRuntime();
  const canSelectPico = factory && runtime.desktop && runtime.platform === 'windows';
  const [localPico, setLocalPico] = useState(false);
  const [picoTesting, setPicoTesting] = useState(false);
  const [device, setDevice] = useState<Selection>({ serial: '', limits: v2Limits });
  const [combat, setCombat] = useState<CombatFrame | null>(null);
  const [aim, setAim] = useState<Aim | null>(null);
  const workingRef = useRef(project);
  const onProjectRef = useRef(onProject);
  const resetSessionRef = useRef<(message?: string) => void>(() => {});

  useEffect(() => {
    onProjectRef.current = onProject;
  }, [onProject]);

  useEffect(() => {
    const current = workingRef.current;
    if (
      project.id !== current.id ||
      project.revision > current.revision ||
      (project.revision === current.revision && project.images !== current.images)
    ) {
      workingRef.current = project;
      setWorkingProject(project);
    }
  }, [project]);

  const commitProject = useCallback((next: Project) => {
    workingRef.current = next;
    setWorkingProject(next);
    onProjectRef.current(next);
  }, []);

  const models = useRecognitionModels(project.id);
  const config = useRecognitionConfig(models.modelJobs, workingProject.classes);
  const effectiveBackends = useMemo(
    () => normalizeBackends(backends, { pythonConfigured }),
    [backends, pythonConfigured],
  );
  const activeProfile = parseVisionProfile(effectiveBackends.profile);
  const backendErrors = useMemo(
    () =>
      validateInferenceBackends(
        config.settings,
        models.modelJobs,
        effectiveBackends,
        activeProfile,
      ),
    [config.settings, models.modelJobs, effectiveBackends, activeProfile],
  );
  const settingsErrors = useMemo(
    () => Array.from(new Set([...config.settingsErrors, ...backendErrors])),
    [config.settingsErrors, backendErrors],
  );
  const warmupPlan = useMemo(
    () =>
      planRecognitionWarmup({
        backend: config.backend,
        modelId: config.modelId,
        ocr: config.ocr,
        modelJobs: models.modelJobs,
        backends: effectiveBackends,
      }),
    [config.backend, config.modelId, config.ocr, models.modelJobs, effectiveBackends],
  );
  const media = useRecognitionMedia({
    projectId: project.id,
    images: workingProject.images,
    selectedId,
    onSelect,
    beforeChange: (message) => resetSessionRef.current(message),
  });
  const session = useRecognitionSession({
    projectId: project.id,
    workingRef,
    availabilityErrors: backendErrors,
    settings: config.settings,
    settingsErrors: config.settingsErrors,
    rates: config.rates,
    channels: config.channels,
    skillHz: config.skillHz,
    readOnScene: config.readOnScene,
    source: media.source,
    sampleId: media.sampleId,
    selectedSample: media.selectedSample,
    imageError: media.imageError,
    videoUrl: media.videoUrl,
    videoName: media.videoName,
    videoGroup: media.videoGroup,
    videoReady: media.videoReady,
    videoError: media.videoError,
    videoRef: media.videoRef,
  });
  resetSessionRef.current = (message) => session.resetForContextChange(message);
  const warmupContextKey = [
    project.id,
    config.backend,
    config.modelId,
    config.ocr ? '1' : '0',
    media.source,
    media.sampleId,
    session.phase,
    session.acquiring ? '1' : '0',
  ].join('|');
  const warmup = useRecognitionWarmup(project.id, warmupContextKey);

  const collector = useHardExampleCollector({
    source: media.source,
    observation: session.evidence,
    frameId: session.evidenceId,
    confidence: config.confidence,
    error: session.error,
    analyzing: session.analyzing,
    hasFrame: session.frameReady,
    sample: media.selectedSample,
    classes: workingProject.classes,
    videoName: media.videoName,
    lastFrameRef: session.lastFrameRef,
    captureGroupRef: session.captureGroupRef,
    pauseForCollection: session.pauseForCollection,
    workingRef,
    commitProject,
  });

  function jumpToAnnotation(id: string) {
    if (!id) return;
    onSelect(id);
    onAnnotate(id);
  }

  function startRoiEditing() {
    session.resetForContextChange('');
    config.setRoiEditing(true);
  }

  function changeModel(modelId: string) {
    warmup.cancel();
    session.resetForContextChange('');
    config.setRoiEditing(false);
    config.setModelId(modelId);
  }

  function changeOcr(ocr: boolean) {
    warmup.cancel();
    session.resetForContextChange('');
    config.setRoiEditing(false);
    config.setOcr(ocr);
  }

  function changeBackend(backend: typeof config.backend) {
    warmup.cancel();
    session.resetForContextChange('');
    config.setRoiEditing(false);
    config.setBackend(backend);
  }

  function changeConfidence(confidence: number) {
    session.resetForContextChange('');
    config.setConfidence(confidence);
  }

  function changeRoiField(key: keyof typeof config.roiBase, value: string) {
    if (!config.setRoiField(key, value)) return;
    session.resetForContextChange('');
  }

  function changeRoi(next: NonNullable<typeof config.roi>) {
    session.resetForContextChange('');
    config.setRoi(next);
    config.setRoiEditing(false);
  }

  function clearRoi() {
    session.resetForContextChange('');
    config.setRoi(null);
    config.setRoiEditing(false);
  }

  function changeSource(next: typeof media.source, local = false) {
    if (local !== localPico) {
      session.resetForContextChange('已变更采集来源，请重新授权。');
      setLocalPico(local);
      setDevice({ serial: '', limits: v2Limits });
      session.setConsent(false);
    }
    warmup.cancel();
    media.selectSource(next);
    config.setRoiEditing(false);
  }

  function changeSample(id: string) {
    warmup.cancel();
    media.selectSample(id);
    config.setRoiEditing(false);
  }

  function chooseVideoFile(file: File) {
    warmup.cancel();
    config.setRoiEditing(false);
    media.selectVideoFile(file);
  }

  function startVideo() {
    warmup.cancel();
    config.setRoiEditing(false);
    void session.startVideoReplay();
  }

  function stopVideo() {
    warmup.cancel();
    config.setRoiEditing(false);
    session.stopActive('已停止视频回放与抽帧识别。');
  }

  function startDisplay() {
    warmup.cancel();
    config.setRoiEditing(false);
    if (localPico && (!device.target || !canSelectPico)) return;
    void session.startDisplayCapture(localPico ? device.target : undefined);
  }

  function stopDisplay() {
    warmup.cancel();
    config.setRoiEditing(false);
    session.stopActive('已主动停止窗口共享与识别。');
  }

  function runSample() {
    warmup.cancel();
    config.setRoiEditing(false);
    void session.runSampleInference();
  }

  const stopFromActions = session.handleActionPanelStop;
  const cancelWarmup = warmup.cancel;
  const setRoiEditing = config.setRoiEditing;
  const actionPanelStop = useCallback(() => {
    cancelWarmup();
    setRoiEditing(false);
    stopFromActions();
  }, [cancelWarmup, setRoiEditing, stopFromActions]);

  function runWarmup() {
    if (!warmupPlan.input) return;
    void warmup.run(warmupPlan.input);
  }

  const stageDimensions =
    media.source === 'sample'
      ? media.selectedSample
        ? { width: media.selectedSample.width, height: media.selectedSample.height }
        : null
      : media.source === 'video'
        ? media.videoDims
        : session.displayDims;

  const sampleDisabled =
    session.analyzing ||
    !media.sampleId ||
    !media.selectedSample ||
    media.imageLoading ||
    Boolean(media.imageError) ||
    settingsErrors.length > 0;
  const videoDisabled =
    !media.videoUrl ||
    !media.videoReady ||
    Boolean(media.videoError) ||
    settingsErrors.length > 0 ||
    session.acquiring;
  const displayRunning =
    media.source === 'display' && session.phase === 'running' && session.captureActive;
  const displayDisabled =
    !session.consent ||
    (localPico ? picoTesting || !device.target : !session.captureSupport.supported) ||
    settingsErrors.length > 0 ||
    session.acquiring;
  const localBinding = localPico ? {
    captureId: session.nativeId ?? '',
    serial: device.serial,
    limits: device.limits,
    invoke,
  } : undefined;

  return (
    <section className={`vr-root${session.phase === 'running' ? ' is-running' : ''}`} aria-label={factory ? '自动化工厂' : '识别与动作联动'}>
      <RecognitionSourceBar
        selectLocal={canSelectPico ? () => changeSource('display', true) : undefined}
        localPico={localPico && <PicoSource project={project.id} value={device} change={setDevice} onTesting={setPicoTesting}
          locked={displayRunning || session.acquiring} />}
        factory={factory}
        source={media.source}
        onSourceChange={changeSource}
        samples={workingProject.images}
        sampleId={media.sampleId}
        selectedSample={media.selectedSample}
        imageLoading={media.imageLoading}
        imageError={media.imageError}
        analyzing={session.analyzing}
        sampleDisabled={sampleDisabled}
        onSampleChange={changeSample}
        onRunSample={runSample}
        onJumpSample={activeProfile === 'runtime' ? undefined : () => jumpToAnnotation(media.sampleId)}
        videoName={media.videoName}
        videoUrl={media.videoUrl}
        videoReady={media.videoReady}
        videoError={media.videoError}
        phase={session.phase}
        videoDisabled={videoDisabled}
        onVideoFile={chooseVideoFile}
        onStartVideo={startVideo}
        onStopVideo={stopVideo}
        consent={session.consent}
        onConsentChange={session.setConsent}
        captureSupport={session.captureSupport}
        acquiring={session.acquiring}
        displayRunning={displayRunning}
        displayDisabled={displayDisabled}
        onStartDisplay={startDisplay}
        onStopDisplay={stopDisplay}
      />

      <RecognitionConfigBar
        source={media.source}
        backends={effectiveBackends}
        backend={config.backend}
        onBackendChange={changeBackend}
        warmupPlan={warmupPlan}
        warmupRunning={warmup.running}
        warmupResult={warmup.result}
        warmupError={warmup.error}
        onWarmup={runWarmup}
        onWarmupCancel={() => warmup.cancel()}
        modelJobs={models.modelJobs}
        modelsLoading={models.loading}
        modelsError={models.error}
        onRefreshModels={() => void models.loadModels()}
        modelId={config.modelId}
        onModelChange={changeModel}
        ocr={config.ocr}
        onOcrChange={changeOcr}
        confidence={config.confidence}
        onConfidenceChange={changeConfidence}
        rates={config.rates}
        onDetectionRate={config.setDetectionHz}
        onTextRate={config.setTextHz}
        skillHz={config.skillHz}
        onSkillRate={config.setSkillHz}
        skills={session.skills}
        hasScenes={config.channels.scenes.size > 0}
        readOnScene={config.readOnScene}
        onSceneReading={config.setReadOnScene}
        roi={config.roi}
        roiEditing={config.roiEditing}
        roiBase={config.roiBase}
        onRoiField={changeRoiField}
        onStartRoiEdit={startRoiEditing}
        onCancelRoiEdit={() => config.setRoiEditing(false)}
        onClearRoi={clearRoi}
        settingsErrors={settingsErrors}
        phase={session.phase}
        acquiring={session.acquiring}
        stats={session.stats}
      />

      {factory && (
        <Suspense fallback={<p className="vr-inline-hint">正在加载工作流…</p>}>
          <FactoryPanel
            project={workingProject}
            inference={config.settings}
            group={session.captureGroupRef.current}
            onCommit={activeProfile === 'runtime' ? undefined : commitProject}
            onAnnotate={activeProfile === 'runtime' ? undefined : jumpToAnnotation}
            onCombat={setCombat}
            onAim={setAim}
            previewRef={session.previewRef}
            sampleUrl={media.source === 'sample' ? media.imageUrl : null}
            modelId={config.modelId}
            detectionHz={config.rates.capture}
            setDetectionHz={config.setDetectionHz}
            context={JSON.stringify([
              workingProject.revision, config.settings, media.source, media.videoUrl,
              media.sampleId, session.captureGroupRef.current, stageDimensions, session.scene, session.nativeId,
              localPico ? [device.serial, device.limits.maxActions, device.limits.maxRunMs,
                device.limits.maxHoldMs, device.limits.maxPatterns, device.limits.stateLeaseMs].join(':') : '',
            ])}
            input={{
              local: localBinding,
              dimensions: stageDimensions,
              image: session.lastFrameRef.current,
              observation: session.evidence,
              frameId: session.evidenceId,
              checkingText: session.readingFrame !== null,
              running: !suspended && session.phase === 'running' && media.source !== 'sample',
              live: session.live && session.consent,
              hasLiveTrack: session.hasLiveTrack,
            }}
            onStop={actionPanelStop}
          />
        </Suspense>
      )}

      <div className="vr-workspace">
        <div className="vr-main-column">
          <RecognitionStage
            project={workingProject}
            combat={session.evidenceId === session.frameId ? combat : null}
            aim={session.evidenceId === session.frameId ? aim : null}
            source={media.source}
            imageUrl={media.imageUrl}
            imageLoading={media.imageLoading}
            imageError={media.imageError}
            imageLabel={media.selectedSample?.name ?? ''}
            videoUrl={media.videoUrl}
            videoLabel={media.videoName}
            videoReady={media.videoReady}
            videoError={media.videoError}
            captureActive={session.captureActive}
            previewRef={session.previewRef}
            frameId={session.frameId}
            synchronized={(localPico || synchronized) && session.phase === 'running'}
            dimensions={stageDimensions}
            observation={
              session.matched?.frameId === session.frameId
                ? session.matched.observation
                : session.observation
            }
            roi={config.roi}
            roiVisible={config.ocr}
            roiEditing={config.roiEditing}
            onRoiChange={changeRoi}
            onRoiEditingChange={(editing) => {
              if (!editing) config.setRoiEditing(false);
            }}
            videoRef={media.videoRef}
            onVideoMetadata={media.markVideoMetadata}
            onVideoError={(message) => {
              media.markVideoError(message);
              session.stopForVideoError(message);
            }}
            onVideoEnded={session.handleVideoEnded}
          />
          {session.phase === 'running' && !localPico && media.source !== 'sample' && (
            <PreviewControls
              videoRef={media.videoRef}
              replay={media.source === 'video'}
              synchronized={synchronized}
              onChange={setSynchronized}
            />
          )}
          <div className="vr-main-hint">
            {media.source === 'sample' && '静态图片仅作预览与单次识别，不参与实时联动。'}
            {media.source === 'video' && session.phase !== 'running' &&
              '开始后可在识别帧和实时原画之间切换，暂停回放时停止取帧。'}
            {media.source === 'display' &&
              '共享会话仅在本页可见期间生效；不可用于验证码求解或绕过安全挑战。'}
          </div>
        </div>

        <RecognitionResults
          project={workingProject}
          observation={session.observation}
          frameId={session.frameId}
          live={session.live}
          confidence={config.confidence}
          error={session.error}
          notice={session.notice}
          analyzing={session.analyzing}
          running={session.phase === 'running'}
          stats={session.stats}
          ocrEnabled={config.ocr}
          hasModel={Boolean(config.modelId)}
          skills={session.skills}
          scene={session.scene}
          combinedStream={session.combinedStream}
          matched={session.matched}
          readingFrame={session.readingFrame}
          showStreamStats={media.source !== 'sample'}
          collectPlan={collector.collectPlan}
          collecting={collector.collecting}
          collectMessage={collector.collectMessage}
          collectedId={collector.collectedId}
          onCollect={collector.collect}
          onJumpAnnotation={activeProfile === 'runtime' ? undefined : jumpToAnnotation}
        />
      </div>

      {!factory && (
        <section className="vr-action-dock" aria-label="动作联动与人工确认">
          <EvidenceActions
            project={workingProject}
            observation={session.evidence}
            frameId={session.evidenceId}
            checkingText={session.readingFrame !== null}
            jevConfigured={jevConfigured}
            live={session.live}
            onStop={actionPanelStop}
          />
        </section>
      )}
    </section>
  );
}
