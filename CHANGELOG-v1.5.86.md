# v1.5.86

## 本次改动
- TV 配置（`/t/<code>.json`）支持 `tvSites` / `tvLives`：后台可注入第三方壳站点与自定义直播源
- py 源（`pySources`）走采集站权限：某站对用户停用后，壳里不再露出同名 py 源
- 自定义直播源按 `iptvAllowed(user)` 过滤（IPTV 关闭时不下发，与后台「IPTV 未开放」一致）
- 同名站点去重：py 源与采集站同名时只保留 py 直连
- 修复 `/t/<code>.json` 未绑定设备码时 500（`_send is not defined`），改为返回 JSON 提示
- pySources 的 file 支持完整 URL（爬虫放别的服务器）

## 说明
- 直播播放走设备直连时省服务器带宽；采集 API 播放由服务器转发
- 元数据/视频的地区限制取决于源站与服务器出口 IP
