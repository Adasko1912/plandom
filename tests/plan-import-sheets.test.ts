import { beforeEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { guessFloorLevel, isMacMetadataFile, sheetBaseName, sniffPlanFile, suggestFloorTargets } from '#lib/utils/planImport.ts';
import {
  addFloor, beginUndoGroup, createDefaultProject, currentProject, endUndoGroup, setFloorBackgrounds, undo,
} from '#lib/stores/project.ts';
import { undoMessage } from '#lib/i18n/undoMessages.ts';

const bytes = (...values: number[]) => new Uint8Array([...values, 0, 0, 0, 0, 0, 0, 0, 0]);
const ascii = (text: string) => new Uint8Array([...text].map(c => c.charCodeAt(0)));

describe('recognising a sheet file', () => {
  it('trusts the first bytes, not the name or type', () => {
    expect(sniffPlanFile(ascii('%PDF-1.7\n'))).toEqual({ kind: 'pdf' });
    expect(sniffPlanFile(bytes(0x89, 0x50, 0x4e, 0x47))).toEqual({ kind: 'image', mime: 'image/png' });
    expect(sniffPlanFile(bytes(0xff, 0xd8, 0xff, 0xe0))).toEqual({ kind: 'image', mime: 'image/jpeg' });
    expect(sniffPlanFile(ascii('GIF89a......'))).toEqual({ kind: 'image', mime: 'image/gif' });
    expect(sniffPlanFile(ascii('RIFF\0\0\0\0WEBPVP8 '))).toEqual({ kind: 'image', mime: 'image/webp' });
    expect(sniffPlanFile(ascii('{"floors":[]}'))).toBeNull();
    expect(sniffPlanFile(new Uint8Array())).toBeNull();
  });

  it('names a new floor after the file', () => {
    expect(sheetBaseName('C:\\projekt\\Rzut poddasza.pdf')).toBe('Rzut poddasza');
    expect(sheetBaseName('parter.PDF')).toBe('parter');
    expect(sheetBaseName('.pdf')).toBe('.pdf');
  });
});

describe('matching sheets to floors', () => {
  it('reads the storey from Polish sheet names and leaves out other drawings', () => {
    expect(guessFloorLevel('A-03 Rzut parteru.pdf')).toBe(0);
    expect(guessFloorLevel('rzut_poddasza_uzytkowego.pdf')).toBe(1);
    expect(guessFloorLevel('Rzut piętra.pdf')).toBe(1);
    expect(guessFloorLevel('Rzut II piętra.pdf')).toBe(2);
    expect(guessFloorLevel('rzut piwnicy.pdf')).toBe(-1);
    expect(guessFloorLevel('Elewacje.pdf')).toBe('skip');
    expect(guessFloorLevel('Przekrój A-A.pdf')).toBe('skip');
    expect(guessFloorLevel('Rzut dachu.pdf')).toBe('skip');
    expect(guessFloorLevel('projekt.pdf')).toBeNull();
  });

  const floors = [{ id: 'g', level: 0 }, { id: 'u', level: 1 }];

  it('puts a single sheet under the active floor whatever its name', () => {
    expect(suggestFloorTargets(['Rzut poddasza.pdf'], floors, 'g')).toEqual(['g']);
    expect(suggestFloorTargets(['Elewacje.pdf'], floors, 'u')).toEqual(['u']);
  });

  it('follows the names first, then fills free floors from the active one up', () => {
    expect(suggestFloorTargets(['Rzut poddasza.pdf', 'Rzut parteru.pdf', 'Elewacje.pdf'], floors, 'g')).toEqual(['u', 'g', 'skip']);
    expect(suggestFloorTargets(['a.pdf', 'b.pdf', 'c.pdf'], floors, 'g')).toEqual(['g', 'u', 'skip']);
    expect(suggestFloorTargets(['a.pdf', 'Rzut parteru.pdf'], floors, 'u')).toEqual(['skip', 'g']);
  });

  it('sorts a full architect set: one sheet per storey, a new floor for a missing one', () => {
    const set = [
      'PW_AA_E01_elewacja północna - frontowa.pdf', 'PW_AA_OPIS.pdf', 'PW_AA_P01_przekrój 1-1.pdf',
      'PW_AA_R100 - rzut parteru.pdf', 'PW_AA_R100.1 - parter - plansza zbiorcza.pdf',
      'PW_AA_R101.1 - plansza zbiorcza.pdf', 'PW_AA_R101_rzut piętra.pdf', 'PW_AA_R102_rzut dachu.pdf',
      'PW_AA_ZAŁ 1_zestawienie pomieszczeń.pdf', 'PW_AA_ZAŁ 3_warunki ochrony ppoż.pdf',
      'PW_AA_ZS01 - zestawienie drzwi zewn i okien.pdf',
    ];
    const targets = suggestFloorTargets(set, [{ id: 'g', level: 0 }], 'g');
    expect(Object.fromEntries(set.map((name, i) => [name, targets[i]])).valueOf()).toEqual({
      ...Object.fromEntries(set.map(name => [name, 'skip'])),
      'PW_AA_R100 - rzut parteru.pdf': 'g',
      'PW_AA_R101_rzut piętra.pdf': 'new',
    });
  });

  it('ignores macOS metadata twins of the drawings', () => {
    expect(isMacMetadataFile('._PW_AA_R100 - rzut parteru.pdf')).toBe(true);
    expect(isMacMetadataFile('C:\\projekt\\._rzut.pdf')).toBe(true);
    expect(isMacMetadataFile('PW_AA_R100 - rzut parteru.pdf')).toBe(false);
  });
});

describe('placing sheets under several floors', () => {
  beforeEach(() => currentProject.set(createDefaultProject('Dom')));

  const sheet = (dataUrl: string) => ({ dataUrl, position: { x: 0, y: 0 }, scale: 0.6, opacity: 0.5, rotation: 0, locked: false });

  it('sets every floor and new floors in one undo step', () => {
    const ground = get(currentProject)!.floors[0].id;
    beginUndoGroup();
    addFloor('Rzut poddasza', 'empty');
    const upper = get(currentProject)!.activeFloorId;
    setFloorBackgrounds([{ floorId: ground, background: sheet('data:image/png;base64,AA') }, { floorId: upper, background: sheet('data:image/png;base64,BB') }]);
    endUndoGroup('Placed house design');

    const project = get(currentProject)!;
    expect(project.floors.map(f => [f.name, f.backgroundImage?.dataUrl])).toEqual([[project.floors[0].name, 'data:image/png;base64,AA'], ['Rzut poddasza', 'data:image/png;base64,BB']]);
    expect(undoMessage('Placed house design', 'pl')).toBe('Wstawiono projekt domu');
    undo();
    expect(get(currentProject)!.floors).toHaveLength(1);
    expect(get(currentProject)!.floors[0].backgroundImage).toBeUndefined();
  });

  it('changes nothing when a floor no longer exists', () => {
    const before = JSON.stringify(get(currentProject));
    setFloorBackgrounds([{ floorId: 'missing', background: sheet('data:image/png;base64,AA') }]);
    expect(JSON.stringify(get(currentProject))).toBe(before);
  });
});
