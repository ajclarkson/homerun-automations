import { defineAutomation, abort, type DeclaredDecision } from '@ajclarkson/homerun';
import { clamp } from '../lib/clamp.js';

const VALVE = 'switch.parlour_valve_bonsai';
const RUN_TIMES = 'number.parlour_valve_bonsai_watering_times';
const MOISTURE = 'sensor.parlour_sensor_bonsai_soil_moisture';
const MOISTURE_AT_START = 'input_number.parlour_automation_bonsai_moisture_at_start';
const ENABLED = 'input_boolean.parlour_automation_bonsai_alert_enabled';

export const MAX_ON_TIMER = 'parlour:bonsai_pump:max_on';
export const RESULT_CHECK_TIMER = 'parlour:bonsai_pump:result_check';

const MIN_MS = 60_000;
// The valve's run length is configured in seconds; anything outside 1-1800 s is a bad reading.
const MIN_RUN_SECONDS = 1;
const MAX_RUN_SECONDS = 1800;
// Slack over the configured run before the pump counts as stuck.
const STUCK_MARGIN_MS = 5 * MIN_MS;
const MIN_MAX_ON_MS = 2 * MIN_MS;
// Also the delay when the run length is unknown, so a stuck valve is still caught.
const MAX_MAX_ON_MS = 40 * MIN_MS;
// Water takes 10-25 min to reach the probe in dry soil; 60 min covers the slow end.
const RESULT_CHECK_DELAY_MS = 60 * MIN_MS;
/**
 * Smallest soil-moisture rise (percentage points) that shows a run reached the soil.
 * An 18 min run (about 185 ml) adds about 25 points (about 7.5 ml per point, from the
 * 14 December soak), so under 5 means the water did not arrive. A code constant, not a helper:
 * an unset helper reads 0, which would mark every run as confirmed.
 */
export const MIN_EXPECTED_RISE = 5;
/** Stored in moisture_at_start when the soil reading was unusable at the start. */
const UNKNOWN_MOISTURE = -1;
const TITLE = 'Bonsai';

export const BONSAI_PUMP_REASONS = {
  pump_started_notified: { outcome: 'acted', facts: ['run_minutes', 'moisture'] },
  pump_finished_notified: { outcome: 'acted', facts: ['run_minutes'] },
  pump_stuck_notified: { outcome: 'acted', facts: ['run_minutes'] },
  watering_confirmed_notified: { outcome: 'acted', facts: ['moisture_start', 'moisture_now'] },
  watering_not_effective_notified: { outcome: 'acted', facts: ['moisture_start', 'moisture_now'] },
  watering_result_unknown_notified: { outcome: 'acted', facts: [] },
  automation_disabled: { outcome: 'declined' },
  pump_state_sync: { outcome: 'ignored' },
  pump_already_off: { outcome: 'ignored' },
} as const;

type PumpDecision = DeclaredDecision<typeof BONSAI_PUMP_REASONS>;

export interface BonsaiPumpConfig {
  /** notify service name (domain `notify`), e.g. 'mobile_app_adams_iphone'. */
  notifyTarget: string;
}

type Kind = 'started' | 'finished' | 'sync' | 'max_on' | 'result_check';

interface PumpContext {
  alertEnabled: boolean;
  kind: Kind;
  /** A sync that leaves the valve on (start-up or via unavailable) must still arm max_on. */
  valveOn: boolean;
  /** Configured run length in minutes, null when outside 1-1800 s. */
  runMinutes: number | null;
  /** Minutes the valve has been on (finished: from the old state; max_on: from the current one). */
  elapsedMinutes: number | null;
  /** Soil now, null when unusable (not finite or outside 0-100). */
  moisture: number | null;
  /** Soil stored at the start, null when -1 or unusable. */
  moistureStart: number | null;
}

function parseNumber(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return NaN;
  return Number(raw);
}

