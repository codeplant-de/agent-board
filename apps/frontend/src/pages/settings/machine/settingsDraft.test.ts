import { defaultMachineSettings, type MachineSettings } from '@agent-board/shared';
import { describe, expect, it } from 'vitest';
import {
  changedSections,
  defaultDraft,
  draftFrom,
  mergeDrafts,
  sectionName,
  settingsFromDraft,
  withoutLane,
} from './settingsDraft';

const SETTINGS: MachineSettings = {
  lanes: { general: { slots: 3 }, reviews: { slots: 2, default: true } },
  pauseAfterMinutes: 5,
  inactivityMinutes: 15,
  maxRunHours: 6,
  usageLimits: { fiveHour: 80, priority: 'high' },
  handover: { afterMinutes: 45, minContextTokens: 1000 },
  labels: { '/work/app': 'App' },
};

describe('settingsDraft', () => {
  it('round-trips settings through the form', () => {
    expect(settingsFromDraft(draftFrom(SETTINGS))).toEqual({ settings: SETTINGS });
    expect(settingsFromDraft(defaultDraft())).toEqual({ settings: defaultMachineSettings() });
  });

  it('leaves the hand-over out when the switch is off and fills its defaults when it turns on', () => {
    const off = draftFrom({ ...SETTINGS, handover: undefined });
    expect(off.handover).toBe(false);
    expect(settingsFromDraft(off).settings).not.toHaveProperty('handover');
    expect(settingsFromDraft({ ...off, handover: true }).settings?.handover).toEqual({
      afterMinutes: 50,
      minContextTokens: 40000,
    });
  });

  it('names the hand-over field that is out of its limits, and ignores them while the switch is off', () => {
    const draft = { ...draftFrom(SETTINGS), handoverAfterMinutes: '55', handoverMinContextTokens: '-1' };
    const { problems } = settingsFromDraft(draft);
    expect(problems?.handoverAfterMinutes).toBe('A whole number, 5 to 54');
    expect(problems?.handoverMinContextTokens).toMatch(/whole number/);
    expect(settingsFromDraft({ ...draft, handover: false }).problems).toBeUndefined();
    expect(
      settingsFromDraft({ ...draft, handoverMinContextTokens: '0', handoverAfterMinutes: '5' }).settings?.handover,
    ).toEqual({ afterMinutes: 5, minContextTokens: 0 });
  });

  it('takes the first lane as the default when the document marks none', () => {
    const draft = draftFrom({ ...SETTINGS, lanes: { general: { slots: 3 }, reviews: { slots: 2 } } });
    expect(draft.defaultLane).toBe('saved-general');
    expect(settingsFromDraft(draft).settings?.lanes['general']).toEqual({ slots: 3, default: true });
  });

  it('names the field that is wrong', () => {
    const draft = draftFrom(SETTINGS);
    const result = settingsFromDraft({
      ...draft,
      lanes: draft.lanes.map((lane) => (lane.name === 'general' ? { ...lane, slots: '0', name: '' } : lane)),
      maxRunHours: '1.5',
      fiveHour: '101',
      labels: { '/work/app': 'a\u0007b' },
    });
    expect(result.problems?.lanes['saved-general']).toEqual({
      name: 'Enter a name',
      slots: 'A whole number, at least 1',
    });
    expect(result.problems?.maxRunHours).toMatch(/whole number/);
    expect(result.problems?.fiveHour).toBe('A whole number, 1 to 100');
    expect(result.problems?.labels['/work/app']).toMatch(/^Use 1 to 64 characters/);
  });

  it('trims a label and leaves an empty one out', () => {
    const draft = { ...draftFrom(SETTINGS), labels: { '/work/app': '  App  ', '/work/x': '   ' } };
    expect(settingsFromDraft(draft).settings?.labels).toEqual({ '/work/app': 'App' });
  });

  it('refuses more lanes than the board takes', () => {
    const draft = draftFrom(SETTINGS);
    const lanes = Array.from({ length: 21 }, (_, index) => ({ key: `n${index}`, name: `lane${index}`, slots: '1' }));
    expect(settingsFromDraft({ ...draft, lanes, defaultLane: 'n0' }).problems?.other).toMatch(/more than 20 lanes/);
  });

  it('moves the default to the first lane left when the default lane is removed', () => {
    const draft = draftFrom(SETTINGS);
    expect(withoutLane(draft, 'saved-reviews').defaultLane).toBe('saved-general');
  });

  it('finds what differs and merges the board over the parts the user did not touch', () => {
    const origin = draftFrom(SETTINGS);
    const mine = { ...origin, maxRunHours: '9', labels: { ...origin.labels, '/work/b': 'B' } };
    const theirs = { ...origin, pauseAfterMinutes: '7', maxRunHours: '8' };
    expect(changedSections(origin, mine)).toEqual(['maxRunHours', 'label /work/b']);
    expect(changedSections(origin, theirs)).toEqual(['pauseAfterMinutes', 'maxRunHours']);
    const merged = mergeDrafts(origin, mine, theirs);
    expect(merged).toMatchObject({ pauseAfterMinutes: '7', maxRunHours: '9' });
    expect(merged.labels).toEqual({ '/work/app': 'App', '/work/b': 'B' });
  });

  it('treats the hand-over as one part, kept or merged together', () => {
    const origin = draftFrom(SETTINGS);
    const mine = { ...origin, handoverAfterMinutes: '30' };
    const theirs = { ...origin, maxRunHours: '8' };
    expect(changedSections(origin, mine)).toEqual(['handover']);
    expect(mergeDrafts(origin, mine, theirs)).toMatchObject({ maxRunHours: '8', handoverAfterMinutes: '30' });
  });

  it('names a part in words', () => {
    expect(sectionName('maxRunHours')).toBe('maximum run time');
    expect(sectionName('handover')).toBe('hand-over');
    expect(sectionName('label /work/app')).toBe('label of /work/app');
  });
});
