export function errorMessage(error) {
  return error instanceof Error && error.message ? error.message : '未知错误';
}
