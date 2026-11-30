/** 从 catch 捕获的未知异常中安全提取消息，替代 `catch (e: any) { e.message }`。 */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message)
  return String(e ?? '')
}
