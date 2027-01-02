export const HOLD_DEFAULT_DETECTION_HZ = 3;
export const HOLD_MIN_DETECTION_HZ = 4;
export const HOLD_RECOMMENDED_DETECTION_HZ = 6;

export function holdCadenceRequired(input: {
  local: boolean;
  verifiedV3: boolean;
  usesHold: boolean;
  modelSelected: boolean;
}) {
  return input.local && input.verifiedV3 && input.usesHold && input.modelSelected;
}

export function holdCadenceBlocked(required: boolean, detectionHz: number) {
  return required && (!Number.isFinite(detectionHz) || detectionHz < HOLD_MIN_DETECTION_HZ);
}

export class HoldCadencePolicy {
  private readonly initial: number;
  private seen: number;
  private userChanged = false;
  private autoUsed: boolean;
  private autoSetting = false;
  private wasRequired = false;

  constructor(initialHz: number) {
    this.initial = initialHz;
    this.seen = initialHz;
    this.autoUsed = initialHz !== HOLD_DEFAULT_DETECTION_HZ;
  }

  next(input: { required: boolean; busy: boolean; detectionHz: number }) {
    if (input.detectionHz !== this.seen) {
      if (this.autoSetting) this.autoSetting = false;
      else this.userChanged = true;
      this.seen = input.detectionHz;
    }
    const becameRequired = input.required && !this.wasRequired;
    this.wasRequired = input.required;
    if (!becameRequired || input.busy || this.userChanged || this.autoUsed) return null;
    if (this.initial !== HOLD_DEFAULT_DETECTION_HZ ||
        input.detectionHz !== HOLD_DEFAULT_DETECTION_HZ) return null;
    this.autoUsed = true;
    this.autoSetting = true;
    return HOLD_RECOMMENDED_DETECTION_HZ;
  }
}
