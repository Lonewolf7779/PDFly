import { AppError } from '../errors';

export function parsePageSelection(input: string, totalPages: number): number[] {
  const tokens = input.split(/[\s,;]+/).filter(Boolean);
  const selected = new Set<number>();

  for (const token of tokens) {
    const match = /^(\d+)(?:\s*-\s*(\d*))?$/.exec(token);
    if (!match) {
      throw new AppError(`Invalid page range "${token}". Use values like 1, 3-5 or 8-.`);
    }
    const start = Number(match[1]);
    const end =
      match[2] === undefined ? start : match[2] === '' ? totalPages : Number(match[2]);
    if (start < 1 || start > totalPages || end > totalPages || end < start) {
      throw new AppError(`Page range "${token}" is outside this document (1-${totalPages}).`);
    }
    for (let page = start; page <= end; page += 1) selected.add(page - 1);
  }

  if (selected.size === 0) throw new AppError('Select at least one page.');
  return [...selected].sort((a, b) => a - b);
}

export function parseOrderedPageSelection(input: string, totalPages: number): number[] {
  const tokens = input.split(/[\s,;]+/).filter(Boolean);
  const ordered: number[] = [];

  for (const token of tokens) {
    const match = /^(\d+)(?:\s*-\s*(\d*))?$/.exec(token);
    if (!match) {
      throw new AppError(`Invalid page range "${token}". Use values like 1, 3-5 or 8-.`);
    }
    const start = Number(match[1]);
    const end =
      match[2] === undefined ? start : match[2] === '' ? totalPages : Number(match[2]);
    if (start < 1 || start > totalPages || end < 1 || end > totalPages) {
      throw new AppError(`Page range "${token}" is outside this document (1-${totalPages}).`);
    }
    if (start <= end) {
      for (let page = start; page <= end; page += 1) ordered.push(page - 1);
    } else {
      for (let page = start; page >= end; page -= 1) ordered.push(page - 1);
    }
  }

  if (ordered.length === 0) throw new AppError('Select at least one page.');
  return ordered;
}

export function parseRangeGroups(input: string, totalPages: number): number[][] {
  const lines = input
    .split(/\r?\n|;/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new AppError('Add at least one line of page ranges, for example "1-3" and "4-6".');
  }
  return lines.map((line) => parsePageSelection(line, totalPages));
}
