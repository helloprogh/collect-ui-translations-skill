import ExcelJS from 'exceljs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists } from './shared.mjs';

export const HEADERS = ['中文', '英文', '界面截图（提供完整界面，标记待翻译词条）', '词条key path'];
const RED = 'FFF4CCCC';
const YELLOW = 'FFFFF2CC';

export function createWorkbook() { return new ExcelJS.Workbook(); }

export function styleSheet(ws) {
  ws.views = [{ state: 'frozen', ySplit: 1 }]; ws.autoFilter = 'A1:D1';
  ws.columns = [{ width: 28 }, { width: 32 }, { width: 76 }, { width: 48 }];
  ws.getRow(1).height = 30;
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
  ws.getRow(1).alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
}

export function addImage(wb, ws, file, row) {
  const imageId = wb.addImage({ filename: file, extension: 'png' });
  wb.getWorksheet(ws.name).addImage(imageId, { tl: { col: 2.05, row: row - 0.95 }, ext: { width: 520, height: 292 }, editAs: 'oneCell' });
  ws.getRow(row).height = 225;
}

export function rowIsDeprecated(ws, row) {
  return ws.getCell(row, 1).fill?.fgColor?.argb === RED || String(ws.getCell(row, 3).value ?? '').includes('废弃');
}

export function styleDataRow(ws, row, deprecated = false) {
  for (let col = 1; col <= 4; col += 1) {
    const cell = ws.getCell(row, col);
    cell.alignment = { vertical: 'top', wrapText: true };
    cell.border = { top: { style: 'thin', color: { argb: 'FFD9E1F2' } }, bottom: { style: 'thin', color: { argb: 'FFD9E1F2' } },
      left: { style: 'thin', color: { argb: 'FFD9E1F2' } }, right: { style: 'thin', color: { argb: 'FFD9E1F2' } } };
    if (deprecated) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: RED } };
    else cell.fill = { type: 'pattern', pattern: 'none' };
  }
}

export function styleManualScreenshotRow(ws, row) {
  for (let col = 1; col <= 4; col += 1) ws.getCell(row, col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: YELLOW } };
}

export function assertTaskWorkbookIsUntranslated(ws) {
  if (!ws || JSON.stringify(ws.getRow(1).values.slice(1, 5)) !== JSON.stringify(HEADERS)) throw new Error('任务 Excel 表头不正确');
  for (let row = 2; row <= ws.rowCount; row += 1) {
    const chinese = ws.getCell(row, 1).text; const english = ws.getCell(row, 2).text;
    if (english !== chinese) throw new Error(`任务 Excel 第 ${row} 行英文列必须与中文列完全一致，禁止使用英文语言包内容`);
  }
}

export async function atomicWrite(wb, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp.xlsx`;
  const backup = `${destination}.${process.pid}.bak.xlsx`;
  await wb.xlsx.writeFile(temporary);
  const hadDestination = await exists(destination);
  try {
    if (hadDestination) await fs.rename(destination, backup);
    await fs.rename(temporary, destination);
    if (hadDestination) await fs.rm(backup, { force: true });
  } catch (error) {
    if (await exists(backup)) await fs.rename(backup, destination).catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
