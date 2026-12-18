import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testAbort } from '@ajclarkson/homerun/testing';
import { testDeclared } from '../lib/declared-outcome.js';
import automation, { makeBonsaiPumpAutomation, MIN_EXPECTED_RISE } from './bonsai-pump.js';

const NOW = new Date('2026-12-18T12:00:00.000Z');
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

const VALVE = 'switch.parlour_valve_bonsai';
const MAX_ON = 'parlour:bonsai_pump:max_on';
const RESULT = 'parlour:bonsai_pump:result_check';
const notify = (message: string) => ({
  type: 'ha.call_service', domain: 'notify', service: 'mobile_app_adams_iphone',
  data: { title: 'Bonsai', message },
});

interface Over { enabled?: string; valve?: string; changedAgo?: number; runSeconds?: string | null; moisture?: string; atStart?: string }

function base(over: Over = {}) {
  const { enabled = 'on', valve = 'off', changedAgo = 0, runSeconds = '1080', moisture = '30', atStart = '-1' } = over;
  const state: Record<string, { state: string; last_changed?: string }> = {
    'input_boolean.parlour_automation_bonsai_alert_enabled': { state: enabled },
    [VALVE]: { state: valve, last_changed: ago(changedAgo) },
    'sensor.parlour_sensor_bonsai_soil_moisture': { state: moisture },
    'input_number.parlour_automation_bonsai_moisture_at_start': { state: atStart },
  };
  if (runSeconds !== null) state['number.parlour_valve_bonsai_watering_times'] = { state: runSeconds };
  return state;
}

const snap = (state: string, changedAgo = 0) => ({ entity_id: VALVE, state, attributes: {}, last_changed: ago(changedAgo), last_updated: ago(changedAgo) });
function change(from: string, to: string, over: Over & { onFor?: number } = {}) {
  return {
    event: { type: 'state_changed' as const, entity_id: VALVE, old_state: snap(from, over.onFor ?? 0), new_state: snap(to), correlation_id: 'c' },
    state: base({ valve: to, ...over }),
  } as Parameters<typeof testDeclared>[1];
}
const timer = (timerKey: string, over: Over) =>
  ({ event: { type: 'timer_expired' as const, timerKey, correlation_id: 'c' }, state: base(over) }) as Parameters<typeof testDeclared>[1];

describe('pump started', () => {
  it('notifies, stores the soil, arms max_on at run + 5 min and cancels the result check', () => {
    const r = testDeclared(automation, change('off', 'on'));
    expect(r).toMatchObject({ reason: 'pump_started_notified', outcome: 'acted', facts: { run_minutes: 18, moisture: 30 } });
    expect(r.actions).toEqual([
      notify('Bonsai watering started: 18 min run, soil at 30 %'),
      { type: 'ha.call_service', domain: 'input_number', service: 'set_value',
        target: { entity_id: 'input_number.parlour_automation_bonsai_moisture_at_start' }, data: { value: 30 } },
      { type: 'timer.start', timerKey: MAX_ON, delayMs: 23 * MIN },
      { type: 'timer.cancel', timerKey: RESULT },
    ]);
  });

  it('clamps the max_on delay to 2-40 min', () => {
    const delay = (runSeconds: string) => (testDeclared(automation, change('off', 'on', { runSeconds })).actions as { timerKey?: string; delayMs?: number }[])
      .find(a => a.timerKey === MAX_ON)?.delayMs;
    expect(delay('1800')).toBe(35 * MIN);
    expect(delay('1')).toBe(5 * MIN);
  });

  it.each([['unavailable'], ['0'], ['1801'], ['abc'], ['']])('says unknown and uses the cap when the run length is %s', (runSeconds) => {
    const r = testDeclared(automation, change('off', 'on', { runSeconds }));
    expect(r.facts).toEqual({ run_minutes: null, moisture: 30 });
    expect(r.actions?.[0]).toEqual(notify('Bonsai watering started: unknown min run, soil at 30 %'));
    expect(r.actions?.[2]).toEqual({ type: 'timer.start', timerKey: MAX_ON, delayMs: 40 * MIN });
  });

  it('says unknown and stores -1 when the soil reading is unusable', () => {
    for (const moisture of ['unavailable', '120', '-4']) {
      const r = testDeclared(automation, change('off', 'on', { moisture }));
      expect(r.facts).toEqual({ run_minutes: 18, moisture: null });
      expect(r.actions?.[0]).toEqual(notify('Bonsai watering started: 18 min run, soil at unknown %'));
      expect(r.actions?.[1]).toMatchObject({ data: { value: -1 } });
    }
  });

  it('is disabled when the alert is off', () => {
    const r = testDeclared(automation, change('off', 'on', { enabled: 'off' }));
    expect(r).toMatchObject({ reason: 'automation_disabled', outcome: 'declined' });
    expect(r.actions ?? []).toEqual([]);
  });
});

