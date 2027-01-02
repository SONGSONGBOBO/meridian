package dev.meridian.tv

internal data class SeekStep(
    val direction: Int,
    val deltaMs: Long,
    val targetMs: Long,
    val level: Int,
)

private val seekIntervals = longArrayOf(320L, 280L, 240L, 200L)
private val seekIncrements = longArrayOf(10_000L, 20_000L, 40_000L, 80_000L)

internal fun seekTarget(positionMs: Long, deltaMs: Long, durationMs: Long): Long {
    val start = positionMs.coerceAtLeast(0)
    val raw = start + deltaMs
    return if (durationMs > 0) raw.coerceIn(0, durationMs) else raw.coerceAtLeast(0)
}

internal class SeekHoldController {
    private var direction = 0
    private var active = false
    private var holdStartedAt = 0L
    private var lastAppliedAt = 0L
    private var targetMs = 0L

    fun reset() {
        direction = 0
        active = false
        holdStartedAt = 0L
        lastAppliedAt = 0L
        targetMs = 0L
    }

    fun onKey(
        direction: Int,
        eventTime: Long,
        repeatCount: Int,
        positionMs: Long,
        durationMs: Long,
    ): SeekStep? {
        if (direction != -1 && direction != 1) return null
        val now = eventTime.coerceAtLeast(0)
        if (
            !active ||
                this.direction != direction ||
                repeatCount == 0 ||
                now < lastAppliedAt
        ) {
            this.direction = direction
            active = true
            holdStartedAt = now
            lastAppliedAt = now
            targetMs = seekTarget(positionMs, direction * 10_000L, durationMs)
            return SeekStep(direction, direction * 10_000L, targetMs, 0)
        }

        val held = (now - holdStartedAt).coerceAtLeast(0)
        val level =
            when {
                held < 800L -> 0
                held < 1_800L -> 1
                held < 3_200L -> 2
                else -> 3
            }
        if (now - lastAppliedAt < seekIntervals[level]) return null
        val delta = direction * seekIncrements[level]
        targetMs = seekTarget(targetMs, delta, durationMs)
        lastAppliedAt = now
        return SeekStep(direction, delta, targetMs, level)
    }
}

internal fun seekFeedback(step: SeekStep): String {
    val action = if (step.direction > 0) "快进" else "快退"
    val seconds = kotlin.math.abs(step.deltaMs) / 1000
    return "$action $seconds 秒   ·   ${clockText(step.targetMs)}"
}
