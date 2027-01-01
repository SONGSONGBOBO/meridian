import type { Observation } from './types';

const SAFETY_CLASS_PATTERN =
  /(verification_required|verification|captcha|challenge|login|signin|sign_in|two.?factor|安全验证|验证码|验证|登录|挑战|人机)/i;
const CHALLENGE_TEXT_PATTERN =
  /(验证码|安全验证|人机验证|身份验证|二次验证|两步验证|双因素|请先登录|扫码登录|登录|sign\s*in|log\s*in|verification\s*code|verify\s+(?:that\s+)?you(?:'re| are)\s+human|prove\s+you(?:'re| are)\s+human|captcha|i'?m\s+not\s+a\s+robot|two[- ]factor|2fa|one[- ]time\s+code|enter\s+(?:the\s+)?code)/i;

export function isSafetyClassName(name: string): boolean {
  return SAFETY_CLASS_PATTERN.test(name.normalize('NFKC'));
}

/** Applied independently to both responses, before deciding if a result is stale. */
export function needsTakeover(
  observation: Observation | null | undefined,
  classes: readonly string[],
): boolean {
  if (!observation) return false;
  if (observation.blocked) return true;
  for (const detection of observation.detections ?? []) {
    const className = classes[detection.classId];
    if (typeof className === 'string' && isSafetyClassName(className)) return true;
  }
  return (observation.texts ?? []).some((item) =>
    CHALLENGE_TEXT_PATTERN.test(item.text.normalize('NFKC').toLowerCase()),
  );
}
