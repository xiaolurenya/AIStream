# AIStream 新版 APK 对接后台说明

> 适用：服务端 **v1.5.88**（及 v1.5.79+） + **AIStream-TV-5.8.4.apk** / **AIStream-手机端-5.8.4.apk**
> 这两个 APK 是 FongMi 衍生壳（包名 `com.dsmtv.app`），改名 + 重签名 + 去悬浮按钮，
> 本身不内置任何站点或服务器地址，全部通过后台生成的设备码 / 配置地址接入。

---

## 一、APK 信息

| 文件 | 包名 | 版本 | 名称 | 签名 |
|---|---|---|---|---|
| `AIStream-TV-5.8.4.apk` | `com.dsmtv.app` | 5.8.4 (584) | AIStream TV | `CN=AIStream, OU=Dev` |
| `AIStream-手机端-5.8.4.apk` | `com.dsmtv.app` | 5.8.4 (584) | AIStream | 同上 |

两个包**同一把签名**，覆盖安装即可；从旧版（不同签名）升级需先卸载。

## 二、对接原理

```
网页后台（AIStream 服务端）
  ├─ 用户 / 会员等级 / 采集站权限 / IPTV 分组权限
  ├─ 为每个用户生成 5 位设备码（后台「TV 端」页面）
  └─ /t/<设备码>.json  → 输出该用户实际可见的站点与直播源
                          │
                          ▼
TVBox 壳（AIStream TV / 手机端）
  ├─ 填「配置地址」= https://你的站点/t/<设备码>.json
  ├─ 自动加载 csp_AiStream 适配层 + 允许的采集站 / py 爬虫 / 自定义源
  └─ 权限每次请求实时校验，后台改完立即生效，不用重新配电视
```

**关键点**：电视遥控器不方便输入长 token，所以用 5 位设备码代替；
设备码只代表「哪个用户」，真正的权限仍按后台的用户/会员/采集站/分组权限实时计算。

## 三、后台配置步骤（一次性）

1. 打开网页后台 `http://你的IP:8890` → 登录（默认 `admin / admin123`，装完请改密码）。
2. **采集站**：添加自己的苹果CMS 采集 API（不内置任何地址），例如：
   ```
   名称|API地址
   示例站|https://你的采集站/api.php/provide/vod
   ```
   也可在「批量导入」粘贴 TVBox JSON 配置或 `名称|地址` 行。
3. **用户与权限**：在「用户管理」建好用户；在用户的「采集站权限」里给每个站设「使用/停用」，
   同样可设 IPTV 分组权限。默认权限 / 会员等级权限优先级见后台说明。
4. **TV 端**：打开「TV 端」页面，系统会自动为每个用户生成一个 5 位设备码（如 `4NFM6`），
   也可点「重置码」或绑定电视的固定 IP。该页面会显示每个用户的：
   - 设备码
   - 配置地址 `https://你的站点/t/<设备码>`
   - 可见采集站数量 / IPTV 是否开放及分组数
   - 「复制地址」「绑定 IP」「重置码」按钮
5. 如果站点在反代后面（HTTPS 域名），务必用 **HTTPS 域名**打开后台再复制地址，
   这样 `/t/<码>.json` 里的 `spider` / `ext` / 图片代理地址才会是 HTTPS，壳才能正常加载。

## 四、电视 / 手机 APP 配置

1. 安装 `AIStream-TV-5.8.4.apk`（电视）或 `AIStream-手机端-5.8.4.apk`（手机）。
2. 打开 APP → 设置 → **点播源设置 / 配置地址**。
3. 填入后台「TV 端」复制的地址，推荐带 `.json`：
   ```
   https://你的域名/t/<设备码>.json
   ```
   （不带 `.json` 也可以，壳通常自动识别；带 `.json` 最稳）
