/**
 * 结构化错误。CLI 仍打印 error.message（中文文案不变），
 * 库调用方可以按 error.code 区分错误类别，error.hint 给出处理建议。
 */
export class VpfError extends Error {
  constructor(code, message, { hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'VpfError';
    this.code = code;
    if (hint) this.hint = hint;
  }
}

export const ERROR_CODES = Object.freeze({
  OPTION: 'E_OPTION',
  INPUT: 'E_INPUT',
  FFMPEG: 'E_FFMPEG',
  BUDGET_INFEASIBLE: 'E_BUDGET_INFEASIBLE',
  ABORTED: 'E_ABORTED',
  INTERNAL: 'E_INTERNAL',
});

/** 给任意错误补上 code，已是 VpfError 时原样返回。 */
export function withCode(error, code, hint = null) {
  if (error instanceof VpfError) return error;
  return new VpfError(code, error?.message ?? String(error), { hint, cause: error });
}