describe('pump finished', () => {
  it('notifies the run length from the on state, cancels max_on and starts the result check at 60 min', () => {
    const r = testDeclared(automation, change('on', 'off', { onFor: 18 * MIN }));
    expect(r).toMatchObject({ reason: 'pump_finished_notified', outcome: 'acted', facts: { run_minutes: 18 } });
    expect(r.actions).toEqual([
      notify('Bonsai watering finished after 18 min'),
      { type: 'timer.cancel', timerKey: MAX_ON },
      { type: 'timer.start', timerKey: RESULT, delayMs: 60 * MIN },
    ]);
  });

  it('says unknown when the on timestamp is missing', () => {
    const t = change('on', 'off');
    (t.event as { old_state: { last_changed: string } }).old_state.last_changed = '';
    const r = testDeclared(automation, t);
    expect(r.facts).toEqual({ run_minutes: null });
    expect(r.actions?.[0]).toEqual(notify('Bonsai watering finished after unknown min'));
  });

  it('is disabled when the alert is off', () => {
    expect(testDeclared(automation, change('on', 'off', { enabled: 'off' })).reason).toBe('automation_disabled');
  });
});

describe('other transitions', () => {
  it.each([['unavailable', 'off'], ['unknown', 'off'], ['off', 'unavailable'], ['on', 'unavailable'], ['on', 'unknown']])(
    '%s to %s is ignored without notifying', (from, to) => {
      const r = testDeclared(automation, change(from, to));
      expect(r).toMatchObject({ reason: 'pump_state_sync', outcome: 'ignored' });
      expect(r.actions ?? []).toEqual([]);
    });

  it.each([['unavailable'], ['unknown']])('a valve that comes back on from %s arms max_on at the full cap', (from) => {
    const r = testDeclared(automation, change(from, 'on'));
    expect(r.reason).toBe('pump_state_sync');
    expect(r.actions).toEqual([{ type: 'timer.start', timerKey: MAX_ON, delayMs: 40 * MIN }]);
  });

  it('an attribute-only update does not restart max_on', () => {
    expect(testDeclared(automation, change('on', 'on')).actions ?? []).toEqual([]);
  });

  it('start-up with the valve on arms max_on at the full cap', () => {
    const r = testDeclared(automation, { event: { type: 'on_start' as const, correlation_id: 'c' }, state: base({ valve: 'on' }) } as Parameters<typeof testDeclared>[1]);
    expect(r.reason).toBe('pump_state_sync');
    expect(r.actions).toEqual([{ type: 'timer.start', timerKey: MAX_ON, delayMs: 40 * MIN }]);
  });

  it('start-up with the valve off does nothing', () => {
    const r = testDeclared(automation, { event: { type: 'on_start' as const, correlation_id: 'c' }, state: base({ valve: 'off' }) } as Parameters<typeof testDeclared>[1]);
    expect(r.reason).toBe('pump_state_sync');
    expect(r.actions ?? []).toEqual([]);
  });
});

