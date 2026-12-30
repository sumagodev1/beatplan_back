import { describe, expect, it } from 'vitest';
import { fileIds, formVersionOf, keptAnswers, keptPayload, storable } from './refused-work.js';

const ID = '3f1c2a44-9f0e-4a56-8d3b-1c2d3e4f5a6b';
const FORM = [
  { key: 'spot', type: 'geo' },
  { key: 'qty', type: 'number' },
  { key: 'tags', type: 'multiselect' },
  { key: 'pics', type: 'photo', maxFiles: 2 },
  {
    key: 'rows',
    type: 'repeat',
    maxRows: 2,
    fields: [
      { key: 'at', type: 'geo' },
      { key: 'n', type: 'text' },
    ],
  },
  { key: 'head', type: 'section' },
];

describe('stored part of refused work (P11-C49)', () => {
  it('answers: known fields in their own shape, positions always as { lat, lng, accuracy }', () => {
    expect(
      keptAnswers(FORM, {
        spot: { lat: '19.9', lng: 73.7, accuracy: 5, address: 'Nashik' },
        qty: 4,
        tags: ['a', { lat: 1 }, 'b'],
        pics: [ID, ID, ID],
        rows: [{ at: { lat: 1, lng: 2 }, n: 'x', latitude: 1 }, { at: 'here' }, { n: 'third' }],
        head: 'x',
        latitude: 19.9,
      }),
    ).toEqual({
      spot: { lat: 19.9, lng: 73.7, accuracy: 5 },
      qty: 4,
      tags: ['a', 'b'],
      pics: [ID, ID],
      rows: [{ at: { lat: 1, lng: 2 }, n: 'x' }, {}],
    });
    expect(keptAnswers(FORM, 7)).toEqual({});
  });

  it('payload: fields of the action only; what was not stored is named', () => {
    const r = keptPayload(
      'ACTION',
      {
        lat: 19.9,
        lng: 73.7,
        checkOutLat: 1,
        outcomes: [{ code: 'ORDER', value: 5 }, { code: 'X', gps: 1 }, 3],
        photoFileIds: [ID, ID.toUpperCase(), 'x'],
        signatureFileId: 'none',
        form: { formKey: 'visit', formVersion: 1, values: { qty: 4 } },
        customData: { qty: 1, other: 2 },
        comment: null,
      },
      { form: FORM, custom: [{ key: 'qty', type: 'number' }] },
    );
    expect(r).toEqual({
      payload: {
        lat: 19.9,
        lng: 73.7,
        outcomes: [{ code: 'ORDER', value: 5 }],
        photoFileIds: [ID],
        form: { formKey: 'visit', formVersion: 1, values: { qty: 4 } },
        customData: { qty: 1 },
      },
      notStored: ['*', 'signatureFileId', 'customData.*'],
    });
    // an edit knows no positions, no files, no form
    expect(keptPayload('UPDATE', { notes: 'n', lat: 1, photoFileIds: [ID] }, { form: null, custom: [] })).toEqual({
      payload: { notes: 'n' },
      notStored: ['lat', 'photoFileIds'],
    });
    // answers to a form version nobody published
    expect(
      keptPayload(
        'ACTION',
        { form: { formKey: 'v', formVersion: 2, values: { 'Mr Rao 98220': 'IMPORTANT', remark: 'x' } } },
        { form: null, custom: [] },
      ).notStored,
    ).toEqual(['form.*', 'form']);
  });

  it('text, ids and versions the database takes', () => {
    expect(storable('a\u0000b\ud800c😀')).toBe('ab\ufffdc😀');
    expect([1, 2_147_483_647, 2_147_483_648, 1.5, 0, '1'].map(formVersionOf)).toEqual([
      1,
      2_147_483_647,
      null,
      null,
      null,
      null,
    ]);
    expect(fileIds(['-'.repeat(36), 5, ID], 3)).toEqual([ID]);
    expect(fileIds(ID, 0)).toEqual([]);
  });
});
