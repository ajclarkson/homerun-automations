import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testAbort } from '@ajclarkson/homerun/testing';
import { testDeclared } from '../lib/declared-outcome.js';
import automation, { makeBonsaiAutomation } from './bonsai.js';

const NOW = new Date('2026-12-15T08:00:00.000Z');
const HOUR_MS = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

const event = { type: 'schedule' as const, cron: '0 8 * * *', correlation_id: 'c' };

function run(over: { enabled?: string; threshold?: string | null; moisture?: string; updated?: string } = {}) {
  const { enabled = 'on', threshold = '35', moisture = '50', updated = ago(60_000) } = over;
  const state: Record<string, { state: string; last_updated?: string }> = {
    'input_boolean.parlour_automation_bonsai_alert_enabled': { state: enabled },
    'sensor.parlour_sensor_bonsai_soil_moisture': { state: moisture, last_updated: updated },
  };
  if (threshold !== null) state['input_number.parlour_automation_bonsai_dry_threshold'] = { state: threshold };
  return { event, state } as Parameters<typeof testDeclared>[1];
}

describe('bonsai dry alert', () => {
  it('notifies with the value and threshold when the soil is below the threshold', () => {
    const r = testDeclared(automation, run({ moisture: '27.3' }));
    expect(r).toMatchObject({ reason: 'dry_notified', outcome: 'acted', facts: { moisture: 27.3, threshold: 35 } });
    expect(r.actions).toEqual([{
      type: 'ha.call_service', domain: 'notify', service: 'mobile_app_adams_iphone',
      data: { title: 'Bonsai', message: 'Bonsai needs water: soil at 27.3 % (dry below 35 %)' },
    }]);
  });

  it('does not notify exactly at the threshold', () => {
    const r = testDeclared(automation, run({ moisture: '35' }));
    expect(r).toMatchObject({ reason: 'moist_enough', outcome: 'ignored' });
    expect(r.actions ?? []).toEqual([]);
  });

  it('ignores moist soil', () => {
    expect(testDeclared(automation, run({ moisture: '60' })).reason).toBe('moist_enough');
  });

  it.each([
    ['unavailable', { moisture: 'unavailable' }],
    ['non-numeric', { moisture: 'wet' }],
    ['empty', { moisture: '' }],
    ['above 100', { moisture: '120' }],
    ['negative', { moisture: '-3' }],
    ['not updated for over 6 h', { updated: ago(6 * HOUR_MS + 60_000) }],
    ['missing timestamp', { updated: '' }],
  ])('notifies that the sensor stopped reporting when it is %s', (_n, over) => {
    const r = testDeclared(automation, run(over));
    expect(r).toMatchObject({ reason: 'sensor_stale_notified', outcome: 'acted' });
    expect(r.actions).toEqual([{
      type: 'ha.call_service', domain: 'notify', service: 'mobile_app_adams_iphone',
      data: { title: 'Bonsai', message: 'Bonsai soil sensor has stopped reporting' },
    }]);
  });

  it('reports the last value and age when stale but readable, and nulls when unknown', () => {
    expect(testDeclared(automation, run({ moisture: '40', updated: ago(7 * HOUR_MS) })).facts)
      .toEqual({ moisture: 40, age_minutes: 420 });
    expect(testDeclared(automation, run({ moisture: 'unavailable', updated: '' })).facts)
      .toEqual({ moisture: null, age_minutes: null });
  });

  it('treats a reading just inside 6 h as fresh', () => {
    expect(testDeclared(automation, run({ updated: ago(6 * HOUR_MS) })).reason).toBe('moist_enough');
  });

  it('is declined when disabled, even when the soil is dry or the sensor is dead', () => {
    for (const over of [{ moisture: '10' }, { moisture: 'unavailable' }, { threshold: null }]) {
      const r = testDeclared(automation, run({ enabled: 'off', ...over }));
      expect(r).toMatchObject({ reason: 'automation_disabled', outcome: 'declined' });
      expect(r.actions ?? []).toEqual([]);
    }
  });

  it.each([[null], ['unavailable'], ['']])('aborts when the threshold is %s', (threshold) => {
    expect(testAbort(automation, run({ threshold }))).toMatchObject({ reason: 'threshold_unavailable' });
  });

  it('aborts when the enable switch is unavailable', () => {
    expect(testAbort(automation, run({ enabled: 'unavailable' }))).toMatchObject({ reason: 'alert_toggle_unavailable' });
  });

  it('clamps the threshold to 5-80', () => {
    expect(testDeclared(automation, run({ threshold: '95', moisture: '79' })).facts).toEqual({ moisture: 79, threshold: 80 });
    expect(testDeclared(automation, run({ threshold: '2', moisture: '4' })).facts).toEqual({ moisture: 4, threshold: 5 });
    expect(testDeclared(automation, run({ threshold: '2', moisture: '5' })).reason).toBe('moist_enough');
  });

  it('runs at 08:00 and 18:00 and at start-up', () => {
    expect(automation.triggers).toEqual([
      { type: 'schedule', cron: '0 8 * * *' },
      { type: 'schedule', cron: '0 18 * * *' },
      { type: 'on_start' },
    ]);
  });

  it('sends to the configured target', () => {
    const other = makeBonsaiAutomation({ notifyTarget: 'sarahs_iphone' });
    const r = testDeclared(other, run({ moisture: '10' }));
    expect(r.actions?.[0]).toMatchObject({ service: 'sarahs_iphone' });
  });

  it('rejects an empty target at load', () => {
    expect(() => makeBonsaiAutomation({ notifyTarget: ' ' })).toThrow();
  });
});