describe('max_on fired', () => {
  it('reports a stuck pump with the minutes it has been on', () => {
    const r = testDeclared(automation, timer(MAX_ON, { valve: 'on', changedAgo: 23 * MIN }));
    expect(r).toMatchObject({ reason: 'pump_stuck_notified', outcome: 'acted', facts: { run_minutes: 23 } });
    expect(r.actions).toEqual([notify('Bonsai pump still running after 23 min: check it')]);
  });

  it('ignores it when the valve is already off', () => {
    const r = testDeclared(automation, timer(MAX_ON, { valve: 'off' }));
    expect(r).toMatchObject({ reason: 'pump_already_off', outcome: 'ignored' });
    expect(r.actions ?? []).toEqual([]);
  });

  it('is disabled when the alert is off', () => {
    expect(testDeclared(automation, timer(MAX_ON, { valve: 'on', enabled: 'off' })).reason).toBe('automation_disabled');
  });
});

describe('result check', () => {
  it('confirms a rise of at least MIN_EXPECTED_RISE', () => {
    expect(MIN_EXPECTED_RISE).toBe(5);
    const r = testDeclared(automation, timer(RESULT, { atStart: '25', moisture: '30' }));
    expect(r).toMatchObject({ reason: 'watering_confirmed_notified', facts: { moisture_start: 25, moisture_now: 30 } });
    expect(r.actions).toEqual([notify('Bonsai watering reached the soil: 25 % → 30 %')]);
  });

  it('reports not effective for a smaller rise, a flat reading or a fall', () => {
    for (const moisture of ['29.9', '25', '20']) {
      const r = testDeclared(automation, timer(RESULT, { atStart: '25', moisture }));
      expect(r.reason).toBe('watering_not_effective_notified');
      expect(r.actions).toEqual([notify(`Bonsai pump ran but the soil didn't get wetter (25 % → ${moisture} %): check the water container and dripper`)]);
    }
  });

  it.each([
    ['start unknown (-1)', { atStart: '-1', moisture: '30' }],
    ['start unavailable', { atStart: 'unavailable', moisture: '30' }],
    ['start above 100', { atStart: '140', moisture: '30' }],
    ['now unavailable', { atStart: '25', moisture: 'unavailable' }],
    ['now above 100', { atStart: '25', moisture: '130' }],
  ])('reports unknown when %s', (_n, over) => {
    const r = testDeclared(automation, timer(RESULT, over));
    expect(r).toMatchObject({ reason: 'watering_result_unknown_notified', outcome: 'acted' });
    expect(r.facts ?? {}).toEqual({});
    expect(r.actions).toEqual([notify('Bonsai watering result unknown: soil reading unavailable')]);
  });

  it('is disabled when the alert is off', () => {
    expect(testDeclared(automation, timer(RESULT, { enabled: 'off' })).reason).toBe('automation_disabled');
  });
});

describe('wiring', () => {
  it('aborts when the enable switch is unavailable', () => {
    expect(testAbort(automation, change('off', 'on', { enabled: 'unavailable' }))).toMatchObject({ reason: 'alert_toggle_unavailable' });
  });

  it('triggers on the valve, both timers and start-up', () => {
    expect(automation.triggers).toEqual([
      { type: 'state_changed', entity: VALVE },
      { type: 'timer_expired', timerKey: MAX_ON },
      { type: 'timer_expired', timerKey: RESULT },
      { type: 'on_start' },
    ]);
  });

  it('has a unique id and sends to the configured target', () => {
    expect(automation.id).toBe('parlour:bonsai_pump');
    const other = makeBonsaiPumpAutomation({ notifyTarget: 'sarahs_iphone' });
    expect(testDeclared(other, change('on', 'off')).actions?.[0]).toMatchObject({ service: 'sarahs_iphone' });
  });

  it('rejects an empty target at load', () => {
    expect(() => makeBonsaiPumpAutomation({ notifyTarget: ' ' })).toThrow();
  });
});
