# v1.5.79

## 播放与稳定性
- IPTV 裸 TS 中转：超时只覆盖「等响应头」阶段，不再 12 秒掐断持续流
- 播放器空格键暂停/播放修复；横屏控制条按钮不再被压扁
- 新增 MPEG-DASH（.mpd）播放支持
- EPG 拉取超时 25s → 60s

## TV / 手机端接入
- 新增设备码体系：/t/<code>.json 生成 TVBox 配置，权限实时生效
- 新增 csp_AiStream spider（aistream_spider.jar），支持采集站接入
- 支持壳自带 Python 运行时的 .py 爬虫直连（/py/*.py）
- 图片代理支持路径式地址、HEAD、octet-stream 嗅探

## 后台
- 批量导入支持 TVBox 配置源 JSON / .json 地址
