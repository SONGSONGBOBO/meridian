type Explanation = readonly [string, string];

const errors: Record<string, Explanation> = {
  network_timeout: ['获取网页超时', '检查网络和代理是否稳定，也可以在解析设置中增加网络请求超时。'],
  dns_error: ['域名解析失败', '请检查网络及 DNS 设置，确认主机可以访问该站点。'],
  connection_failed: ['暂时连不上站点', '请检查主机的网络和代理状态。'],
  missing_dependency: ['缺少解析依赖', '请在主机的媒体工具设置中检测解析引擎和相关组件。'],
  authentication_required: ['需要登录或授权', '请确认当前账号有权访问这条内容。自动重试已停止。'],
  rate_limited: ['站点请求频率受限', '该站点已暂停新请求。可以降低同站点并发，其他站点仍可解析。'],
  unsupported_url: ['暂不支持这类链接', '请核对链接，提交单个媒体页面或检查可用的备用引擎。'],
  media_unavailable: ['媒体暂不可用', '该内容可能已移除或不可访问，请核对原链接。'],
  extractor_error: ['解析器无法读取媒体信息', '请检查解析引擎版本和页面兼容性。'],
  process_timeout: ['已达到整体解析时间上限', '任务已停止。检查连接后，可适当增加单条总超时再试。'],
  interrupted: ['服务重启中断了解析', '可以重新加入队列。'],
  internal_error: ['解析任务异常结束', '请检查服务日志后再试。'],
  canceled: ['已取消', ''],
};

export function explainError(kind?: string | null, message?: string | null): Explanation {
  if (message && /phantomjs not found/i.test(message)) {
    return ['缺少 PhantomJS', '本次网页处理需要旧版脚本组件。请在主机检查解析引擎兼容性，单纯增加超时无法补齐依赖。'];
  }
  return (kind && Object.hasOwn(errors, kind) && errors[kind]) || ['解析失败', '查看诊断了解解析引擎返回的具体信息。'];
}

export function waitSeconds(now: number, retryAt?: number | null, sitePause?: number | null) {
  return Math.max(0, Math.ceil((Math.max(retryAt ?? 0, sitePause ?? 0) - now) / 1000));
}
