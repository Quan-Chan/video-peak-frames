import { parseLayout } from './compose.js';

/** manifest 结构版本；新增字段时递增，既有字段只增不改名。 */
export const PLAN_SCHEMA_VERSION = 1;

/**
 * 输出几何描述。供存档顶层 output 段与每格 rect 共用，
 * 确保 --dry-run 与全量运行describe的是同一套坐标。
 */
export function outputDescriptor({ layout, cellWidth, cellHeight, gap = 4, perSheet, maxSubFrames = 1 }) {
  const { cols, rows, cells: layoutCells } = parseLayout(layout);
  return {
    canvas: [
      cols * cellWidth + (cols + 1) * gap,
      rows * cellHeight + (rows + 1) * gap,
    ],
    gap,
    cell: [cellWidth, cellHeight],
    layout, cols, rows, layoutCells,
    cellsPerSheet: perSheet,
    maxSubFrames,
  };
}

/** 第 index 格在画布上的位置与尺寸（整数像素）。接受 outputDescriptor 或等价字段。 */
export function cellRect(index, output) {
  const [cellWidth, cellHeight] = output.cell ?? [output.cellWidth, output.cellHeight];
  const gap = output.gap ?? 4;
  const cols = Number(output.cols ?? parseLayout(output.layout).cols);
  return [
    gap + (index % cols) * (cellWidth + gap),
    gap + Math.floor(index / cols) * (cellHeight + gap),
    cellWidth,
    cellHeight,
  ];
}

/** 2x2 细分时第 subIndex 个子格相对父格的位置；子格间距沿用 gap。 */
export function subRect(subIndex, rect, gap = 4) {
  const [left, top, width, height] = rect;
  const subW = Math.floor((width - gap) / 2);
  const subH = Math.floor((height - gap) / 2);
  const x = subIndex % 2;
  const y = Math.floor(subIndex / 2);
  return [
    left + x * (subW + gap),
    top + y * (subH + gap),
    x === 1 ? width - gap - subW : subW,
    y === 1 ? height - gap - subH : subH,
  ];
}
