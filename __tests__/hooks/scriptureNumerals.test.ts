import { describe, expect, it } from 'vitest';
import { numberToGreekNumeral, numberToHebrewNumeral } from '../../src/hooks/scriptureNumerals';

describe('scripture numerals', () => {
  it('returns empty strings for invalid or zero values', () => {
    expect(numberToHebrewNumeral(0)).toBe('');
    expect(numberToGreekNumeral(0)).toBe('');
  });

  it.each([
    [15, 'ט״ו'], [16, 'ט״ז'],
    [115, 'קט״ו'], [116, 'קט״ז'],
    [215, 'רט״ו'], [216, 'רט״ז'],
    [315, 'שט״ו'], [316, 'שט״ז'],
    [415, 'תט״ו'], [416, 'תט״ז'],
    [515, 'תקט״ו'], [516, 'תקט״ז'],
    [615, 'תרט״ו'], [616, 'תרט״ז'],
    [715, 'תשט״ו'], [716, 'תשט״ז'],
    [815, 'תתט״ו'], [816, 'תתט״ז'],
    [915, 'תתקט״ו'], [916, 'תתקט״ז'],
  ] as [number, string][])('uses the conventional 15/16 ending for %i', (value, expected) => {
    expect(numberToHebrewNumeral(value)).toBe(expected);
  });

  it.each([
    [270, 'ע״ר'],
    [272, 'ער״ב'],
    [274, 'עד״ר'],
    [275, 'ער״ה'],
    [298, 'רח״צ'],
    [304, 'ד״ש'],
    [344, 'שד״מ'],
    [670, 'עת״ר'],
    [672, 'תער״ב'],
    [674, 'עדר״ת'],
    [698, 'תרח״צ'],
    [744, 'תשד״מ'],
  ] as [number, string][])('automatically uses conventional alternative for %i with proper gershayim', (value, expected) => {
    expect(numberToHebrewNumeral(value)).toBe(expected);
  });

  it('preserves ordinary numerals and does not alter unrelated values', () => {
    expect(numberToHebrewNumeral(1)).toBe('א׳');
    expect(numberToHebrewNumeral(123)).toBe('קכ״ג');
    expect(numberToHebrewNumeral(400)).toBe('ת׳');
    expect(numberToHebrewNumeral(500)).toBe('ת״ק');
    expect(numberToHebrewNumeral(600)).toBe('ת״ר');
    expect(numberToHebrewNumeral(700)).toBe('ת״ש');
    expect(numberToHebrewNumeral(800)).toBe('ת״ת');
    expect(numberToHebrewNumeral(900)).toBe('תת״ק');
  });

  it('returns stable non-empty markers for positive values', () => {
    expect(numberToHebrewNumeral(1)).not.toBe('');
    expect(numberToHebrewNumeral(15)).not.toContain('15');
    expect(numberToGreekNumeral(23)).not.toBe('');
  });
});
