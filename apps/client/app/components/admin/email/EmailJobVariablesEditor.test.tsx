import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EmailJobVariablesEditor, {
  jobVariablesErrors,
  jobVariablesFromJob,
  jobVariablesToPayload,
  type JobVariablesValue,
} from './EmailJobVariablesEditor';

const appTheme = extendTheme({ ...getThemeConfig() });

function Harness({ initial, onChange }: { initial: JobVariablesValue; onChange: (v: JobVariablesValue) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <CssVarsProvider theme={appTheme}>
      <EmailJobVariablesEditor
        value={value}
        onChange={next => {
          setValue(next);
          onChange(next);
        }}
      />
    </CssVarsProvider>
  );
}

describe('EmailJobVariablesEditor', () => {
  it('adds a row, edits it and shows an inline error for an invalid key', () => {
    const onChange = vi.fn();
    render(<Harness initial={{ rows: [], offerEnds: null }} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('email-job-variable-add-btn'));
    fireEvent.change(screen.getByTestId('email-job-variable-key-0'), { target: { value: 'a.b' } });
    fireEvent.change(screen.getByTestId('email-job-variable-value-0'), { target: { value: 'SAVE10' } });

    expect(screen.getByTestId('email-job-variable-key-error-0').textContent).toMatch(/letter/);
    fireEvent.change(screen.getByTestId('email-job-variable-key-0'), { target: { value: 'promoCode' } });
    expect(screen.queryByTestId('email-job-variable-key-error-0')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith({ rows: [{ key: 'promoCode', value: 'SAVE10' }], offerEnds: null });
  });

  it('adds, edits and removes the offer end rule', () => {
    const onChange = vi.fn();
    render(<Harness initial={{ rows: [], offerEnds: null }} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('email-job-offer-ends-add-btn'));
    fireEvent.change(screen.getByTestId('email-job-offer-ends-hours'), { target: { value: '72' } });
    expect(onChange).toHaveBeenLastCalledWith({ rows: [], offerEnds: { key: 'offerEndsAt', hours: '72' } });

    fireEvent.click(screen.getByTestId('email-job-offer-ends-remove-btn'));
    expect(screen.queryByTestId('email-job-offer-ends-hours')).toBeNull();
  });
});

describe('job variable helpers', () => {
  it('flags empty, invalid and duplicate keys, ignoring fully blank rows', () => {
    const errors = jobVariablesErrors({
      rows: [
        { key: 'a', value: '1' },
        { key: 'a', value: '2' },
        { key: '', value: 'x' },
        { key: '', value: '' },
      ],
      offerEnds: null,
    });
    expect(errors.rows).toEqual([null, 'Key is already used', 'Key is required', null]);
    expect(errors.any).toBe(true);
  });

  it.each(['0', '-1', '1.5', 'abc', '8761', ''])('rejects offer hours %j', hours => {
    expect(jobVariablesErrors({ rows: [], offerEnds: { key: 'ends', hours } }).offerHours).not.toBeNull();
  });

  it('rejects an offer key a variable already uses', () => {
    const errors = jobVariablesErrors({ rows: [{ key: 'ends', value: 'x' }], offerEnds: { key: 'ends', hours: '1' } });
    expect(errors.offerKey).toBe('Key is already used');
  });

  it('round-trips a job through the editor value into the save payload', () => {
    const job = {
      variables: { promoCode: 'SAVE10' },
      computedVariables: [{ key: 'ends', kind: 'offerEndsAt' as const, offsetHours: 48 }],
    };
    const value = jobVariablesFromJob(job);
    expect(value).toEqual({
      rows: [{ key: 'promoCode', value: 'SAVE10' }],
      offerEnds: { key: 'ends', hours: '48' },
      otherComputed: [],
    });
    expect(jobVariablesToPayload({ ...value, rows: [...value.rows, { key: '', value: '' }] })).toEqual(job);
    expect(jobVariablesToPayload({ rows: [], offerEnds: null })).toEqual({ variables: {}, computedVariables: [] });
  });

  it('saves back the computed rules past the one it shows', () => {
    const computedVariables = [
      { key: 'ends', kind: 'offerEndsAt' as const, offsetHours: 48 },
      { key: 'lastCall', kind: 'offerEndsAt' as const, offsetHours: 72 },
    ];
    const value = jobVariablesFromJob({ variables: {}, computedVariables });
    expect(value.offerEnds).toEqual({ key: 'ends', hours: '48' });
    expect(jobVariablesToPayload(value).computedVariables).toEqual(computedVariables);
    expect(jobVariablesErrors({ ...value, rows: [{ key: 'lastCall', value: 'x' }] }).rows).toEqual([
      'Key is already used',
    ]);
  });

  it.each(['userName', 'unsubscribeUrl', 'preferencesUrl', 'date'])('rejects the reserved key %j', key => {
    const errors = jobVariablesErrors({ rows: [{ key, value: 'x' }], offerEnds: { key, hours: '1' } });
    expect(errors.rows).toEqual(['This name is filled in for each recipient']);
    expect(errors.offerKey).toBe('This name is filled in for each recipient');
  });
});