4. 保存并刷新。APP 会自动读取：
   - `spider`: `https://你的域名/spider-1.5.88.jar`（内含 `csp_AiStream` 类，壳加载它来读采集站）
   - `sites`: 后台允许该用户看到的采集站 / py 爬虫 / 自定义站点
   - `lives`: 后台允许该用户看到的直播源（IPTV 总开关开启时）
5. 直播源可单独配置（如 `nasiptv` 或自己的 m3u），点播与直播互不干扰。

## 五、/t/<设备码>.json 返回内容（开发对接参考）

```json
{
  "spider": "https://你的域名/spider-1.5.88.jar",
  "logo": "https://你的域名/aistream-logo.svg",
  "wallpaper": "https://你的域名/api/dimg/u/....jpg",
  "sites": [
    {
      "key": "py0", "name": "自定义爬虫", "type": 3,
      "api": "https://你的域名/py/xxx.py",
      "searchable": 1, "quickSearch": 1, "filterable": 1
    },
    {
      "key": "as0", "name": "采集站名", "type": 3,
      "api": "csp_AiStream",
      "ext": "https://你的域名/api/tvbox/<设备码>/<站key>",
      "searchable": 1, "quickSearch": 1, "filterable": 1
    }
  ],
  "lives": [
    { "name": "IPTV", "type": 0, "url": "https://你的域名/api/tvbox/<设备码>/live.m3u" }
  ]
}
```

- 采集站通过 `csp_AiStream` 统一走适配层 `/api/tvbox/<设备码>/<站key>/vod?ac=...`，
  支持 `ac=class`、`ac=videolist`、`ac=detail`、`wd=`、`ids=`，并实时按用户权限过滤。
- 服务端公开接口：`/t/<码>`、`/t/<码>.json`、`/t/<码>/<站key>.json`（单站专属配置）。
- 未在后台生成的设备码不会返回任何站点和直播源，并提示「TV 设备未绑定」。

## 六、权限模型（务必理解）

优先级从高到低：
1. **限时兑换 / 用户单独权限**（后台给用户单独设置的采集站「使用/停用」、IPTV 分组）
2. **会员等级权限**
3. **注册默认权限**

生效逻辑：
- 后台把某采集站对用户设为「停用」→ 该用户的 `/t/<码>.json` 立即不再包含该站（含同名 py 源）。
- 后台关闭 IPTV 总开关 → 任何用户的 `/t/<码>.json` 都不下发 `lives`。
- 权限每次请求实时计算，**改完后台不需要重新配电视**，刷新一次配置即可。

## 七、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| APP 打开提示「TV 设备未绑定」 | 设备码不对，或后台未生成；去「TV 端」复制正确地址 |
| 站点列表为空 | 后台没给该用户放行采集站，或采集站未添加 |
| 网页能播、电视不能播 | 配置地址用了 http 而 HTTPS 反代导致 spider/图片被拦；用 HTTPS 域名复制地址 |
| 提示签名不一致 | APK 与旧版签名不同；卸载旧版再装 |
| 电视上采集站全没了 | 旧版 jar 缓存带 `?v=` 查询串出错；1.5.72+ 已改版本号文件名，升级服务端即可 |
| 后台改了权限电视还在 | 在 APP 里刷新一次配置（TV 端权限实时生效，但壳会缓存旧配置） |
| 同名站点出现两次 | 1.5.81+ 已按名称去重；同时配了采集站和 py 源时优先保留省流量的 py 直连 |

## 八、下载

- GitHub Releases: https://github.com/xiaolurenya/AIStream/releases
- 当前 APK 见 Release `v1.5.86` 资产：`AIStream-TV-5.8.4.apk`、`AIStream-Mobile-5.8.4.apk`
- 服务端镜像：`xiaoluya/aistream:1.5.88`（amd64 + arm64 双架构）
- 飞牛安装包：Release `v1.5.88` 的 `AIStream-1.5.88-all-Feiniu-NoDockerSock-AppCenter.fpk`