/** A soil reading, or null when missing, non-numeric or outside 0-100. */
function usableMoisture(raw: string | undefined): number | null {
  const n = parseNumber(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Whole minutes since an ISO timestamp, or null when missing or unparseable. Never negative. */
function minutesSince(iso: string | undefined, nowMs: number): number | null {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return null;
  return Math.round(Math.max(nowMs - ms, 0) / MIN_MS);
}

function classify(event: { type: string; timerKey?: string; old_state?: { state: string }; new_state?: { state: string } }): Kind {
  if (event.type === 'timer_expired') {
    if (event.timerKey === MAX_ON_TIMER) return 'max_on';
    if (event.timerKey === RESULT_CHECK_TIMER) return 'result_check';
    throw new Error(`bonsai_pump: unexpected timer '${event.timerKey}'`);
  }
  const from = event.old_state?.state;
  const to = event.new_state?.state;
  if (event.type === 'state_changed' && from === 'off' && to === 'on') return 'started';
  if (event.type === 'state_changed' && from === 'on' && to === 'off') return 'finished';
  return 'sync';
}

function notifyAction(target: string, message: string) {
  if (/undefined|NaN/.test(message)) throw new Error(`bonsai_pump: malformed notification '${message}'`);
  return {
    type: 'ha.call_service' as const,
    domain: 'notify',
    service: target,
    data: { title: TITLE, message },
  };
}

function startTimer(timerKey: string, delayMs: number) {
  return { type: 'timer.start' as const, timerKey, delayMs: clamp(Math.round(delayMs), MIN_MAX_ON_MS, RESULT_CHECK_DELAY_MS) };
}

const cancelTimer = (timerKey: string) => ({ type: 'timer.cancel' as const, timerKey });

function show(n: number | null): string {
  return n === null ? 'unknown' : String(n);
}

function reduceStarted(ctx: PumpContext, target: string): PumpDecision {
  const { runMinutes, moisture } = ctx;
  const delayMs = runMinutes === null ? MAX_MAX_ON_MS
    : clamp(runMinutes * MIN_MS + STUCK_MARGIN_MS, MIN_MAX_ON_MS, MAX_MAX_ON_MS);
  return {
    decision: 'notify',
    reason: 'pump_started_notified',
    facts: { run_minutes: runMinutes, moisture },
    actions: [
      notifyAction(target, `Bonsai watering started: ${show(runMinutes)} min run, soil at ${show(moisture)} %`),
      {
        type: 'ha.call_service',
        domain: 'input_number',
        service: 'set_value',
        target: { entity_id: MOISTURE_AT_START },
        data: { value: moisture ?? UNKNOWN_MOISTURE },
      },
      startTimer(MAX_ON_TIMER, delayMs),
      cancelTimer(RESULT_CHECK_TIMER),
    ],
  };
}

function reduceFinished(ctx: PumpContext, target: string): PumpDecision {
  return {
    decision: 'notify',
    reason: 'pump_finished_notified',
    facts: { run_minutes: ctx.elapsedMinutes },
    actions: [
      notifyAction(target, `Bonsai watering finished after ${show(ctx.elapsedMinutes)} min`),
      cancelTimer(MAX_ON_TIMER),
      startTimer(RESULT_CHECK_TIMER, RESULT_CHECK_DELAY_MS),
    ],
  };
}

function reduceMaxOn(ctx: PumpContext, target: string): PumpDecision {
  if (!ctx.valveOn) return { decision: 'no_action', reason: 'pump_already_off', actions: [] };
  return {
    decision: 'notify',
    reason: 'pump_stuck_notified',
    facts: { run_minutes: ctx.elapsedMinutes },
    actions: [notifyAction(target, `Bonsai pump still running after ${show(ctx.elapsedMinutes)} min: check it`)],
  };
}

function reduceResult(ctx: PumpContext, target: string): PumpDecision {
  const { moistureStart: start, moisture: now } = ctx;
  if (start === null || now === null) {
    return {
      decision: 'notify',
      reason: 'watering_result_unknown_notified',
      actions: [notifyAction(target, 'Bonsai watering result unknown: soil reading unavailable')],
    };
  }
  const facts = { moisture_start: start, moisture_now: now };
  if (now - start >= MIN_EXPECTED_RISE) {
    return {
      decision: 'notify',
      reason: 'watering_confirmed_notified',
      facts,
      actions: [notifyAction(target, `Bonsai watering reached the soil: ${start} % → ${now} %`)],
    };
  }
  return {
    decision: 'notify',
    reason: 'watering_not_effective_notified',
    facts,
    actions: [notifyAction(target, `Bonsai pump ran but the soil didn't get wetter (${start} % → ${now} %): check the water container and dripper`)],
  };
}

/** Bookkeeping only, except a valve left on, which arms max_on at the full cap. */
function reduceSync(ctx: PumpContext): PumpDecision {
  return {
    decision: 'no_action',
    reason: 'pump_state_sync',
    actions: ctx.valveOn ? [startTimer(MAX_ON_TIMER, MAX_MAX_ON_MS)] : [],
  };
}

export function makeBonsaiPumpAutomation(config: BonsaiPumpConfig) {
  const { notifyTarget } = config;
  if (notifyTarget.trim() === '') throw new Error('bonsai_pump: notifyTarget must not be empty');

  return defineAutomation<PumpContext, typeof BONSAI_PUMP_REASONS>({
    reasons: BONSAI_PUMP_REASONS,
    id: 'parlour:bonsai_pump',
    location: 'parlour',
    subsystem: 'bonsai_pump',

    triggers: [
      { type: 'state_changed', entity: VALVE },
      { type: 'timer_expired', timerKey: MAX_ON_TIMER },
      { type: 'timer_expired', timerKey: RESULT_CHECK_TIMER },
      { type: 'on_start' },
    ],

    context: (state, _ha, event) => {
      const enabled = state(ENABLED)?.state;
      if (enabled !== 'on' && enabled !== 'off') return abort('alert_toggle_unavailable');

      const valve = state(VALVE);
      const nowMs = Date.now();
      const runSeconds = parseNumber(state(RUN_TIMES)?.state);
      const runUsable = Number.isFinite(runSeconds) && runSeconds >= MIN_RUN_SECONDS && runSeconds <= MAX_RUN_SECONDS;
      const kind = classify(event);
      // A state_changed with the same state (attribute update) is not a transition.
      const sameState = event.type === 'state_changed' && event.old_state?.state === event.new_state?.state;
      const startMoisture = parseNumber(state(MOISTURE_AT_START)?.state);

      return {
        alertEnabled: enabled === 'on',
        kind: sameState ? 'sync' : kind,
        valveOn: valve?.state === 'on' && !sameState,
        runMinutes: runUsable ? round1(runSeconds / 60) : null,
        elapsedMinutes: kind === 'finished' && event.type === 'state_changed'
          ? minutesSince(event.old_state?.last_changed, nowMs)
          : minutesSince(valve?.last_changed, nowMs),
        moisture: usableMoisture(state(MOISTURE)?.state),
        moistureStart: Number.isFinite(startMoisture) && startMoisture >= 0 ? usableMoisture(String(startMoisture)) : null,
      };
    },

    reduce: (ctx): PumpDecision => {
      if (!ctx.alertEnabled) return { decision: 'no_action', reason: 'automation_disabled', actions: [] };
      switch (ctx.kind) {
        case 'started': return reduceStarted(ctx, notifyTarget);
        case 'finished': return reduceFinished(ctx, notifyTarget);
        case 'max_on': return reduceMaxOn(ctx, notifyTarget);
        case 'result_check': return reduceResult(ctx, notifyTarget);
        case 'sync': return reduceSync(ctx);
      }
    },
  });
}

// Target is config, not logic: change the phone here without touching the rules above.
export default makeBonsaiPumpAutomation({ notifyTarget: 'mobile_app_adams_iphone' });
