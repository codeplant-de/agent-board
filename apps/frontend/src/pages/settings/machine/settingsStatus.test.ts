import { describe, expect, it } from 'vitest';
import { settingsStatus } from './settingsStatus';

describe('settingsStatus', () => {
  it('is unknown without a report', () => {
    expect(settingsStatus(3, undefined).text).toMatch(/^Unknown/);
  });

  it('says applied, waiting and could not apply', () => {
    expect(settingsStatus(3, { applied: 3 })).toEqual({ text: 'Applied v3', color: 'teal' });
    expect(settingsStatus(4, { applied: 3 }).text).toBe('Saved v4, waiting for the machine');
    expect(settingsStatus(1, { applied: null }).text).toBe('Saved v1, waiting for the machine');
    expect(settingsStatus(4, { applied: 3, error: 'bad slots' })).toEqual({
      text: 'The machine could not apply v4: bad slots',
      color: 'red',
    });
  });

  it('says what it is when the board holds none or an older one', () => {
    expect(settingsStatus(null, { applied: null }).text).toMatch(/runs on the defaults/);
    expect(settingsStatus(null, { applied: 2 }).text).toMatch(/applies v2/);
    expect(settingsStatus(2, { applied: 3 }).text).toMatch(/newer than the board's v2/);
  });
});
