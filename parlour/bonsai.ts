import { defineAutomation, abort, type DeclaredDecision } from '@ajclarkson/homerun';
import { clamp } from '../lib/clamp.js';

// Twice a day, local time. The scheduler (node-cron, no timezone option) uses the process clock
// and the cluster sets TZ=Europe/London, so these are London times, DST included.
export const BONSAI_CRONS = ['0 8 * * *', '0 18 * * *'] as const;

const MIN_THRESHOLD = 5;
const MAX_THRESHOLD = 80;
// A full soak peaked at 64 %, so the wet threshold may not sit below 40 or above the sensor's 100.
const MIN_WET_THRESHOLD = 40;
const MAX_WET_THRESHOLD = 100;
// The probe reports on change, and soil drifts slowly, so a quiet spell is normal for a while.
// Six hours spans an overnight lull yet still catches a dead probe before the next-but-one check.
const MAX_SENSOR_AGE_MS = 6 * 60 * 60 * 1000;
const TITLE = 'Bonsai';

export const BONSAI_REASONS = {
  dry_notified: { outcome: 'acted', facts: ['moisture', 'threshold'] },
  wet_notified: { outcome: 'acted', facts: ['moisture', 'threshold'] },
  sensor_stale_notified: { outcome: 'acted', facts: ['moisture', 'age_minutes'] },
  automation_disabled: { outcome: 'declined' },
  moist_enough: { outcome: 'ignored' },
} as const;

type BonsaiDecision = DeclaredDecision<typeof BONSAI_REASONS>;

export interface BonsaiConfig {
  /** notify service name (domain `notify`), e.g. 'mobile_app_adams_iphone'. */
  notifyTarget: string;
}

interface BonsaiContext {
  alertEnabled: boolean;
  /** Clamped to 5-80; null only when the alert is off and the threshold is not needed. */
  threshold: number | null;
  moisture: number | null;
  /** Finite and within 0-100. */
  moistureUsable: boolean;
  /** Clamped to 40-100 and above `threshold`; null only when the alert is off. */
  wetThreshold: number | null;
  ageMinutes: number | null;
  /** Not usable, or last updated more than MAX_SENSOR_AGE_MS ago. */
  sensorStale: boolean;
}

const MOISTURE = 'sensor.parlour_sensor_bonsai_soil_moisture';
const ENABLED = 'input_boolean.parlour_automation_bonsai_alert_enabled';
const THRESHOLD = 'input_number.parlour_automation_bonsai_dry_threshold';
const WET_THRESHOLD = 'input_number.parlour_automation_bonsai_wet_threshold';

function parseNumber(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return NaN;
  return Number(raw);
}

/** Age in ms, or null when the timestamp is missing or unparseable (treated as stale). */
function ageMs(lastUpdated: string | undefined, nowMs: number): number | null {
  const updatedMs = Date.parse(lastUpdated ?? '');
  if (!Number.isFinite(updatedMs)) return null;
  // A clock skewed into the future must not read as negative age.
  return Math.max(nowMs - updatedMs, 0);
}

function notifyAction(target: string, message: string) {
  if (/undefined|NaN/.test(message)) throw new Error(`bonsai: malformed notification '${message}'`);
  return {
    type: 'ha.call_service' as const,
    domain: 'notify',
    service: target,
    data: { title: TITLE, message },
  };
}

export function makeBonsaiAutomation(config: BonsaiConfig) {
  const { notifyTarget } = config;
  if (notifyTarget.trim() === '') throw new Error('bonsai: notifyTarget must not be empty');

  return defineAutomation<BonsaiContext, typeof BONSAI_REASONS>({
    reasons: BONSAI_REASONS,
    id: 'parlour:bonsai',
    location: 'parlour',
    subsystem: 'bonsai',

    triggers: [
      ...BONSAI_CRONS.map(cron => ({ type: 'schedule' as const, cron })),
      { type: 'on_start' },
    ],

    context: (state) => {
      const enabled = state(ENABLED)?.state;
      if (enabled !== 'on' && enabled !== 'off') return abort('alert_toggle_unavailable');

      let threshold: number | null = null;
      let wetThreshold: number | null = null;
      if (enabled === 'on') {
        const rawThreshold = parseNumber(state(THRESHOLD)?.state);
        if (!Number.isFinite(rawThreshold)) return abort('threshold_unavailable');
        threshold = clamp(rawThreshold, MIN_THRESHOLD, MAX_THRESHOLD);
        const rawWet = parseNumber(state(WET_THRESHOLD)?.state);
        if (!Number.isFinite(rawWet)) return abort('wet_threshold_unavailable');
        wetThreshold = clamp(rawWet, MIN_WET_THRESHOLD, MAX_WET_THRESHOLD);
        // Equal or crossed thresholds would make every reading alert; stop rather than guess.
        if (wetThreshold <= threshold) return abort('thresholds_inverted');
      }

      const sensor = state(MOISTURE);
      const raw = parseNumber(sensor?.state);
      const moistureUsable = Number.isFinite(raw) && raw >= 0 && raw <= 100;
      const age = ageMs(sensor?.last_updated, Date.now());
      return {
        alertEnabled: enabled === 'on',
        threshold,
        wetThreshold,
        moisture: moistureUsable ? raw : null,
        moistureUsable,
        ageMinutes: age === null ? null : Math.round(age / 60_000),
        sensorStale: !moistureUsable || age === null || age > MAX_SENSOR_AGE_MS,
      };
    },

    reduce: (ctx): BonsaiDecision => {
      const { alertEnabled, threshold, wetThreshold, moisture, ageMinutes, sensorStale } = ctx;
      if (!alertEnabled) return { decision: 'no_action', reason: 'automation_disabled', actions: [] };

      if (sensorStale) {
        return {
          decision: 'notify',
          reason: 'sensor_stale_notified',
          facts: { moisture, age_minutes: ageMinutes },
          actions: [notifyAction(notifyTarget, 'Bonsai soil sensor has stopped reporting')],
        };
      }
      // Not stale implies usable and enabled implies a threshold; fail loudly if that ever breaks.
      if (moisture === null || threshold === null || wetThreshold === null) throw new Error('bonsai: fresh sensor without a value or threshold');

      if (moisture < threshold) {
        return {
          decision: 'notify',
          reason: 'dry_notified',
          facts: { moisture, threshold },
          actions: [notifyAction(notifyTarget, `Bonsai needs water: soil at ${moisture} % (dry below ${threshold} %)`)],
        };
      }
      if (moisture > wetThreshold) {
        return {
          decision: 'notify',
          reason: 'wet_notified',
          facts: { moisture, threshold: wetThreshold },
          actions: [notifyAction(notifyTarget, `Bonsai soil wetter than a full soak (${moisture} %): check for a stuck valve or standing water`)],
        };
      }
      return { decision: 'no_action', reason: 'moist_enough', actions: [] };
    },
  });
}

// Target is config, not logic: change the phone here without touching the rules above.
export default makeBonsaiAutomation({ notifyTarget: 'mobile_app_adams_iphone' });
